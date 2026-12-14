import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../server';
import { resetDbForTests } from '../server/db/database';
import { checkRateLimit, resetMemoryRateLimitsForTests } from '../server/lib/ratelimit';
import {
  getCachedSessionUser,
  getConversationTypingRedis,
  getMessageIdempotencyRedis,
  getUserPresenceRedis,
  pingRedis,
  REDIS_NAMESPACE,
  REDIS_TTL,
  redisKeys,
  resetRedisClientForTests,
  setRedisClientForTests,
  setTypingIndicatorRedis,
  setUserPresenceRedis,
  type RedisLike,
} from '../server/lib/redis';
import { sendMessageWithIdempotency } from '../server/services/messaging';

class InMemoryUpstashMock implements RedisLike {
  store = new Map<string, { value: unknown; expiresAt: number | null; ttl: number | null }>();
  sets = new Map<string, Set<string>>();
  failMode = false;
  lastTtlByKey = new Map<string, number>();

  private checkFail(): void {
    if (this.failMode) {
      throw new Error('Simulated Upstash REST network timeout');
    }
  }

  async ping(): Promise<'PONG'> {
    this.checkFail();
    return 'PONG';
  }

  async get<TData = unknown>(key: string): Promise<TData | null> {
    this.checkFail();
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value as TData;
  }

  async set(key: string, value: unknown, opts?: { ex?: number }): Promise<'OK'> {
    this.checkFail();
    const ttl = opts?.ex ?? null;
    if (ttl !== null) {
      this.lastTtlByKey.set(key, ttl);
    }
    this.store.set(key, {
      value,
      ttl,
      expiresAt: ttl !== null ? Date.now() + ttl * 1000 : null,
    });
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    this.checkFail();
    let count = 0;
    for (const k of keys) {
      if (this.store.delete(k)) count += 1;
      if (this.sets.delete(k)) count += 1;
    }
    return count;
  }

  async sadd<TData = string>(key: string, member: TData, ...members: TData[]): Promise<number> {
    this.checkFail();
    let s = this.sets.get(key);
    if (!s) {
      s = new Set();
      this.sets.set(key, s);
    }
    let added = 0;
    for (const m of [member, ...members]) {
      const str = String(m);
      if (!s.has(str)) {
        s.add(str);
        added += 1;
      }
    }
    return added;
  }

  async srem<TData = string>(key: string, ...members: TData[]): Promise<number> {
    this.checkFail();
    const s = this.sets.get(key);
    if (!s) return 0;
    let removed = 0;
    for (const m of members) {
      if (s.delete(String(m))) removed += 1;
    }
    return removed;
  }

  async smembers<TData extends unknown[] = string[]>(key: string): Promise<TData> {
    this.checkFail();
    const s = this.sets.get(key);
    return (s ? Array.from(s) : []) as unknown as TData;
  }

  async expire(key: string, seconds: number): Promise<0 | 1> {
    this.checkFail();
    this.lastTtlByKey.set(key, seconds);
    return this.store.has(key) || this.sets.has(key) ? 1 : 0;
  }

  async evalsha<TArgs extends unknown[], TData = unknown>(
    _sha1: string,
    _keys: string[],
    _args: TArgs,
  ): Promise<TData> {
    this.checkFail();
    throw new Error('NOSCRIPT');
  }
}

let server: http.Server;
let baseUrl: string;
const mockRedis = new InMemoryUpstashMock();

async function api<T = Record<string, unknown>>(
  path: string,
  options: RequestInit & { token?: string } = {},
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers = new Headers(options.headers);
  headers.set('X-Requested-With', 'ChatFlowTest');
  if (options.token) {
    headers.set('Authorization', `Bearer ${options.token}`);
  }
  if (typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : ({} as T);
  return { status: res.status, headers: res.headers, data };
}

describe('Upstash Redis & Ratelimit Integration Suite', () => {
  beforeAll(async () => {
    process.env.CHATFLOW_DB_PATH = ':memory:';
    process.env.NODE_ENV = 'test';
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Invalid test server address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(() => {
    mockRedis.failMode = false;
    mockRedis.store.clear();
    mockRedis.sets.clear();
    mockRedis.lastTtlByKey.clear();
    resetRedisClientForTests();
    resetMemoryRateLimitsForTests();
    delete process.env.ENABLE_TEST_RATE_LIMIT;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetDbForTests();
  });

  it('verifies PING when connected, reports unconfigured gracefully, and degrades cleanly on connection failures', async () => {
    // 1. Unconfigured fallback (unless live credentials exist in env)
    const origUrl = process.env.UPSTASH_REDIS_REST_URL;
    const origTok = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = '';
    process.env.UPSTASH_REDIS_REST_TOKEN = '';
    resetRedisClientForTests();

    const unconf = await pingRedis();
    expect(unconf.configured).toBe(false);
    expect(unconf.connected).toBe(false);
    expect(unconf.status).toBe('unconfigured');

    // 2. Connected PING
    setRedisClientForTests(mockRedis);
    const connected = await pingRedis();
    expect(connected.configured).toBe(true);
    expect(connected.connected).toBe(true);
    expect(connected.status).toBe('connected');

    // 3. Connection failure handled gracefully
    mockRedis.failMode = true;
    const failed = await pingRedis();
    expect(failed.configured).toBe(true);
    expect(failed.connected).toBe(false);
    expect(failed.status).toBe('error');

    // 4. Live health endpoint never leaks tokens and returns structured status
    mockRedis.failMode = false;
    const healthRes = await api<{ redis: { provider: string; status: string; connected: boolean } }>(
      '/api/v1/health',
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.data.redis.provider).toBe('upstash');
    expect(healthRes.data.redis.connected).toBe(true);

    process.env.UPSTASH_REDIS_REST_URL = origUrl;
    process.env.UPSTASH_REDIS_REST_TOKEN = origTok;
  });

  it('caches sessions, conversations, presence, typing indicators, and message idempotency with namespaced keys and TTLs', async () => {
    setRedisClientForTests(mockRedis);

    // Register two users
    const u1Res = await api<{ accessToken: string; user: { id: string; username: string } }>(
      '/api/v1/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'redis_u1',
          email: 'redis_u1@example.com',
          displayName: 'Redis One',
          password: 'StrongPassword123!',
        }),
      },
    );
    expect(u1Res.status).toBe(201);
    const u1 = u1Res.data;

    const u2Res = await api<{ accessToken: string; user: { id: string; username: string } }>(
      '/api/v1/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          username: 'redis_u2',
          email: 'redis_u2@example.com',
          displayName: 'Redis Two',
          password: 'StrongPassword123!',
        }),
      },
    );
    expect(u2Res.status).toBe(201);
    const u2 = u2Res.data;

    // Authenticated request populates Redis session cache with expected TTL
    const meRes = await api('/api/v1/auth/me', { token: u1.accessToken });
    expect(meRes.status).toBe(200);
    const sessionKeys = Array.from(mockRedis.store.keys()).filter((k) =>
      k.startsWith(`${REDIS_NAMESPACE}:session:`),
    );
    expect(sessionKeys.length).toBe(1);
    expect(mockRedis.lastTtlByKey.get(sessionKeys[0])).toBe(REDIS_TTL.SESSION_SECONDS);
    const cachedSession = await getCachedSessionUser(sessionKeys[0].replace(`${REDIS_NAMESPACE}:session:`, ''));
    expect(cachedSession?.id).toBe(u1.user.id);

    // Direct conversation + conversation list cache
    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: u1.accessToken,
      body: JSON.stringify({ targetUserId: u2.user.id }),
    });
    expect(convRes.status).toBe(201);
    const convId = convRes.data.conversation.id;

    const list1 = await api<{ conversations: Array<{ id: string }> }>('/api/v1/conversations', {
      token: u1.accessToken,
    });
    expect(list1.status).toBe(200);
    expect(mockRedis.store.has(redisKeys.conversationList(u1.user.id))).toBe(true);
    expect(mockRedis.lastTtlByKey.get(redisKeys.conversationList(u1.user.id))).toBe(
      REDIS_TTL.CONVERSATION_LIST_SECONDS,
    );

    // Presence tracking with TTL
    await setUserPresenceRedis(u2.user.id, true);
    const presence = await getUserPresenceRedis(u2.user.id);
    expect(presence?.isOnline).toBe(true);
    expect(mockRedis.lastTtlByKey.get(redisKeys.presence(u2.user.id))).toBe(REDIS_TTL.PRESENCE_SECONDS);

    // Typing indicators with TTL
    await setTypingIndicatorRedis({
      conversationId: convId,
      userId: u2.user.id,
      username: u2.user.username,
      activity: 'typing',
      active: true,
    });
    const typingList = await getConversationTypingRedis(convId);
    expect(typingList.some((t) => t.userId === u2.user.id && t.activity === 'typing')).toBe(true);
    expect(mockRedis.lastTtlByKey.get(redisKeys.typing(convId, u2.user.id))).toBe(REDIS_TTL.TYPING_SECONDS);

    const typingRoute = await api<{ typing: Array<{ userId: string }> }>(
      `/api/v1/conversations/${convId}/typing`,
      { token: u1.accessToken },
    );
    expect(typingRoute.status).toBe(200);
    expect(typingRoute.data.typing[0]?.userId).toBe(u2.user.id);

    // Duplicate message prevention via Redis idempotency cache
    const clientMessageId = crypto.randomUUID();
    const sent1 = await sendMessageWithIdempotency({
      conversationId: convId,
      senderId: u1.user.id,
      clientMessageId,
      type: 'text',
      content: 'Idempotent hello',
    });
    expect(sent1.deduplicated).toBe(false);

    // Wait a tick for non-blocking Redis idempotency write
    await new Promise((r) => setTimeout(r, 20));
    const cachedMsgId = await getMessageIdempotencyRedis(convId, u1.user.id, clientMessageId);
    expect(cachedMsgId).toBe(sent1.message.id);
    expect(
      mockRedis.lastTtlByKey.get(redisKeys.messageIdempotency(convId, u1.user.id, clientMessageId)),
    ).toBe(REDIS_TTL.MESSAGE_IDEMPOTENCY_SECONDS);

    const sentRetry = await sendMessageWithIdempotency({
      conversationId: convId,
      senderId: u1.user.id,
      clientMessageId,
      type: 'text',
      content: 'Idempotent hello',
    });
    expect(sentRetry.deduplicated).toBe(true);
    expect(sentRetry.message.id).toBe(sent1.message.id);

    // Graceful degradation when Redis goes offline mid-session
    mockRedis.failMode = true;
    const resilientMe = await api('/api/v1/auth/me', { token: u1.accessToken });
    expect(resilientMe.status).toBe(200);

    // Logout clears session cache cleanly
    mockRedis.failMode = false;
    await api('/api/v1/auth/logout', { method: 'POST', token: u1.accessToken });
    expect(mockRedis.store.has(sessionKeys[0])).toBe(false);
  });

  it('enforces authenticated rate limits and fails over cleanly when Redis is unavailable', async () => {
    process.env.ENABLE_TEST_RATE_LIMIT = 'true';
    resetMemoryRateLimitsForTests();

    // Unit-level sliding-window rate limit check (falls back gracefully when Redis evalsha fails or unconfigured)
    const userKey = `ratelimit-user-${crypto.randomUUID()}`;
    const cfg = { prefix: 'test-msg', maxRequests: 3, window: '10 s' as const, windowMs: 10_000 };

    expect((await checkRateLimit(cfg, userKey)).success).toBe(true);
    expect((await checkRateLimit(cfg, userKey)).success).toBe(true);
    expect((await checkRateLimit(cfg, userKey)).success).toBe(true);
    const blocked = await checkRateLimit(cfg, userKey);
    expect(blocked.success).toBe(false);
    expect(blocked.remaining).toBe(0);

    // HTTP-level rate limiting on POST /api/v1/auth/register (limit 30/min) or POST /api/v1/messages (40/10s)
    const senderRes = await api<{ accessToken: string; user: { id: string } }>('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        username: 'rl_sender',
        email: 'rl_sender@example.com',
        displayName: 'RL Sender',
        password: 'StrongPassword123!',
      }),
    });
    const convRes = await api<{ conversation: { id: string } }>('/api/v1/conversations/direct', {
      method: 'POST',
      token: senderRes.data.accessToken,
      body: JSON.stringify({ targetUserId: senderRes.data.user.id }),
    });
    const convId = convRes.data.conversation.id;

    // 41st message within 10s should return HTTP 429 with rate-limit headers
    let hit429 = false;
    for (let i = 0; i < 42; i++) {
      const res = await api('/api/v1/messages', {
        method: 'POST',
        token: senderRes.data.accessToken,
        body: JSON.stringify({
          conversationId: convId,
          clientMessageId: crypto.randomUUID(),
          content: `Burst #${i}`,
        }),
      });
      if (res.status === 429) {
        hit429 = true;
        expect(res.headers.get('Retry-After')).toBeTruthy();
        expect(res.headers.get('X-RateLimit-Limit')).toBe('40');
        break;
      }
      expect(res.status).toBe(201);
    }
    expect(hit429).toBe(true);
  });
});
