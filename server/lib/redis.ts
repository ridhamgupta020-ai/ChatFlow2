import { Redis } from '@upstash/redis';

if (typeof window !== 'undefined') {
  throw new Error('server/lib/redis.ts is a server-only module and must never run in the browser.');
}

export const REDIS_NAMESPACE = 'chatflow:v1';

export const REDIS_TTL = {
  SESSION_SECONDS: 300, // 5 minutes
  USER_PROFILE_SECONDS: 120, // 2 minutes
  CONVERSATION_LIST_SECONDS: 45, // 45 seconds
  PRESENCE_SECONDS: 90, // 90 seconds (refreshed by 30s WS heartbeat)
  TYPING_SECONDS: 6, // 6 seconds (auto-expires on disconnect)
  MESSAGE_IDEMPOTENCY_SECONDS: 86_400, // 24 hours
} as const;

export const redisKeys = {
  session: (tokenHash: string) => `${REDIS_NAMESPACE}:session:${tokenHash}`,
  userProfile: (userId: string) => `${REDIS_NAMESPACE}:user:profile:${userId}`,
  conversationList: (userId: string) => `${REDIS_NAMESPACE}:conv:list:${userId}`,
  presence: (userId: string) => `${REDIS_NAMESPACE}:presence:${userId}`,
  typing: (conversationId: string, userId: string) =>
    `${REDIS_NAMESPACE}:typing:${conversationId}:${userId}`,
  typingUsersSet: (conversationId: string) =>
    `${REDIS_NAMESPACE}:typing:users:${conversationId}`,
  messageIdempotency: (conversationId: string, senderId: string, clientMessageId: string) =>
    `${REDIS_NAMESPACE}:idem:msg:${conversationId}:${senderId}:${clientMessageId}`,
  rateLimitPrefix: (scope: string) => `${REDIS_NAMESPACE}:rl:${scope}`,
} as const;

export type RedisLike = Pick<
  Redis,
  'ping' | 'get' | 'set' | 'del' | 'sadd' | 'srem' | 'smembers' | 'expire' | 'evalsha'
>;

let cachedClient: Redis | null = null;
let cachedEnvSignature = '';
let testOverrideClient: RedisLike | null = null;
let lastWarnAt = 0;

function warnRedisFailure(context: string, err: unknown): void {
  const now = Date.now();
  if (now - lastWarnAt < 30_000) return;
  lastWarnAt = now;
  const message = err instanceof Error ? err.message : 'Unknown Redis error';
  // Never print URLs, tokens, or credentials in logs
  console.warn(`[Redis:${context}] Falling back gracefully: ${message}`);
}

export function isUpstashRedisConfigured(): boolean {
  if (testOverrideClient) {
    return true;
  }
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  return Boolean(url.startsWith('https://') && token.trim().length > 0);
}

export function getRedisClient(): RedisLike | null {
  if (testOverrideClient) {
    return testOverrideClient;
  }
  if (!isUpstashRedisConfigured()) {
    return null;
  }
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  const signature = `${url}:${token.length}`;

  if (!cachedClient || cachedEnvSignature !== signature) {
    cachedClient = Redis.fromEnv({
      latencyLogging: false,
      automaticDeserialization: true,
    });
    cachedEnvSignature = signature;
  }
  return cachedClient;
}

export function setRedisClientForTests(client: RedisLike | null): void {
  testOverrideClient = client;
}

export function resetRedisClientForTests(): void {
  testOverrideClient = null;
  cachedClient = null;
  cachedEnvSignature = '';
}

export async function pingRedis(): Promise<{
  configured: boolean;
  connected: boolean;
  provider: 'upstash';
  status: 'connected' | 'unconfigured' | 'error';
  latencyMs: number | null;
  error?: string;
}> {
  const client = getRedisClient();
  if (!client) {
    return {
      configured: false,
      connected: false,
      provider: 'upstash',
      status: 'unconfigured',
      latencyMs: null,
    };
  }

  const startedAt = Date.now();
  try {
    const reply = await client.ping();
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const connected = String(reply).toUpperCase() === 'PONG';
    return {
      configured: true,
      connected,
      provider: 'upstash',
      status: connected ? 'connected' : 'error',
      latencyMs,
    };
  } catch (err) {
    warnRedisFailure('PING', err);
    return {
      configured: true,
      connected: false,
      provider: 'upstash',
      status: 'error',
      latencyMs: null,
      error: err instanceof Error ? err.message : 'Connection failed',
    };
  }
}

export async function redisGetJson<T>(key: string): Promise<T | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const value = await client.get<T | string>(key);
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') {
      try {
        return JSON.parse(value) as T;
      } catch {
        return value as unknown as T;
      }
    }
    return value;
  } catch (err) {
    warnRedisFailure('GET', err);
    return null;
  }
}

export async function redisSetJson(key: string, value: unknown, ttlSeconds: number): Promise<boolean> {
  const client = getRedisClient();
  if (!client) return false;
  try {
    await client.set(key, JSON.stringify(value), { ex: ttlSeconds });
    return true;
  } catch (err) {
    warnRedisFailure('SET', err);
    return false;
  }
}

export async function redisDel(...keys: string[]): Promise<void> {
  const client = getRedisClient();
  const validKeys = keys.filter(Boolean);
  if (!client || validKeys.length === 0) return;
  try {
    await client.del(...validKeys);
  } catch (err) {
    warnRedisFailure('DEL', err);
  }
}

// ========================
// Domain Helpers
// ========================

export interface CachedSessionUser {
  id: string;
  username: string;
  email: string | null;
  phone: string | null;
  role: 'user' | 'moderator' | 'admin';
  sessionId: string;
  deviceId: string | null;
}

export async function getCachedSessionUser(tokenHash: string): Promise<CachedSessionUser | null> {
  return redisGetJson<CachedSessionUser>(redisKeys.session(tokenHash));
}

export async function setCachedSessionUser(tokenHash: string, user: CachedSessionUser): Promise<void> {
  await redisSetJson(redisKeys.session(tokenHash), user, REDIS_TTL.SESSION_SECONDS);
}

export async function invalidateCachedSession(tokenHash: string): Promise<void> {
  await redisDel(redisKeys.session(tokenHash));
}

export async function getCachedConversationList<T>(userId: string): Promise<T[] | null> {
  return redisGetJson<T[]>(redisKeys.conversationList(userId));
}

export async function setCachedConversationList(userId: string, conversations: unknown[]): Promise<void> {
  await redisSetJson(
    redisKeys.conversationList(userId),
    conversations,
    REDIS_TTL.CONVERSATION_LIST_SECONDS,
  );
}

export async function invalidateConversationCaches(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  const unique = Array.from(new Set(userIds));
  await redisDel(...unique.map((uid) => redisKeys.conversationList(uid)));
}

export async function getCachedUserProfile<T>(userId: string): Promise<T | null> {
  return redisGetJson<T>(redisKeys.userProfile(userId));
}

export async function setCachedUserProfile(userId: string, profile: unknown): Promise<void> {
  await redisSetJson(redisKeys.userProfile(userId), profile, REDIS_TTL.USER_PROFILE_SECONDS);
}

export async function invalidateUserProfileCache(userId: string): Promise<void> {
  await redisDel(redisKeys.userProfile(userId));
}

export interface RedisPresenceRecord {
  isOnline: boolean;
  lastSeenAt: string;
}

export async function setUserPresenceRedis(userId: string, isOnline: boolean): Promise<void> {
  const key = redisKeys.presence(userId);
  if (!isOnline) {
    await redisDel(key);
    return;
  }
  await redisSetJson(
    key,
    { isOnline: true, lastSeenAt: new Date().toISOString() } satisfies RedisPresenceRecord,
    REDIS_TTL.PRESENCE_SECONDS,
  );
}

export async function getUserPresenceRedis(userId: string): Promise<RedisPresenceRecord | null> {
  return redisGetJson<RedisPresenceRecord>(redisKeys.presence(userId));
}

export interface TypingStateRecord {
  userId: string;
  username: string;
  activity: 'typing' | 'recording';
  updatedAt: string;
}

export async function setTypingIndicatorRedis(params: {
  conversationId: string;
  userId: string;
  username: string;
  activity: 'typing' | 'recording';
  active: boolean;
}): Promise<void> {
  const client = getRedisClient();
  if (!client) return;
  const itemKey = redisKeys.typing(params.conversationId, params.userId);
  const setKey = redisKeys.typingUsersSet(params.conversationId);

  try {
    if (!params.active) {
      await client.del(itemKey);
      await client.srem(setKey, params.userId);
      return;
    }

    const record: TypingStateRecord = {
      userId: params.userId,
      username: params.username,
      activity: params.activity,
      updatedAt: new Date().toISOString(),
    };
    await client.set(itemKey, JSON.stringify(record), { ex: REDIS_TTL.TYPING_SECONDS });
    await client.sadd(setKey, params.userId);
    await client.expire(setKey, REDIS_TTL.TYPING_SECONDS * 2);
  } catch (err) {
    warnRedisFailure('TYPING', err);
  }
}

export async function getConversationTypingRedis(conversationId: string): Promise<TypingStateRecord[]> {
  const client = getRedisClient();
  if (!client) return [];
  const setKey = redisKeys.typingUsersSet(conversationId);
  try {
    const userIds = await client.smembers<string[]>(setKey);
    if (!Array.isArray(userIds) || userIds.length === 0) return [];

    const active: TypingStateRecord[] = [];
    for (const uid of userIds) {
      const record = await redisGetJson<TypingStateRecord>(redisKeys.typing(conversationId, uid));
      if (record) {
        active.push(record);
      } else {
        await client.srem(setKey, uid).catch(() => {});
      }
    }
    return active;
  } catch (err) {
    warnRedisFailure('GET_TYPING', err);
    return [];
  }
}

export async function getMessageIdempotencyRedis(
  conversationId: string,
  senderId: string,
  clientMessageId: string,
): Promise<string | null> {
  const client = getRedisClient();
  if (!client) return null;
  try {
    const msgId = await client.get<string>(
      redisKeys.messageIdempotency(conversationId, senderId, clientMessageId),
    );
    return typeof msgId === 'string' && msgId.length > 0 ? msgId : null;
  } catch (err) {
    warnRedisFailure('IDEM_GET', err);
    return null;
  }
}

export async function setMessageIdempotencyRedis(
  conversationId: string,
  senderId: string,
  clientMessageId: string,
  messageId: string,
): Promise<boolean> {
  const client = getRedisClient();
  if (!client) return false;
  try {
    await client.set(
      redisKeys.messageIdempotency(conversationId, senderId, clientMessageId),
      messageId,
      { ex: REDIS_TTL.MESSAGE_IDEMPOTENCY_SECONDS },
    );
    return true;
  } catch (err) {
    warnRedisFailure('IDEM_SET', err);
    return false;
  }
}
