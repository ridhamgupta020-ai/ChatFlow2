import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getDb } from '../db/database.ts';
import { verifySupabaseAccessToken } from '../db/supabaseClient.ts';
import {
  generateNumericOtp,
  generateOpaqueToken,
  hashSecret,
  hashToken,
  isSafePublicHttpUrl,
  isSafeRedirectDestination,
  verifySecret,
} from '../lib/crypto.ts';
import { getFirebaseOAuthClientId, verifyFirebaseIdToken } from '../lib/firebaseToken.ts';
import { createDistributedRateLimiter } from '../lib/ratelimit.ts';
import {
  clearSessionCookie,
  invalidateSessionCacheById,
  invalidateSessionCachesForUser,
  requireAuth,
  setSessionCookie,
  writeAuditLog,
  type AuthRequest,
} from '../middleware/auth.ts';

const authRouter = Router();
const authLimiter = createDistributedRateLimiter({
  prefix: 'auth',
  maxRequests: 30,
  window: '1 m',
  windowMs: 60_000,
});
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14; // 14 days

function createUserSession(params: {
  userId: string;
  deviceName: string;
  deviceType?: string;
  userAgent?: string;
  ipAddress?: string;
}): { token: string; sessionId: string; deviceId: string; expiresAt: string } {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const deviceId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const rawToken = generateOpaqueToken(32);
  const tokenHash = hashToken(rawToken);

  db.prepare(
    `INSERT INTO devices (id, user_id, device_name, device_type, user_agent, push_capable, last_active_at, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(deviceId, params.userId, params.deviceName, params.deviceType ?? 'web', params.userAgent ?? null, nowIso, nowIso);

  db.prepare(
    `INSERT INTO sessions (id, user_id, device_id, token_hash, ip_address, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sessionId, params.userId, deviceId, tokenHash, params.ipAddress ?? null, expiresAt, nowIso);

  return { token: rawToken, sessionId, deviceId, expiresAt };
}

function ensureUniqueUsername(rawBase: string): string {
  const db = getDb();
  let cleaned = rawBase.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (cleaned.length < 3) {
    cleaned = `user_${cleaned || 'cf'}`.slice(0, 16);
  }
  cleaned = cleaned.slice(0, 18);

  for (let attempt = 0; attempt < 12; attempt++) {
    const suffix = attempt === 0 ? `${crypto.randomInt(100, 999)}` : `${crypto.randomInt(1000, 99999)}`;
    const candidate = `${cleaned}_${suffix}`.slice(0, 24);
    const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(candidate);
    if (!exists) {
      return candidate;
    }
  }
  return `user_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
}

function ensureUserProfileSynced(
  userId: string,
  options?: { displayName?: string; avatarUrl?: string | null; markOnline?: boolean },
): void {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const qrToken = generateOpaqueToken(16);

  const userRow = db
    .prepare('SELECT username FROM users WHERE id = ?')
    .get(userId) as { username: string } | undefined;
  if (!userRow) return;

  const fallbackDisplay = options?.displayName?.trim() || userRow.username;

  db.prepare(
    `INSERT INTO user_profiles (user_id, display_name, about, avatar_url, qr_code_token, last_seen_at, is_online, updated_at)
     VALUES (?, ?, 'Hey there! I am using ChatFlow.', ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO NOTHING`,
  ).run(
    userId,
    fallbackDisplay,
    options?.avatarUrl ?? null,
    qrToken,
    nowIso,
    options?.markOnline ? 1 : 0,
    nowIso,
  );

  db.prepare(
    `INSERT INTO user_settings (user_id, updated_at)
     VALUES (?, ?)
     ON CONFLICT (user_id) DO NOTHING`,
  ).run(userId, nowIso);

  if (options?.displayName?.trim()) {
    db.prepare(
      `UPDATE user_profiles
       SET display_name = CASE WHEN display_name = '' OR display_name = ? THEN ? ELSE display_name END,
           updated_at = ?
       WHERE user_id = ?`,
    ).run(userRow.username, options.displayName.trim(), nowIso, userId);
  }
  if (options?.avatarUrl) {
    db.prepare(
      `UPDATE user_profiles SET avatar_url = COALESCE(avatar_url, ?), updated_at = ? WHERE user_id = ?`,
    ).run(options.avatarUrl, nowIso, userId);
  }
  if (options?.markOnline) {
    db.prepare(
      `UPDATE user_profiles SET is_online = 1, last_seen_at = ?, updated_at = ? WHERE user_id = ?`,
    ).run(nowIso, nowIso, userId);
  }

  // Ensure personal Saved Notes conversation exists idempotently
  const hasSelfConv = db
    .prepare(`SELECT 1 FROM conversations WHERE created_by = ? AND type = 'self' LIMIT 1`)
    .get(userId);
  if (!hasSelfConv) {
    const selfConvId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO conversations (id, type, title, description, created_by, created_at, updated_at)
       VALUES (?, 'self', 'Saved Notes', 'Personal notes, links, and reminders', ?, ?, ?)`,
    ).run(selfConvId, userId, nowIso, nowIso);
    db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'owner', 'personal', ?)
       ON CONFLICT (conversation_id, user_id) DO NOTHING`,
    ).run(crypto.randomUUID(), selfConvId, userId, nowIso);
  }
}

function provisionNewUser(params: {
  authProvider: string;
  externalAuthId?: string | null;
  email?: string | null;
  phone?: string | null;
  username: string;
  displayName: string;
  passwordHash?: string | null;
  avatarUrl?: string | null;
}): string {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const userId = crypto.randomUUID();
  const qrToken = generateOpaqueToken(16);

  const existingAdmin = db.prepare(`SELECT 1 FROM users WHERE role = 'admin' LIMIT 1`).get();
  const bootstrapEmail = process.env.ADMIN_BOOTSTRAP_EMAIL?.toLowerCase().trim();
  const isBootstrapAdmin =
    !existingAdmin || (bootstrapEmail && params.email && params.email.toLowerCase().trim() === bootstrapEmail);
  const role = isBootstrapAdmin ? 'admin' : 'user';

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO users (id, auth_provider, external_auth_id, email, phone, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      userId,
      params.authProvider,
      params.externalAuthId ?? null,
      params.email ? params.email.toLowerCase().trim() : null,
      params.phone ? params.phone.trim() : null,
      params.username.toLowerCase().trim(),
      params.passwordHash ?? null,
      role,
      nowIso,
      nowIso,
    );

    db.prepare(
      `INSERT INTO user_profiles (user_id, display_name, about, avatar_url, qr_code_token, last_seen_at, is_online, updated_at)
       VALUES (?, ?, 'Hey there! I am using ChatFlow.', ?, ?, ?, 1, ?)
       ON CONFLICT (user_id) DO NOTHING`,
    ).run(userId, params.displayName.trim(), params.avatarUrl ?? null, qrToken, nowIso, nowIso);

    db.prepare(
      `INSERT INTO user_settings (user_id, updated_at)
       VALUES (?, ?)
       ON CONFLICT (user_id) DO NOTHING`,
    ).run(userId, nowIso);

    // Create Saved Notes (self-chat) conversation
    const selfConvId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO conversations (id, type, title, description, created_by, created_at, updated_at)
       VALUES (?, 'self', 'Saved Notes', 'Personal notes, links, and reminders', ?, ?, ?)`,
    ).run(selfConvId, userId, nowIso, nowIso);

    db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'owner', 'personal', ?)`,
    ).run(crypto.randomUUID(), selfConvId, userId, nowIso);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return userId;
}

function getFullUserState(userId: string) {
  ensureUserProfileSynced(userId);
  const db = getDb();
  const user = db
    .prepare(
      `SELECT u.id, u.auth_provider, u.email, u.phone, u.username, u.role, u.two_step_enabled, u.created_at,
              p.display_name, p.about, p.avatar_url, p.qr_code_token, p.is_online, p.last_seen_at
       FROM users u
       INNER JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = ? AND u.deleted_at IS NULL`,
    )
    .get(userId) as Record<string, unknown> | undefined;

  if (!user) return null;

  const settings = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId) as
    | Record<string, unknown>
    | undefined;

  return {
    id: String(user.id),
    authProvider: String(user.auth_provider),
    email: user.email ? String(user.email) : null,
    phone: user.phone ? String(user.phone) : null,
    username: String(user.username),
    role: String(user.role),
    twoStepEnabled: Boolean(user.two_step_enabled),
    displayName: String(user.display_name),
    about: String(user.about),
    avatarUrl: user.avatar_url ? String(user.avatar_url) : null,
    qrCodeToken: String(user.qr_code_token),
    isOnline: Boolean(user.is_online),
    lastSeenAt: user.last_seen_at ? String(user.last_seen_at) : null,
    createdAt: String(user.created_at),
    settings: settings
      ? {
          theme: String(settings.theme),
          fontSize: String(settings.font_size),
          chatWallpaper: String(settings.chat_wallpaper),
          profilePhotoVisibility: String(settings.profile_photo_visibility),
          lastSeenVisibility: String(settings.last_seen_visibility),
          onlineVisibility: String(settings.online_visibility),
          aboutVisibility: String(settings.about_visibility),
          groupAddPermission: String(settings.group_add_permission),
          statusVisibility: String(settings.status_visibility),
          readReceiptsEnabled: Boolean(settings.read_receipts_enabled),
          notificationPreview: Boolean(settings.notification_preview),
          notificationSound: Boolean(settings.notification_sound),
          doNotDisturb: Boolean(settings.do_not_disturb),
          disappearingDefaultSeconds: Number(settings.disappearing_default_seconds),
          aiConsentGranted: Boolean(settings.ai_consent_granted),
          aiFeaturesEnabled: Boolean(settings.ai_features_enabled),
        }
      : null,
  };
}

authRouter.post('/register', authLimiter, (req: Request, res: Response) => {
  const { email, phone, username, displayName, password, deviceName } = req.body ?? {};
  if (!username || typeof username !== 'string' || !/^[a-zA-Z0-9_]{3,24}$/.test(username.trim())) {
    res.status(400).json({ error: 'Username must be 3-24 characters (letters, numbers, underscores)' });
    return;
  }
  if (!displayName || typeof displayName !== 'string' || displayName.trim().length < 1 || displayName.trim().length > 60) {
    res.status(400).json({ error: 'Display name must be between 1 and 60 characters' });
    return;
  }
  if (!password || typeof password !== 'string' || password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters' });
    return;
  }
  if (!email && !phone) {
    res.status(400).json({ error: 'Either email or phone number is required' });
    return;
  }

  const db = getDb();
  const normalizedUsername = username.trim().toLowerCase();
  const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
  const normalizedPhone = phone ? String(phone).trim() : null;

  const conflict = db
    .prepare(
      `SELECT id FROM users WHERE username = ? OR (email IS NOT NULL AND email = ?) OR (phone IS NOT NULL AND phone = ?)`,
    )
    .get(normalizedUsername, normalizedEmail, normalizedPhone);

  if (conflict) {
    res.status(409).json({ error: 'An account with that username, email, or phone already exists' });
    return;
  }

  const userId = provisionNewUser({
    authProvider: normalizedEmail ? 'email' : 'phone',
    email: normalizedEmail,
    phone: normalizedPhone,
    username: normalizedUsername,
    displayName: displayName.trim(),
    passwordHash: hashSecret(password),
  });

  const session = createUserSession({
    userId,
    deviceName: typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim() : 'Web Browser',
    userAgent: req.headers['user-agent'],
    ipAddress: req.ip,
  });

  setSessionCookie(res, session.token, Math.floor(SESSION_TTL_MS / 1000));
  writeAuditLog({
    actorId: userId,
    action: 'auth.register',
    targetType: 'user',
    targetId: userId,
    ipAddress: req.ip,
  });

  res.status(201).json({
    accessToken: session.token,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    expiresAt: session.expiresAt,
    user: getFullUserState(userId),
  });
});

authRouter.post('/login', authLimiter, (req: Request, res: Response) => {
  const { identifier, password, twoStepPin, deviceName } = req.body ?? {};
  if (!identifier || !password) {
    res.status(400).json({ error: 'Identifier and password are required' });
    return;
  }

  const db = getDb();
  const cleanId = String(identifier).trim().toLowerCase();
  const user = db
    .prepare(
      `SELECT id, password_hash, two_step_enabled, two_step_pin_hash, is_suspended, deleted_at
       FROM users
       WHERE username = ? OR email = ? OR phone = ?`,
    )
    .get(cleanId, cleanId, String(identifier).trim()) as
    | {
        id: string;
        password_hash: string | null;
        two_step_enabled: number;
        two_step_pin_hash: string | null;
        is_suspended: number;
        deleted_at: string | null;
      }
    | undefined;

  if (!user || !verifySecret(String(password), user.password_hash)) {
    res.status(401).json({ error: 'Invalid credentials' });
    return;
  }
  if (user.is_suspended) {
    res.status(403).json({ error: 'This account has been suspended by moderation' });
    return;
  }
  if (user.deleted_at) {
    res.status(403).json({ error: 'Account was deleted. Use account recovery to restore it.' });
    return;
  }
  if (user.two_step_enabled) {
    if (!twoStepPin) {
      res.status(200).json({ requiresTwoStep: true });
      return;
    }
    if (!verifySecret(String(twoStepPin), user.two_step_pin_hash)) {
      res.status(401).json({ error: 'Invalid two-step verification PIN' });
      return;
    }
  }

  const session = createUserSession({
    userId: user.id,
    deviceName: typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim() : 'Web Browser',
    userAgent: req.headers['user-agent'],
    ipAddress: req.ip,
  });

  setSessionCookie(res, session.token, Math.floor(SESSION_TTL_MS / 1000));
  writeAuditLog({
    actorId: user.id,
    action: 'auth.login',
    targetType: 'session',
    targetId: session.sessionId,
    ipAddress: req.ip,
  });

  res.json({
    accessToken: session.token,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    expiresAt: session.expiresAt,
    user: getFullUserState(user.id),
  });
});

authRouter.post('/phone/request-otp', authLimiter, (req: Request, res: Response) => {
  const { phone } = req.body ?? {};
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  if (!/^\+?[0-9]{7,15}$/.test(cleanPhone)) {
    res.status(400).json({ error: 'Valid phone number required (digits with optional +)' });
    return;
  }

  const db = getDb();
  const code = generateNumericOtp(6);
  const codeHash = hashSecret(code);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 5 * 60_000).toISOString();

  db.prepare(
    `INSERT INTO otp_challenges (id, identifier, code_hash, purpose, attempts, expires_at, created_at)
     VALUES (?, ?, ?, 'phone_auth', 0, ?, ?)`,
  ).run(crypto.randomUUID(), cleanPhone, codeHash, expiresAt, now.toISOString());

  // Only expose preview OTP in non-production preview when no SMS gateway is configured
  const hasSmsGateway = Boolean(process.env.SMS_WEBHOOK_URL);
  res.json({
    sent: true,
    expiresAt,
    deliveryMode: hasSmsGateway ? 'sms' : 'preview',
    previewCode: !hasSmsGateway && process.env.NODE_ENV !== 'production' ? code : undefined,
  });
});

authRouter.post('/phone/verify-otp', authLimiter, (req: Request, res: Response) => {
  const { phone, code, username, displayName, deviceName } = req.body ?? {};
  const cleanPhone = typeof phone === 'string' ? phone.trim() : '';
  const cleanCode = typeof code === 'string' ? code.trim() : '';

  if (!cleanPhone || !cleanCode) {
    res.status(400).json({ error: 'Phone number and verification code are required' });
    return;
  }

  const db = getDb();
  const nowIso = new Date().toISOString();
  const challenge = db
    .prepare(
      `SELECT * FROM otp_challenges
       WHERE identifier = ? AND purpose = 'phone_auth' AND consumed_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(cleanPhone, nowIso) as
    | { id: string; code_hash: string; attempts: number }
    | undefined;

  if (!challenge) {
    res.status(400).json({ error: 'OTP expired or not found' });
    return;
  }
  if (challenge.attempts >= 5) {
    res.status(429).json({ error: 'Too many invalid OTP attempts. Request a new code.' });
    return;
  }

  if (!verifySecret(cleanCode, challenge.code_hash)) {
    db.prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?').run(challenge.id);
    res.status(401).json({ error: 'Incorrect verification code' });
    return;
  }

  db.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ?').run(nowIso, challenge.id);

  let existingUser = db
    .prepare('SELECT id, is_suspended, deleted_at FROM users WHERE phone = ?')
    .get(cleanPhone) as { id: string; is_suspended: number; deleted_at: string | null } | undefined;

  let userId: string;
  if (existingUser) {
    if (existingUser.is_suspended) {
      res.status(403).json({ error: 'Account suspended' });
      return;
    }
    if (existingUser.deleted_at) {
      res.status(403).json({ error: 'Account deleted' });
      return;
    }
    userId = existingUser.id;
  } else {
    const baseName = `user_${cleanPhone.replace(/\D/g, '').slice(-6)}`;
    const chosenUsername =
      typeof username === 'string' &&
      /^[a-zA-Z0-9_]{3,24}$/.test(username.trim()) &&
      !db.prepare('SELECT 1 FROM users WHERE username = ?').get(username.trim().toLowerCase())
        ? username.trim().toLowerCase()
        : ensureUniqueUsername(baseName);
    const chosenDisplay =
      typeof displayName === 'string' && displayName.trim() ? displayName.trim() : chosenUsername;

    userId = provisionNewUser({
      authProvider: 'phone',
      phone: cleanPhone,
      username: chosenUsername,
      displayName: chosenDisplay,
    });
  }

  const session = createUserSession({
    userId,
    deviceName: typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim() : 'Mobile / Web',
    userAgent: req.headers['user-agent'],
    ipAddress: req.ip,
  });

  setSessionCookie(res, session.token, Math.floor(SESSION_TTL_MS / 1000));
  res.json({
    accessToken: session.token,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    expiresAt: session.expiresAt,
    user: getFullUserState(userId),
  });
});

authRouter.post('/google-exchange', authLimiter, async (req: Request, res: Response) => {
  const { googleAccessToken, idToken, deviceName } = req.body ?? {};
  if (!googleAccessToken && !idToken) {
    res.status(400).json({ error: 'Google token is required' });
    return;
  }

  interface VerifiedGoogleProfile {
    sub: string;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
    picture?: string;
    aud?: string;
  }

  let profile: VerifiedGoogleProfile | null = null;

  try {
    if (typeof googleAccessToken === 'string' && googleAccessToken.trim()) {
      const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${googleAccessToken.trim()}` },
      });
      if (resp.ok) {
        const info = (await resp.json()) as VerifiedGoogleProfile;
        if (info.sub) {
          profile = info;
        }
      }
    }

    if (!profile && typeof idToken === 'string' && idToken.trim()) {
      // 1. Try Firebase Auth ID token verification (used by Firebase signInWithPopup / signInWithRedirect)
      const fbProfile = await verifyFirebaseIdToken(idToken.trim());
      if (fbProfile && fbProfile.sub) {
        profile = fbProfile;
      } else {
        // 2. Fallback to Google OAuth ID token verification
        const resp = await fetch(
          `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken.trim())}`,
        );
        if (resp.ok) {
          const info = (await resp.json()) as VerifiedGoogleProfile;
          const expectedClientId = getFirebaseOAuthClientId();
          const audValid = !expectedClientId || !info.aud || info.aud === expectedClientId;
          if (info.sub && audValid) {
            profile = info;
          }
        }
      }
    }
  } catch (err) {
    console.error('Google token verification network error:', err);
  }

  if (!profile || !profile.sub) {
    res.status(401).json({ error: 'Google token verification failed' });
    return;
  }

  const db = getDb();
  const normalizedEmail = profile.email ? profile.email.toLowerCase().trim() : null;
  const existing = db
    .prepare(
      'SELECT id, is_suspended, deleted_at FROM users WHERE external_auth_id = ? OR (email IS NOT NULL AND email = ?)',
    )
    .get(profile.sub, normalizedEmail ?? '') as
    | { id: string; is_suspended: number; deleted_at: string | null }
    | undefined;

  const safeAvatar = isSafePublicHttpUrl(profile.picture ?? '')?.toString() ?? null;

  let userId: string;
  if (existing) {
    if (existing.is_suspended || existing.deleted_at) {
      res.status(403).json({ error: 'Account unavailable' });
      return;
    }
    userId = existing.id;
    db.prepare(`UPDATE users SET external_auth_id = COALESCE(external_auth_id, ?) WHERE id = ?`).run(
      profile.sub,
      userId,
    );
    ensureUserProfileSynced(userId, {
      displayName: profile.name?.trim(),
      avatarUrl: safeAvatar,
      markOnline: true,
    });
  } else {
    const baseName = normalizedEmail?.split('@')[0] ?? 'user';
    const chosenUsername = ensureUniqueUsername(baseName);
    const displayName = profile.name?.trim() || chosenUsername;

    userId = provisionNewUser({
      authProvider: 'google',
      externalAuthId: profile.sub,
      email: normalizedEmail,
      username: chosenUsername,
      displayName,
      avatarUrl: safeAvatar,
    });
  }

  const session = createUserSession({
    userId,
    deviceName: typeof deviceName === 'string' ? deviceName : 'Web Browser',
    userAgent: req.headers['user-agent'],
    ipAddress: req.ip,
  });

  setSessionCookie(res, session.token, Math.floor(SESSION_TTL_MS / 1000));
  writeAuditLog({
    actorId: userId,
    action: 'auth.google_login',
    targetType: 'session',
    targetId: session.sessionId,
    ipAddress: req.ip,
  });

  res.json({
    accessToken: session.token,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    expiresAt: session.expiresAt,
    user: getFullUserState(userId),
  });
});

authRouter.get('/public-config', (_req: Request, res: Response) => {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || null;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || null;
  res.json({
    supabaseUrl,
    supabaseAnonKey,
    appUrl: process.env.APP_URL || null,
    googleRedirectPath: '/auth/supabase-callback',
    googleOnly: true,
  });
});

authRouter.post('/supabase-exchange', authLimiter, async (req: Request, res: Response) => {
  const { supabaseAccessToken, username, deviceName, redirectTo } = req.body ?? {};
  if (!supabaseAccessToken || typeof supabaseAccessToken !== 'string') {
    res.status(400).json({ error: 'Supabase access token is required' });
    return;
  }

  if (typeof redirectTo === 'string' && redirectTo.trim()) {
    const allowedOrigins: string[] = [];
    if (process.env.APP_URL) {
      try {
        allowedOrigins.push(new URL(process.env.APP_URL).origin);
      } catch {
        // ignore invalid APP_URL
      }
    }
    if (req.headers.host) {
      allowedOrigins.push(`https://${req.headers.host}`, `http://${req.headers.host}`);
    }
    if (!isSafeRedirectDestination(redirectTo, allowedOrigins)) {
      res.status(400).json({ error: 'Invalid redirect destination' });
      return;
    }
  }

  const supaUser = await verifySupabaseAccessToken(supabaseAccessToken);
  if (!supaUser) {
    res.status(401).json({ error: 'Supabase token verification failed or Supabase is not configured' });
    return;
  }

  const db = getDb();
  const normalizedEmail = supaUser.email ? supaUser.email.toLowerCase().trim() : null;
  const emailVerified = Boolean(
    supaUser.email_confirmed_at ||
      supaUser.user_metadata?.email_verified === true ||
      supaUser.user_metadata?.email_verified === 'true',
  );
  const rawAvatar =
    (supaUser.user_metadata?.avatar_url as string | undefined) ||
    (supaUser.user_metadata?.picture as string | undefined) ||
    '';
  const safeAvatar = isSafePublicHttpUrl(rawAvatar)?.toString() ?? null;
  const displayHint =
    (supaUser.user_metadata?.full_name as string | undefined) ||
    (supaUser.user_metadata?.name as string | undefined) ||
    undefined;

  const findExisting = () => {
    const byExternal = db
      .prepare('SELECT id, is_suspended, deleted_at FROM users WHERE external_auth_id = ?')
      .get(supaUser.id) as { id: string; is_suspended: number; deleted_at: string | null } | undefined;
    if (byExternal) return byExternal;
    if (normalizedEmail && emailVerified) {
      return db
        .prepare('SELECT id, is_suspended, deleted_at FROM users WHERE LOWER(email) = ?')
        .get(normalizedEmail) as { id: string; is_suspended: number; deleted_at: string | null } | undefined;
    }
    return undefined;
  };

  let userId: string | null = null;
  let isNewUser = false;

  const existing = findExisting();
  if (existing) {
    if (existing.is_suspended || existing.deleted_at) {
      res.status(403).json({ error: 'Account unavailable' });
      return;
    }
    userId = existing.id;
    db.prepare(
      `UPDATE users
       SET external_auth_id = ?, auth_provider = 'google', email = COALESCE(email, ?), updated_at = ?
       WHERE id = ?`,
    ).run(supaUser.id, normalizedEmail, new Date().toISOString(), userId);
    ensureUserProfileSynced(userId, {
      displayName: displayHint,
      avatarUrl: safeAvatar,
      markOnline: true,
    });
  } else {
    const baseName = normalizedEmail?.split('@')[0] ?? 'user';
    const requestedClean = typeof username === 'string' ? username.trim().toLowerCase() : '';
    const chosenUsername =
      /^[a-z0-9_]{3,24}$/.test(requestedClean) &&
      !db.prepare('SELECT 1 FROM users WHERE LOWER(username) = ?').get(requestedClean)
        ? requestedClean
        : ensureUniqueUsername(baseName);
    const displayName = displayHint?.trim() || chosenUsername;

    try {
      userId = provisionNewUser({
        authProvider: 'google',
        externalAuthId: supaUser.id,
        email: normalizedEmail,
        phone: supaUser.phone ?? null,
        username: chosenUsername,
        displayName,
        avatarUrl: safeAvatar,
      });
      isNewUser = true;
    } catch (err) {
      // Handle concurrent first-time login race condition idempotently without duplicate profiles
      const raced = findExisting();
      if (!raced) {
        throw err;
      }
      if (raced.is_suspended || raced.deleted_at) {
        res.status(403).json({ error: 'Account unavailable' });
        return;
      }
      userId = raced.id;
      ensureUserProfileSynced(userId, {
        displayName: displayHint,
        avatarUrl: safeAvatar,
        markOnline: true,
      });
    }
  }

  const session = createUserSession({
    userId,
    deviceName: typeof deviceName === 'string' && deviceName.trim() ? deviceName.trim() : 'Web Browser',
    userAgent: req.headers['user-agent'],
    ipAddress: req.ip,
  });

  setSessionCookie(res, session.token, Math.floor(SESSION_TTL_MS / 1000));
  writeAuditLog({
    actorId: userId,
    action: isNewUser ? 'auth.supabase_google_register' : 'auth.supabase_google_login',
    targetType: 'session',
    targetId: session.sessionId,
    ipAddress: req.ip,
  });

  res.json({
    accessToken: session.token,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    expiresAt: session.expiresAt,
    isNewUser,
    user: getFullUserState(userId),
  });
});

authRouter.get('/me', requireAuth, (req: AuthRequest, res: Response) => {
  const user = getFullUserState(req.user!.id);
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  res.json({ user, sessionId: req.user!.sessionId, deviceId: req.user!.deviceId });
});

authRouter.post('/logout', requireAuth, async (req: AuthRequest, res: Response) => {
  const db = getDb();
  const nowIso = new Date().toISOString();
  await invalidateSessionCacheById(req.user!.sessionId);
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(nowIso, req.user!.sessionId);
  if (req.user!.deviceId) {
    db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(nowIso, req.user!.deviceId);
  }
  clearSessionCookie(res);
  writeAuditLog({
    actorId: req.user!.id,
    action: 'auth.logout',
    targetType: 'session',
    targetId: req.user!.sessionId,
    ipAddress: req.ip,
  });
  res.json({ ok: true });
});

authRouter.get('/sessions', requireAuth, (req: AuthRequest, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT s.id, s.device_id, s.ip_address, s.expires_at, s.created_at,
              d.device_name, d.device_type, d.user_agent, d.last_active_at
       FROM sessions s
       LEFT JOIN devices d ON d.id = s.device_id
       WHERE s.user_id = ? AND s.revoked_at IS NULL AND s.expires_at > ?
       ORDER BY d.last_active_at DESC`,
    )
    .all(req.user!.id, new Date().toISOString()) as Array<Record<string, unknown>>;

  res.json({
    sessions: rows.map((r) => ({
      id: String(r.id),
      deviceId: r.device_id ? String(r.device_id) : null,
      deviceName: String(r.device_name ?? 'Unknown Device'),
      deviceType: String(r.device_type ?? 'web'),
      userAgent: r.user_agent ? String(r.user_agent) : null,
      ipAddress: r.ip_address ? String(r.ip_address) : null,
      lastActiveAt: String(r.last_active_at ?? r.created_at),
      expiresAt: String(r.expires_at),
      isCurrent: String(r.id) === req.user!.sessionId,
    })),
  });
});

authRouter.delete('/sessions/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const targetSessionId = String(req.params.id);
  const result = db
    .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ?')
    .run(nowIso, targetSessionId, req.user!.id);

  if (result.changes === 0) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  await invalidateSessionCacheById(targetSessionId);
  writeAuditLog({
    actorId: req.user!.id,
    action: 'auth.session_revoked',
    targetType: 'session',
    targetId: targetSessionId,
    ipAddress: req.ip,
  });
  res.json({ ok: true });
});

authRouter.post('/sessions/revoke-all', requireAuth, async (req: AuthRequest, res: Response) => {
  const db = getDb();
  const nowIso = new Date().toISOString();
  await invalidateSessionCachesForUser(req.user!.id, req.user!.sessionId);
  db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ?').run(
    nowIso,
    req.user!.id,
    req.user!.sessionId,
  );
  res.json({ ok: true });
});

authRouter.post('/two-step/enable', requireAuth, (req: AuthRequest, res: Response) => {
  const { pin } = req.body ?? {};
  if (!pin || typeof pin !== 'string' || !/^[0-9]{6}$/.test(pin)) {
    res.status(400).json({ error: 'Two-step verification requires a 6-digit numeric PIN' });
    return;
  }
  const db = getDb();
  db.prepare('UPDATE users SET two_step_enabled = 1, two_step_pin_hash = ?, updated_at = ? WHERE id = ?').run(
    hashSecret(pin),
    new Date().toISOString(),
    req.user!.id,
  );
  res.json({ twoStepEnabled: true });
});

authRouter.post('/two-step/disable', requireAuth, (req: AuthRequest, res: Response) => {
  const db = getDb();
  db.prepare('UPDATE users SET two_step_enabled = 0, two_step_pin_hash = NULL, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    req.user!.id,
  );
  res.json({ twoStepEnabled: false });
});

// QR-based device linking
authRouter.post('/qr-link/create', authLimiter, (req: Request, res: Response) => {
  const { deviceName } = req.body ?? {};
  const db = getDb();
  const id = crypto.randomUUID();
  const secret = generateOpaqueToken(16);
  const expiresAt = new Date(Date.now() + 3 * 60_000).toISOString();

  db.prepare(
    `INSERT INTO qr_link_sessions (id, link_secret_hash, device_name, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, hashToken(secret), String(deviceName ?? 'Linked Web Device'), expiresAt, new Date().toISOString());

  res.status(201).json({
    linkId: id,
    linkSecret: secret,
    qrPayload: JSON.stringify({ type: 'chatflow-link', linkId: id, linkSecret: secret }),
    expiresAt,
  });
});

authRouter.get('/qr-link/:id/status', (req: Request, res: Response) => {
  const secret = String(req.query.secret ?? '');
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM qr_link_sessions WHERE id = ?')
    .get(String(req.params.id)) as Record<string, unknown> | undefined;

  if (!row || String(row.link_secret_hash) !== hashToken(secret)) {
    res.status(404).json({ error: 'Link session not found' });
    return;
  }
  if (String(row.expires_at) <= new Date().toISOString()) {
    res.status(410).json({ error: 'QR link expired' });
    return;
  }
  if (!row.approved_by_user_id || !row.issued_token) {
    res.json({ status: 'pending' });
    return;
  }

  const token = String(row.issued_token);
  // Clear issued_token after pickup
  db.prepare('UPDATE qr_link_sessions SET issued_token = NULL WHERE id = ?').run(String(req.params.id));
  setSessionCookie(res, token, Math.floor(SESSION_TTL_MS / 1000));
  res.json({
    status: 'approved',
    accessToken: token,
    user: getFullUserState(String(row.approved_by_user_id)),
  });
});

authRouter.post('/qr-link/:id/approve', requireAuth, (req: AuthRequest, res: Response) => {
  const { linkSecret } = req.body ?? {};
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM qr_link_sessions WHERE id = ?')
    .get(String(req.params.id)) as Record<string, unknown> | undefined;

  if (!row || String(row.link_secret_hash) !== hashToken(String(linkSecret ?? ''))) {
    res.status(404).json({ error: 'Invalid link challenge' });
    return;
  }
  if (String(row.expires_at) <= new Date().toISOString()) {
    res.status(410).json({ error: 'QR link expired' });
    return;
  }

  const session = createUserSession({
    userId: req.user!.id,
    deviceName: String(row.device_name),
    deviceType: 'linked_device',
    ipAddress: req.ip,
  });

  db.prepare('UPDATE qr_link_sessions SET approved_by_user_id = ?, issued_token = ? WHERE id = ?').run(
    req.user!.id,
    session.token,
    String(req.params.id),
  );

  writeAuditLog({
    actorId: req.user!.id,
    action: 'auth.qr_device_linked',
    targetType: 'device',
    targetId: session.deviceId,
    ipAddress: req.ip,
  });
  res.json({ ok: true, deviceId: session.deviceId });
});

authRouter.post('/account/delete', requireAuth, async (req: AuthRequest, res: Response) => {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const recoveryCode = generateNumericOtp(6);

  await invalidateSessionCachesForUser(req.user!.id);

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE users SET deleted_at = ?, recovery_token_hash = ?, updated_at = ? WHERE id = ?').run(
      nowIso,
      hashSecret(recoveryCode),
      nowIso,
      req.user!.id,
    );
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?').run(nowIso, req.user!.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  clearSessionCookie(res);
  res.json({ deleted: true, recoveryCode });
});

authRouter.post('/account/recover', authLimiter, (req: Request, res: Response) => {
  const { identifier, recoveryCode } = req.body ?? {};
  if (!identifier || !recoveryCode) {
    res.status(400).json({ error: 'Identifier and recovery code are required' });
    return;
  }
  const db = getDb();
  const cleanId = String(identifier).trim().toLowerCase();
  const user = db
    .prepare(
      `SELECT id, recovery_token_hash, deleted_at FROM users WHERE username = ? OR email = ? OR phone = ?`,
    )
    .get(cleanId, cleanId, String(identifier).trim()) as
    | { id: string; recovery_token_hash: string | null; deleted_at: string | null }
    | undefined;

  if (!user || !user.deleted_at || !verifySecret(String(recoveryCode), user.recovery_token_hash)) {
    res.status(400).json({ error: 'Invalid recovery details' });
    return;
  }

  db.prepare('UPDATE users SET deleted_at = NULL, recovery_token_hash = NULL, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    user.id,
  );

  const session = createUserSession({
    userId: user.id,
    deviceName: 'Recovered Web Session',
    ipAddress: req.ip,
  });
  setSessionCookie(res, session.token, Math.floor(SESSION_TTL_MS / 1000));
  res.json({ recovered: true, accessToken: session.token, user: getFullUserState(user.id) });
});

export default authRouter;
