import { Ratelimit, type Duration } from '@upstash/ratelimit';
import type { NextFunction, Request, Response } from 'express';
import { getRedisClient, redisKeys, type RedisLike } from './redis.ts';

if (typeof window !== 'undefined') {
  throw new Error('server/lib/ratelimit.ts is a server-only module and must never run in the browser.');
}

export interface RateLimitConfig {
  prefix: string;
  maxRequests: number;
  window: Duration;
  windowMs: number;
  analytics?: boolean;
}

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  source: 'upstash' | 'memory' | 'bypass';
}

interface MemoryBucket {
  timestamps: number[];
}

const memoryBuckets = new Map<string, MemoryBucket>();
const ephemeralCaches = new Map<string, Map<string, number>>();
const upstashLimiters = new Map<string, { redis: RedisLike; limiter: Ratelimit }>();

function getEphemeralCache(prefix: string): Map<string, number> {
  let cache = ephemeralCaches.get(prefix);
  if (!cache) {
    cache = new Map<string, number>();
    ephemeralCaches.set(prefix, cache);
  }
  return cache;
}

function getOrCreateUpstashLimiter(config: RateLimitConfig): Ratelimit | null {
  const redis = getRedisClient();
  if (!redis) return null;

  const cacheKey = `${config.prefix}:${config.maxRequests}:${config.window}`;
  const existing = upstashLimiters.get(cacheKey);
  if (existing && existing.redis === redis) {
    return existing.limiter;
  }

  // Upstash Ratelimit requires `evalsha`, `get`, and `set` on the Redis client
  if (typeof redis.evalsha !== 'function') {
    return null;
  }

  const limiter = new Ratelimit({
    redis: redis as unknown as ConstructorParameters<typeof Ratelimit>[0]['redis'],
    limiter: Ratelimit.slidingWindow(config.maxRequests, config.window),
    prefix: redisKeys.rateLimitPrefix(config.prefix),
    ephemeralCache: getEphemeralCache(cacheKey),
    timeout: 2000,
    analytics: Boolean(config.analytics),
  });

  upstashLimiters.set(cacheKey, { redis, limiter });
  return limiter;
}

function checkMemorySlidingWindow(
  prefix: string,
  identifier: string,
  maxRequests: number,
  windowMs: number,
): RateLimitResult {
  const key = `${prefix}:${identifier}`;
  const now = Date.now();
  const windowStart = now - windowMs;

  let bucket = memoryBuckets.get(key);
  if (!bucket) {
    bucket = { timestamps: [] };
    memoryBuckets.set(key, bucket);
  }

  bucket.timestamps = bucket.timestamps.filter((ts) => ts > windowStart);

  if (bucket.timestamps.length >= maxRequests) {
    const oldest = bucket.timestamps[0] ?? now;
    const reset = oldest + windowMs;
    return {
      success: false,
      limit: maxRequests,
      remaining: 0,
      reset,
      source: 'memory',
    };
  }

  bucket.timestamps.push(now);
  const oldest = bucket.timestamps[0] ?? now;
  return {
    success: true,
    limit: maxRequests,
    remaining: Math.max(0, maxRequests - bucket.timestamps.length),
    reset: oldest + windowMs,
    source: 'memory',
  };
}

export function resetMemoryRateLimitsForTests(): void {
  memoryBuckets.clear();
  ephemeralCaches.clear();
  upstashLimiters.clear();
}

export async function checkRateLimit(
  config: RateLimitConfig,
  identifier: string,
): Promise<RateLimitResult> {
  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_RATE_LIMIT !== 'true') {
    return {
      success: true,
      limit: config.maxRequests,
      remaining: config.maxRequests,
      reset: Date.now() + config.windowMs,
      source: 'bypass',
    };
  }

  const upstashLimiter = getOrCreateUpstashLimiter(config);
  if (upstashLimiter) {
    try {
      const result = await upstashLimiter.limit(identifier);
      // Wait quietly for pending analytics without crashing caller
      void Promise.resolve(result.pending).catch(() => {});
      return {
        success: result.success,
        limit: result.limit,
        remaining: result.remaining,
        reset: result.reset,
        source: 'upstash',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.warn(`[Ratelimit:${config.prefix}] Redis error, using in-memory fallback: ${msg}`);
    }
  }

  return checkMemorySlidingWindow(config.prefix, identifier, config.maxRequests, config.windowMs);
}

export interface RateLimitedRequest extends Request {
  user?: { id: string };
}

export function createDistributedRateLimiter(options: RateLimitConfig) {
  return (req: RateLimitedRequest, res: Response, next: NextFunction): void => {
    const identifier = req.user?.id ?? req.ip ?? 'unknown';

    checkRateLimit(options, identifier)
      .then((result) => {
        res.setHeader('X-RateLimit-Limit', String(result.limit));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));
        res.setHeader('X-RateLimit-Reset', String(result.reset));

        if (!result.success) {
          const retryAfterSeconds = Math.max(1, Math.ceil((result.reset - Date.now()) / 1000));
          res.setHeader('Retry-After', String(retryAfterSeconds));
          res.status(429).json({
            error: 'Too many requests. Please slow down.',
            retryAfterSeconds,
          });
          return;
        }
        next();
      })
      .catch(() => {
        // Fail open cleanly if an unexpected error occurs
        next();
      });
  };
}

const WS_MESSAGE_LIMIT_CONFIG: RateLimitConfig = {
  prefix: 'ws-msg',
  maxRequests: 40,
  window: '10 s',
  windowMs: 10_000,
};

const WS_TYPING_LIMIT_CONFIG: RateLimitConfig = {
  prefix: 'ws-typing',
  maxRequests: 30,
  window: '10 s',
  windowMs: 10_000,
};

export async function checkWsMessageRateLimit(userId: string): Promise<RateLimitResult> {
  return checkRateLimit(WS_MESSAGE_LIMIT_CONFIG, userId);
}

export async function checkWsTypingRateLimit(userId: string): Promise<RateLimitResult> {
  return checkRateLimit(WS_TYPING_LIMIT_CONFIG, userId);
}
