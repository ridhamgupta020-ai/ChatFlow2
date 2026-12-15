import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getDb } from '../db/database.ts';
import { hashToken } from '../lib/crypto.ts';
import {
  getCachedSessionUser,
  invalidateCachedSession,
  setCachedSessionUser,
} from '../lib/redis.ts';

export interface AuthenticatedUser {
  id: string;
  username: string;
  email: string | null;
  phone: string | null;
  role: 'user' | 'moderator' | 'admin';
  sessionId: string;
  deviceId: string | null;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

export const SESSION_COOKIE_NAME = 'chatflow_session';

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

export function authenticateSessionToken(rawToken: string | undefined | null): AuthenticatedUser | null {
  if (!rawToken || rawToken.length < 16) {
    return null;
  }
  const db = getDb();
  const tokenHash = hashToken(rawToken);
  const nowIso = new Date().toISOString();

  const row = db
    .prepare(
      `SELECT s.id AS session_id, s.device_id, s.expires_at, s.revoked_at,
              u.id AS user_id, u.username, u.email, u.phone, u.role, u.is_suspended, u.deleted_at
       FROM sessions s
       INNER JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as
    | {
        session_id: string;
        device_id: string | null;
        expires_at: string;
        revoked_at: string | null;
        user_id: string;
        username: string;
        email: string | null;
        phone: string | null;
        role: 'user' | 'moderator' | 'admin';
        is_suspended: number;
        deleted_at: string | null;
      }
    | undefined;

  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.expires_at <= nowIso) return null;
  if (row.is_suspended || row.deleted_at) return null;

  return {
    id: row.user_id,
    username: row.username,
    email: row.email,
    phone: row.phone,
    role: row.role,
    sessionId: row.session_id,
    deviceId: row.device_id,
  };
}

export async function authenticateSessionTokenAsync(
  rawToken: string | undefined | null,
): Promise<AuthenticatedUser | null> {
  if (!rawToken || rawToken.length < 16) {
    return null;
  }
  const tokenHash = hashToken(rawToken);
  const cached = await getCachedSessionUser(tokenHash);
  if (cached) {
    const stillActive = getDb()
      .prepare(
        `SELECT 1
         FROM sessions s
         INNER JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ?
           AND u.is_suspended = 0 AND u.deleted_at IS NULL`,
      )
      .get(cached.sessionId, new Date().toISOString());

    if (stillActive) {
      return cached;
    }
    await invalidateCachedSession(tokenHash);
    return null;
  }

  const user = authenticateSessionToken(rawToken);
  if (user) {
    await setCachedSessionUser(tokenHash, user);
  }
  return user;
}

export async function invalidateSessionCacheById(sessionId: string): Promise<void> {
  const row = getDb()
    .prepare('SELECT token_hash FROM sessions WHERE id = ?')
    .get(sessionId) as { token_hash: string } | undefined;
  if (row?.token_hash) {
    await invalidateCachedSession(row.token_hash);
  }
}

export async function invalidateSessionCachesForUser(
  userId: string,
  exceptSessionId?: string,
): Promise<void> {
  const rows = exceptSessionId
    ? (getDb()
        .prepare('SELECT token_hash FROM sessions WHERE user_id = ? AND id != ?')
        .all(userId, exceptSessionId) as Array<{ token_hash: string }>)
    : (getDb()
        .prepare('SELECT token_hash FROM sessions WHERE user_id = ?')
        .all(userId) as Array<{ token_hash: string }>);

  await Promise.all(rows.map((r) => invalidateCachedSession(r.token_hash)));
}

export function extractTokenFromRequest(req: Request): { token: string | null; viaCookie: boolean } {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) {
      return { token, viaCookie: false };
    }
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    return { token: cookieToken, viaCookie: true };
  }
  return { token: null, viaCookie: false };
}

function isSameOriginOrCustomHeader(req: Request): boolean {
  if (req.headers['x-requested-with'] === 'ChatFlow') {
    return true;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost === host) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function requireAuth(req: AuthRequest, res: Response, next: NextFunction): void {
  const { token, viaCookie } = extractTokenFromRequest(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  // CSRF check for state-changing requests authenticated solely via cookies
  if (viaCookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) {
    if (!isSameOriginOrCustomHeader(req)) {
      res.status(403).json({ error: 'CSRF validation failed' });
      return;
    }
  }

  authenticateSessionTokenAsync(token)
    .then((user) => {
      if (!user) {
        res.status(401).json({ error: 'Invalid or expired session' });
        return;
      }
      req.user = user;
      next();
    })
    .catch((err) => {
      console.error('Auth verification error:', err);
      res.status(500).json({ error: 'Authentication error' });
    });
}

export function requireAdmin(req: AuthRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  if (req.user.role !== 'admin' && req.user.role !== 'moderator') {
    res.status(403).json({ error: 'Administrator privileges required' });
    return;
  }
  next();
}

export function setSessionCookie(res: Response, rawToken: string, maxAgeSeconds: number): void {
  const encoded = encodeURIComponent(rawToken);
  const isHttps = process.env.NODE_ENV === 'production' || Boolean(process.env.APP_URL?.startsWith('https://'));
  const parts = [
    `${SESSION_COOKIE_NAME}=${encoded}`,
    `Path=/`,
    `Max-Age=${maxAgeSeconds}`,
    `HttpOnly`,
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (isHttps) {
    parts.push('Secure', 'Partitioned');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  const isHttps = process.env.NODE_ENV === 'production' || Boolean(process.env.APP_URL?.startsWith('https://'));
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    `Path=/`,
    `Max-Age=0`,
    `HttpOnly`,
    isHttps ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (isHttps) {
    parts.push('Secure', 'Partitioned');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function writeAuditLog(params: {
  actorId: string | null;
  action: string;
  targetType: string;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}): void {
  try {
    const db = getDb();
    db.prepare(
      `INSERT INTO audit_logs (id, actor_id, action, target_type, target_id, metadata_json, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      crypto.randomUUID(),
      params.actorId,
      params.action,
      params.targetType,
      params.targetId ?? null,
      JSON.stringify(params.metadata ?? {}),
      params.ipAddress ?? null,
      new Date().toISOString(),
    );
  } catch (err) {
    console.error('Audit log insert failed:', err);
  }
}

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: { windowMs: number; maxRequests: number; keyPrefix: string }) {
  const buckets = new Map<string, RateBucket>();

  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_RATE_LIMIT !== 'true') {
      next();
      return;
    }
    const identifier = req.user?.id ?? req.ip ?? 'unknown';
    const key = `${options.keyPrefix}:${identifier}`;
    const now = Date.now();
    const existing = buckets.get(key);

    if (!existing || existing.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + options.windowMs });
      next();
      return;
    }

    if (existing.count >= options.maxRequests) {
      const retryAfter = Math.ceil((existing.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(Math.max(1, retryAfter)));
      res.status(429).json({ error: 'Too many requests. Please slow down.' });
      return;
    }

    existing.count += 1;
    next();
  };
}
