import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Response } from 'express';
import multer from 'multer';
import { getDb } from '../db/database.ts';
import { isAllowedMimeType, validateFileMagicBytes } from '../lib/crypto.ts';
import { createDistributedRateLimiter } from '../lib/ratelimit.ts';
import {
  getCachedUserProfile,
  getUserPresenceRedis,
  invalidateConversationCaches,
  invalidateUserProfileCache,
  setCachedUserProfile,
} from '../lib/redis.ts';
import { requireAuth, writeAuditLog, type AuthRequest } from '../middleware/auth.ts';
import { canViewerSeePresence, getSanitizedUserProfile } from '../services/privacy.ts';
import { emitToUsers } from '../ws/bus.ts';

const usersRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
const searchLimiter = createDistributedRateLimiter({
  prefix: 'user-search',
  maxRequests: 60,
  window: '1 m',
  windowMs: 60_000,
});

const VALID_WALLPAPER_PRESETS = new Set([
  'default',
  'obsidian',
  'linen',
  'midnight_dune',
  'sage_plaster',
  'solid_dark',
  'slate_navy',
  'espresso',
  'deep_forest',
  'soft_sand',
  'mist_gray',
  'pattern_doodle',
  'pattern_grid',
  'pattern_topo',
  'pattern_dots',
]);

const VALID_WALLPAPER_PATTERNS = new Set(['none', 'doodle', 'grid', 'topo', 'dots']);

export function sanitizeChatWallpaper(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) {
    return null;
  }
  const parts = trimmed.split(';').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 3) {
    return null;
  }

  const base = parts[0];
  let normalizedBase: string | null = null;
  if (VALID_WALLPAPER_PRESETS.has(base)) {
    normalizedBase = base;
  } else if (/^solid:#[0-9a-fA-F]{6}$/.test(base)) {
    normalizedBase = `solid:${base.slice(6).toUpperCase()}`;
  } else if (/^\/api\/v1\/wallpapers\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(base)) {
    normalizedBase = base;
  }

  if (!normalizedBase) {
    return null;
  }

  let dim = 0;
  let pat = 'none';

  for (const param of parts.slice(1)) {
    if (param.startsWith('dim=')) {
      const val = Number(param.slice(4));
      if (!Number.isFinite(val) || val < 0 || val > 75) {
        return null;
      }
      dim = Math.round(val);
    } else if (param.startsWith('pat=')) {
      const pVal = param.slice(4);
      if (!VALID_WALLPAPER_PATTERNS.has(pVal)) {
        return null;
      }
      pat = pVal;
    } else {
      return null;
    }
  }

  const modifiers: string[] = [];
  if (dim > 0) modifiers.push(`dim=${dim}`);
  if (pat !== 'none') modifiers.push(`pat=${pat}`);
  return modifiers.length > 0 ? `${normalizedBase};${modifiers.join(';')}` : normalizedBase;
}

usersRouter.use(requireAuth);

function escapeSqlLike(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

usersRouter.get('/users/search', searchLimiter, async (req: AuthRequest, res: Response) => {
  const viewerId = req.user!.id;
  const rawQ = String(req.query.q ?? '').trim().toLowerCase();
  const q = rawQ.replace(/^@+/, '').slice(0, 64);
  const db = getDb();
  const pattern = `%${escapeSqlLike(q)}%`;

  const rows = db
    .prepare(
      `SELECT u.id
       FROM users u
       INNER JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id != ?
         AND u.deleted_at IS NULL
         AND u.is_suspended = 0
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.blocker_id = ? AND b.blocked_id = u.id)
              OR (b.blocker_id = u.id AND b.blocked_id = ?)
         )
         AND (? = '' OR LOWER(u.username) LIKE ? ESCAPE '\\' OR LOWER(p.display_name) LIKE ? ESCAPE '\\')
       ORDER BY p.is_online DESC, LOWER(p.display_name) ASC, LOWER(u.username) ASC
       LIMIT 30`,
    )
    .all(viewerId, viewerId, viewerId, q, pattern, pattern) as Array<{ id: string }>;

  const users = await Promise.all(
    rows.map(async (r) => {
      const profile = getSanitizedUserProfile(r.id, viewerId);
      if (!profile) return null;
      if (canViewerSeePresence(r.id, viewerId)) {
        const redisPresence = await getUserPresenceRedis(r.id);
        if (redisPresence?.isOnline) {
          profile.isOnline = true;
          profile.lastSeenAt = redisPresence.lastSeenAt;
        }
      }
      return profile;
    }),
  );

  res.json({ users: users.filter((u): u is NonNullable<typeof u> => u !== null) });
});

usersRouter.get('/users/qr/:token', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const row = db
    .prepare('SELECT user_id FROM user_profiles WHERE qr_code_token = ?')
    .get(String(req.params.token)) as { user_id: string } | undefined;

  if (!row) {
    res.status(404).json({ error: 'Profile not found for QR code' });
    return;
  }
  const profile = getSanitizedUserProfile(row.user_id, req.user!.id);
  if (!profile) {
    res.status(404).json({ error: 'User unavailable' });
    return;
  }
  res.json({ user: profile });
});

usersRouter.get('/users/:id', async (req: AuthRequest, res: Response) => {
  const targetId = String(req.params.id);
  const profile =
    targetId === req.user!.id
      ? ((await getCachedUserProfile<ReturnType<typeof getSanitizedUserProfile>>(targetId)) ??
          getSanitizedUserProfile(targetId, req.user!.id))
      : getSanitizedUserProfile(targetId, req.user!.id);

  if (!profile) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  if (targetId === req.user!.id) {
    void setCachedUserProfile(targetId, profile);
  } else if (canViewerSeePresence(targetId, req.user!.id)) {
    const redisPresence = await getUserPresenceRedis(targetId);
    if (redisPresence?.isOnline) {
      profile.isOnline = true;
      profile.lastSeenAt = redisPresence.lastSeenAt;
    }
  }

  res.json({ user: profile });
});

usersRouter.patch('/users/me/profile', (req: AuthRequest, res: Response) => {
  const { displayName, about, username } = req.body ?? {};
  const db = getDb();
  const nowIso = new Date().toISOString();

  if (username !== undefined) {
    const cleanUsername = String(username).trim().toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(cleanUsername)) {
      res.status(400).json({ error: 'Username must be 3-24 characters (a-z, 0-9, _)' });
      return;
    }
    const taken = db
      .prepare('SELECT id FROM users WHERE username = ? AND id != ?')
      .get(cleanUsername, req.user!.id);
    if (taken) {
      res.status(409).json({ error: 'Username is already taken' });
      return;
    }
    db.prepare('UPDATE users SET username = ?, updated_at = ? WHERE id = ?').run(
      cleanUsername,
      nowIso,
      req.user!.id,
    );
  }

  if (displayName !== undefined) {
    const cleanName = String(displayName).trim();
    if (!cleanName || cleanName.length > 60) {
      res.status(400).json({ error: 'Display name must be 1-60 characters' });
      return;
    }
    db.prepare('UPDATE user_profiles SET display_name = ?, updated_at = ? WHERE user_id = ?').run(
      cleanName,
      nowIso,
      req.user!.id,
    );
  }

  if (about !== undefined) {
    const cleanAbout = String(about).trim().slice(0, 240);
    db.prepare('UPDATE user_profiles SET about = ?, updated_at = ? WHERE user_id = ?').run(
      cleanAbout,
      nowIso,
      req.user!.id,
    );
  }

  void invalidateUserProfileCache(req.user!.id);
  void invalidateConversationCaches([req.user!.id]);
  res.json({ user: getSanitizedUserProfile(req.user!.id, req.user!.id) });
});

usersRouter.post('/users/me/avatar', upload.single('avatar'), (req: AuthRequest, res: Response) => {
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'Avatar image file is required' });
    return;
  }
  if (!file.mimetype.startsWith('image/') || !isAllowedMimeType(file.mimetype) || !validateFileMagicBytes(file.buffer, file.mimetype)) {
    res.status(400).json({ error: 'Invalid image file signature or unsupported format' });
    return;
  }

  const ext = file.mimetype === 'image/png' ? '.png' : file.mimetype === 'image/webp' ? '.webp' : '.jpg';
  const uploadDir = path.resolve(process.cwd(), 'data', 'avatars');
  fs.mkdirSync(uploadDir, { recursive: true });
  const fileName = `${req.user!.id}-${Date.now()}${ext}`;
  const fullPath = path.resolve(uploadDir, fileName);
  if (!fullPath.startsWith(uploadDir + path.sep)) {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }
  fs.writeFileSync(fullPath, file.buffer);

  const avatarUrl = `/api/v1/avatars/${fileName}`;
  getDb()
    .prepare('UPDATE user_profiles SET avatar_url = ?, updated_at = ? WHERE user_id = ?')
    .run(avatarUrl, new Date().toISOString(), req.user!.id);

  void invalidateUserProfileCache(req.user!.id);
  res.json({ avatarUrl });
});

usersRouter.get('/avatars/:filename', (req: AuthRequest, res: Response) => {
  const safeName = path.basename(String(req.params.filename));
  const uploadDir = path.resolve(process.cwd(), 'data', 'avatars');
  const fullPath = path.resolve(uploadDir, safeName);
  if (!fullPath.startsWith(uploadDir + path.sep) || !fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'Avatar not found' });
    return;
  }
  res.sendFile(fullPath);
});

usersRouter.post('/users/me/wallpaper', upload.single('wallpaper'), (req: AuthRequest, res: Response) => {
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'Wallpaper image file is required' });
    return;
  }
  if (!file.mimetype.startsWith('image/') || !isAllowedMimeType(file.mimetype) || !validateFileMagicBytes(file.buffer, file.mimetype)) {
    res.status(400).json({ error: 'Invalid image file signature or unsupported format' });
    return;
  }

  const ext = file.mimetype === 'image/png' ? '.png' : file.mimetype === 'image/webp' ? '.webp' : '.jpg';
  const uploadDir = path.resolve(process.cwd(), 'data', 'wallpapers');
  fs.mkdirSync(uploadDir, { recursive: true });

  // Clean up previous custom wallpapers belonging to this user
  const userPrefix = `${req.user!.id}-`;
  try {
    for (const existing of fs.readdirSync(uploadDir)) {
      if (existing.startsWith(userPrefix)) {
        const oldPath = path.resolve(uploadDir, existing);
        if (oldPath.startsWith(uploadDir + path.sep)) {
          fs.unlinkSync(oldPath);
        }
      }
    }
  } catch {
    // ignore cleanup failures
  }

  const fileName = `${userPrefix}${Date.now()}${ext}`;
  const fullPath = path.resolve(uploadDir, fileName);
  if (!fullPath.startsWith(uploadDir + path.sep)) {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }
  fs.writeFileSync(fullPath, file.buffer);

  const wallpaperUrl = `/api/v1/wallpapers/${fileName}`;
  const chatWallpaper = `${wallpaperUrl};dim=25`;
  getDb()
    .prepare('UPDATE user_settings SET chat_wallpaper = ?, updated_at = ? WHERE user_id = ?')
    .run(chatWallpaper, new Date().toISOString(), req.user!.id);

  void invalidateUserProfileCache(req.user!.id);
  res.json({ wallpaperUrl, chatWallpaper });
});

usersRouter.get('/wallpapers/:filename', (req: AuthRequest, res: Response) => {
  const safeName = path.basename(String(req.params.filename));
  if (!safeName.startsWith(`${req.user!.id}-`)) {
    res.status(403).json({ error: 'Access denied' });
    return;
  }
  const uploadDir = path.resolve(process.cwd(), 'data', 'wallpapers');
  const fullPath = path.resolve(uploadDir, safeName);
  if (!fullPath.startsWith(uploadDir + path.sep) || !fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'Wallpaper not found' });
    return;
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(fullPath);
});

// Contacts
usersRouter.get('/contacts', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT c.contact_user_id, c.nickname, c.created_at
       FROM contacts c
       WHERE c.owner_id = ?
       ORDER BY c.created_at DESC`,
    )
    .all(req.user!.id) as Array<{ contact_user_id: string; nickname: string | null; created_at: string }>;

  const contacts = rows
    .map((r) => {
      const profile = getSanitizedUserProfile(r.contact_user_id, req.user!.id);
      if (!profile) return null;
      return { ...profile, nickname: r.nickname, addedAt: r.created_at };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null);

  res.json({ contacts });
});

usersRouter.post('/contacts', (req: AuthRequest, res: Response) => {
  const { userId, nickname } = req.body ?? {};
  if (!userId || userId === req.user!.id) {
    res.status(400).json({ error: 'Valid contact userId is required' });
    return;
  }
  const db = getDb();
  const exists = db.prepare('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL').get(String(userId));
  if (!exists) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  db.prepare(
    `INSERT INTO contacts (id, owner_id, contact_user_id, nickname, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, contact_user_id) DO UPDATE SET nickname = excluded.nickname`,
  ).run(crypto.randomUUID(), req.user!.id, String(userId), nickname ? String(nickname).trim() : null, new Date().toISOString());

  res.status(201).json({ contact: getSanitizedUserProfile(String(userId), req.user!.id) });
});

usersRouter.delete('/contacts/:userId', (req: AuthRequest, res: Response) => {
  getDb()
    .prepare('DELETE FROM contacts WHERE owner_id = ? AND contact_user_id = ?')
    .run(req.user!.id, String(req.params.userId));
  res.json({ ok: true });
});

// Block / Unblock
usersRouter.get('/users/me/blocked', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare('SELECT blocked_id, reason, created_at FROM blocked_users WHERE blocker_id = ? ORDER BY created_at DESC')
    .all(req.user!.id) as Array<{ blocked_id: string; reason: string | null; created_at: string }>;

  const blocked = rows.map((r) => ({
    user: getSanitizedUserProfile(r.blocked_id, req.user!.id),
    reason: r.reason,
    blockedAt: r.created_at,
  }));
  res.json({ blocked });
});

usersRouter.post('/users/:userId/block', (req: AuthRequest, res: Response) => {
  const targetId = String(req.params.userId);
  if (targetId === req.user!.id) {
    res.status(400).json({ error: 'Cannot block yourself' });
    return;
  }
  const db = getDb();
  db.prepare(
    `INSERT INTO blocked_users (id, blocker_id, blocked_id, reason, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (blocker_id, blocked_id) DO NOTHING`,
  ).run(crypto.randomUUID(), req.user!.id, targetId, req.body?.reason ? String(req.body.reason) : null, new Date().toISOString());

  emitToUsers([req.user!.id, targetId], 'presence.updated', {
    userId: req.user!.id,
    isOnline: false,
    lastSeenAt: null,
  });
  writeAuditLog({
    actorId: req.user!.id,
    action: 'user.blocked',
    targetType: 'user',
    targetId,
    ipAddress: req.ip,
  });
  res.json({ blocked: true });
});

usersRouter.delete('/users/:userId/block', (req: AuthRequest, res: Response) => {
  getDb()
    .prepare('DELETE FROM blocked_users WHERE blocker_id = ? AND blocked_id = ?')
    .run(req.user!.id, String(req.params.userId));
  res.json({ blocked: false });
});

// Reporting
usersRouter.post('/reports', (req: AuthRequest, res: Response) => {
  const { targetUserId, targetConversationId, targetMessageId, category, details } = req.body ?? {};
  if (!category || typeof category !== 'string') {
    res.status(400).json({ error: 'Report category is required' });
    return;
  }
  const db = getDb();
  const reportId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO reports (id, reporter_id, target_user_id, target_conversation_id, target_message_id, category, details, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
  ).run(
    reportId,
    req.user!.id,
    targetUserId ?? null,
    targetConversationId ?? null,
    targetMessageId ?? null,
    category.trim().slice(0, 64),
    String(details ?? '').trim().slice(0, 1000),
    nowIso,
    nowIso,
  );
  writeAuditLog({
    actorId: req.user!.id,
    action: 'report.created',
    targetType: 'report',
    targetId: reportId,
    ipAddress: req.ip,
  });
  res.status(201).json({ reportId, status: 'open' });
});

// Settings & Privacy
usersRouter.get('/settings', (req: AuthRequest, res: Response) => {
  const row = getDb().prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.user!.id) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Settings not found' });
    return;
  }
  res.json({
    settings: {
      theme: String(row.theme),
      fontSize: String(row.font_size),
      chatWallpaper: String(row.chat_wallpaper),
      profilePhotoVisibility: String(row.profile_photo_visibility),
      lastSeenVisibility: String(row.last_seen_visibility),
      onlineVisibility: String(row.online_visibility),
      aboutVisibility: String(row.about_visibility),
      groupAddPermission: String(row.group_add_permission),
      statusVisibility: String(row.status_visibility),
      readReceiptsEnabled: Boolean(row.read_receipts_enabled),
      notificationPreview: Boolean(row.notification_preview),
      notificationSound: Boolean(row.notification_sound),
      doNotDisturb: Boolean(row.do_not_disturb),
      disappearingDefaultSeconds: Number(row.disappearing_default_seconds),
      aiConsentGranted: Boolean(row.ai_consent_granted),
      aiFeaturesEnabled: Boolean(row.ai_features_enabled),
    },
  });
});

usersRouter.patch('/settings', (req: AuthRequest, res: Response) => {
  const body = req.body ?? {};
  const db = getDb();
  const current = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(req.user!.id) as Record<
    string,
    unknown
  >;
  if (!current) {
    res.status(404).json({ error: 'Settings not found' });
    return;
  }

  const validVis = new Set(['everyone', 'contacts', 'nobody']);
  const validThemes = new Set(['light', 'dark', 'system']);
  const validFont = new Set(['small', 'medium', 'large']);

  const theme = validThemes.has(body.theme) ? body.theme : String(current.theme);
  const fontSize = validFont.has(body.fontSize) ? body.fontSize : String(current.font_size);
  let chatWallpaper = String(current.chat_wallpaper);
  if (body.chatWallpaper !== undefined) {
    if (typeof body.chatWallpaper !== 'string') {
      res.status(400).json({ error: 'Invalid chat wallpaper selection' });
      return;
    }
    const sanitized = sanitizeChatWallpaper(body.chatWallpaper);
    if (!sanitized) {
      res.status(400).json({ error: 'Invalid chat wallpaper selection' });
      return;
    }
    chatWallpaper = sanitized;
  }
  const profilePhotoVisibility = validVis.has(body.profilePhotoVisibility)
    ? body.profilePhotoVisibility
    : String(current.profile_photo_visibility);
  const lastSeenVisibility = validVis.has(body.lastSeenVisibility)
    ? body.lastSeenVisibility
    : String(current.last_seen_visibility);
  const onlineVisibility = validVis.has(body.onlineVisibility)
    ? body.onlineVisibility
    : String(current.online_visibility);
  const aboutVisibility = validVis.has(body.aboutVisibility)
    ? body.aboutVisibility
    : String(current.about_visibility);
  const groupAddPermission = validVis.has(body.groupAddPermission)
    ? body.groupAddPermission
    : String(current.group_add_permission);
  const statusVisibility = validVis.has(body.statusVisibility)
    ? body.statusVisibility
    : String(current.status_visibility);
  const readReceiptsEnabled =
    typeof body.readReceiptsEnabled === 'boolean' ? (body.readReceiptsEnabled ? 1 : 0) : Number(current.read_receipts_enabled);
  const notificationPreview =
    typeof body.notificationPreview === 'boolean' ? (body.notificationPreview ? 1 : 0) : Number(current.notification_preview);
  const notificationSound =
    typeof body.notificationSound === 'boolean' ? (body.notificationSound ? 1 : 0) : Number(current.notification_sound);
  const doNotDisturb =
    typeof body.doNotDisturb === 'boolean' ? (body.doNotDisturb ? 1 : 0) : Number(current.do_not_disturb);
  const disappearingDefaultSeconds =
    typeof body.disappearingDefaultSeconds === 'number' && body.disappearingDefaultSeconds >= 0
      ? Math.floor(body.disappearingDefaultSeconds)
      : Number(current.disappearing_default_seconds);
  const aiConsentGranted =
    typeof body.aiConsentGranted === 'boolean' ? (body.aiConsentGranted ? 1 : 0) : Number(current.ai_consent_granted);
  const aiFeaturesEnabled =
    aiConsentGranted === 0
      ? 0
      : typeof body.aiFeaturesEnabled === 'boolean'
        ? body.aiFeaturesEnabled
          ? 1
          : 0
        : Number(current.ai_features_enabled);

  db.prepare(
    `UPDATE user_settings SET
       theme = ?, font_size = ?, chat_wallpaper = ?,
       profile_photo_visibility = ?, last_seen_visibility = ?, online_visibility = ?,
       about_visibility = ?, group_add_permission = ?, status_visibility = ?,
       read_receipts_enabled = ?, notification_preview = ?, notification_sound = ?,
       do_not_disturb = ?, disappearing_default_seconds = ?,
       ai_consent_granted = ?, ai_features_enabled = ?, updated_at = ?
     WHERE user_id = ?`,
  ).run(
    theme,
    fontSize,
    chatWallpaper,
    profilePhotoVisibility,
    lastSeenVisibility,
    onlineVisibility,
    aboutVisibility,
    groupAddPermission,
    statusVisibility,
    readReceiptsEnabled,
    notificationPreview,
    notificationSound,
    doNotDisturb,
    disappearingDefaultSeconds,
    aiConsentGranted,
    aiFeaturesEnabled,
    new Date().toISOString(),
    req.user!.id,
  );

  void invalidateUserProfileCache(req.user!.id);
  res.json({
    settings: {
      theme,
      fontSize,
      chatWallpaper,
      profilePhotoVisibility,
      lastSeenVisibility,
      onlineVisibility,
      aboutVisibility,
      groupAddPermission,
      statusVisibility,
      readReceiptsEnabled: Boolean(readReceiptsEnabled),
      notificationPreview: Boolean(notificationPreview),
      notificationSound: Boolean(notificationSound),
      doNotDisturb: Boolean(doNotDisturb),
      disappearingDefaultSeconds,
      aiConsentGranted: Boolean(aiConsentGranted),
      aiFeaturesEnabled: Boolean(aiFeaturesEnabled),
    },
  });
});

usersRouter.get('/settings/storage', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const breakdown = db
    .prepare(
      `SELECT c.id AS conversation_id, c.title, c.type,
              COUNT(ma.id) AS file_count,
              COALESCE(SUM(ma.size_bytes), 0) AS total_bytes
       FROM conversation_members cm
       INNER JOIN conversations c ON c.id = cm.conversation_id
       LEFT JOIN messages m ON m.conversation_id = c.id
       LEFT JOIN message_attachments ma ON ma.message_id = m.id
       WHERE cm.user_id = ?
       GROUP BY c.id
       ORDER BY total_bytes DESC`,
    )
    .all(req.user!.id) as Array<Record<string, unknown>>;

  const totalBytes = breakdown.reduce((acc, row) => acc + Number(row.total_bytes), 0);
  res.json({
    totalBytes,
    conversations: breakdown.map((r) => ({
      conversationId: String(r.conversation_id),
      title: r.title ? String(r.title) : 'Direct Chat',
      type: String(r.type),
      fileCount: Number(r.file_count),
      totalBytes: Number(r.total_bytes),
    })),
  });
});

export default usersRouter;
