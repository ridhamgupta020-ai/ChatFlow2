import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
import { Router, type Response } from 'express';
import multer from 'multer';
import { getDb } from '../db/database.ts';
import { isAllowedMimeType, validateFileMagicBytes } from '../lib/crypto.ts';
import {
  invalidateSessionCachesForUser,
  requireAdmin,
  requireAuth,
  writeAuditLog,
  type AuthRequest,
} from '../middleware/auth.ts';
import { assertConversationMember, getConversationMemberIds } from '../services/messaging.ts';
import { getSanitizedUserProfile, isBlockedBetween, isContactOf } from '../services/privacy.ts';
import { emitToUsers, getActiveWsConnectionCount } from '../ws/bus.ts';

const socialRouter = Router();
const statusUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

function getGeminiClient(): GoogleGenAI {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  return new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

socialRouter.use(requireAuth);

// ========================
// STATUS / STORIES
// ========================
socialRouter.get('/status', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const nowIso = new Date().toISOString();

  const rows = db
    .prepare(
      `SELECT s.*,
              EXISTS (SELECT 1 FROM muted_status_users m WHERE m.owner_id = ? AND m.muted_user_id = s.user_id) AS is_muted
       FROM statuses s
       WHERE s.expires_at > ?
       ORDER BY s.created_at DESC`,
    )
    .all(req.user!.id, nowIso) as Array<Record<string, unknown>>;

  const visible = [];
  for (const r of rows) {
    const ownerId = String(r.user_id);
    const isSelf = ownerId === req.user!.id;
    if (!isSelf) {
      if (isBlockedBetween(req.user!.id, ownerId).anyBlocked) continue;
      const privacy = String(r.privacy);
      if (privacy === 'contacts' && !isContactOf(ownerId, req.user!.id)) continue;
      if (privacy === 'except') continue;
    }

    const views = db
      .prepare('SELECT viewer_id, reaction, viewed_at FROM status_views WHERE status_id = ? ORDER BY viewed_at DESC')
      .all(String(r.id)) as Array<{ viewer_id: string; reaction: string | null; viewed_at: string }>;

    const viewedByMe = views.some((v) => v.viewer_id === req.user!.id);

    visible.push({
      id: String(r.id),
      userId: ownerId,
      author: getSanitizedUserProfile(ownerId, req.user!.id),
      type: String(r.type),
      content: String(r.content),
      mediaUrl: r.media_path ? `/api/v1/status/media/${String(r.id)}` : null,
      backgroundColor: r.background_color ? String(r.background_color) : '#181818',
      caption: r.caption ? String(r.caption) : '',
      privacy: String(r.privacy),
      isMuted: Boolean(r.is_muted),
      viewedByMe,
      viewCount: views.length,
      viewers: isSelf
        ? views.map((v) => ({
            user: getSanitizedUserProfile(v.viewer_id, req.user!.id),
            reaction: v.reaction,
            viewedAt: v.viewed_at,
          }))
        : undefined,
      expiresAt: String(r.expires_at),
      createdAt: String(r.created_at),
    });
  }

  res.json({ statuses: visible });
});

socialRouter.post('/status', statusUpload.single('media'), (req: AuthRequest, res: Response) => {
  const { type, content, backgroundColor, caption, privacy } = req.body ?? {};
  const statusType = type === 'image' || type === 'video' ? type : 'text';
  let mediaPath: string | null = null;

  if (statusType !== 'text') {
    if (!req.file) {
      res.status(400).json({ error: 'Media file is required for photo/video status' });
      return;
    }
    if (!isAllowedMimeType(req.file.mimetype) || !validateFileMagicBytes(req.file.buffer, req.file.mimetype)) {
      res.status(400).json({ error: 'Invalid status media file' });
      return;
    }
    const baseDir = path.resolve(process.cwd(), 'data', 'statuses');
    fs.mkdirSync(baseDir, { recursive: true });
    const fileName = `${req.user!.id}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const fullPath = path.resolve(baseDir, fileName);
    if (!fullPath.startsWith(baseDir + path.sep)) {
      res.status(400).json({ error: 'Invalid path' });
      return;
    }
    fs.writeFileSync(fullPath, req.file.buffer);
    mediaPath = fileName;
  } else if (!content || !String(content).trim()) {
    res.status(400).json({ error: 'Text status content is required' });
    return;
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
  const statusId = crypto.randomUUID();
  const validPrivacy = privacy === 'everyone' || privacy === 'contacts' ? privacy : 'contacts';

  getDb()
    .prepare(
      `INSERT INTO statuses (id, user_id, type, content, media_path, background_color, caption, privacy, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      statusId,
      req.user!.id,
      statusType,
      String(content ?? '').trim().slice(0, 700),
      mediaPath,
      String(backgroundColor ?? '#181818').slice(0, 24),
      String(caption ?? '').trim().slice(0, 300),
      validPrivacy,
      expiresAt,
      now.toISOString(),
    );

  // Notify contacts
  const contactRows = getDb()
    .prepare('SELECT owner_id FROM contacts WHERE contact_user_id = ?')
    .all(req.user!.id) as Array<{ owner_id: string }>;
  emitToUsers(
    contactRows.map((c) => c.owner_id),
    'status.created',
    { statusId, userId: req.user!.id },
  );

  res.status(201).json({ id: statusId, expiresAt });
});

socialRouter.get('/status/media/:id', (req: AuthRequest, res: Response) => {
  const row = getDb()
    .prepare('SELECT media_path FROM statuses WHERE id = ? AND expires_at > ?')
    .get(String(req.params.id), new Date().toISOString()) as { media_path: string | null } | undefined;
  if (!row?.media_path) {
    res.status(404).json({ error: 'Status media not found' });
    return;
  }
  const baseDir = path.resolve(process.cwd(), 'data', 'statuses');
  const fullPath = path.resolve(baseDir, path.basename(row.media_path));
  if (!fullPath.startsWith(baseDir + path.sep) || !fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'File missing' });
    return;
  }
  res.sendFile(fullPath);
});

socialRouter.post('/status/:id/view', (req: AuthRequest, res: Response) => {
  const statusId = String(req.params.id);
  const reaction = req.body?.reaction ? String(req.body.reaction).slice(0, 16) : null;
  getDb()
    .prepare(
      `INSERT INTO status_views (id, status_id, viewer_id, reaction, viewed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (status_id, viewer_id) DO UPDATE SET reaction = COALESCE(excluded.reaction, status_views.reaction)`,
    )
    .run(crypto.randomUUID(), statusId, req.user!.id, reaction, new Date().toISOString());
  res.json({ ok: true });
});

socialRouter.post('/status/mute/:userId', (req: AuthRequest, res: Response) => {
  getDb()
    .prepare(
      `INSERT INTO muted_status_users (owner_id, muted_user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(req.user!.id, String(req.params.userId), new Date().toISOString());
  res.json({ muted: true });
});

socialRouter.delete('/status/mute/:userId', (req: AuthRequest, res: Response) => {
  getDb()
    .prepare('DELETE FROM muted_status_users WHERE owner_id = ? AND muted_user_id = ?')
    .run(req.user!.id, String(req.params.userId));
  res.json({ muted: false });
});

socialRouter.delete('/status/:id', (req: AuthRequest, res: Response) => {
  const result = getDb()
    .prepare('DELETE FROM statuses WHERE id = ? AND user_id = ?')
    .run(String(req.params.id), req.user!.id);
  if (result.changes === 0) {
    res.status(404).json({ error: 'Status not found' });
    return;
  }
  res.json({ deleted: true });
});

// ========================
// WEBRTC CALLS & HISTORY
// ========================
socialRouter.get('/calls/ice-servers', (_req: AuthRequest, res: Response) => {
  const iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }> = [
    { urls: process.env.STUN_URL || 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL,
    });
  }

  res.json({ iceServers });
});

socialRouter.get('/calls', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT c.*
       FROM calls c
       LEFT JOIN call_participants cp ON cp.call_id = c.id
       WHERE c.caller_id = ? OR cp.user_id = ?
       ORDER BY c.started_at DESC
       LIMIT 60`,
    )
    .all(req.user!.id, req.user!.id) as Array<Record<string, unknown>>;

  const calls = rows.map((r) => {
    const participants = (
      db.prepare('SELECT user_id, state FROM call_participants WHERE call_id = ?').all(String(r.id)) as Array<{
        user_id: string;
        state: string;
      }>
    ).map((p) => ({
      user: getSanitizedUserProfile(p.user_id, req.user!.id),
      state: p.state,
    }));

    return {
      id: String(r.id),
      conversationId: r.conversation_id ? String(r.conversation_id) : null,
      callerId: String(r.caller_id),
      caller: getSanitizedUserProfile(String(r.caller_id), req.user!.id),
      callType: String(r.call_type),
      status: String(r.status),
      startedAt: String(r.started_at),
      answeredAt: r.answered_at ? String(r.answered_at) : null,
      endedAt: r.ended_at ? String(r.ended_at) : null,
      durationSeconds: Number(r.duration_seconds ?? 0),
      participants,
    };
  });

  res.json({ calls });
});

socialRouter.post('/calls', (req: AuthRequest, res: Response) => {
  const { conversationId, targetUserId, callType } = req.body ?? {};
  const validType = callType === 'video' ? 'video' : 'voice';
  const db = getDb();

  let recipientIds: string[] = [];
  if (conversationId) {
    assertConversationMember(String(conversationId), req.user!.id);
    recipientIds = getConversationMemberIds(String(conversationId)).filter((id) => id !== req.user!.id);
  } else if (targetUserId) {
    recipientIds = [String(targetUserId)];
  }

  if (recipientIds.length === 0) {
    res.status(400).json({ error: 'Call recipient is required' });
    return;
  }

  for (const rid of recipientIds) {
    if (isBlockedBetween(req.user!.id, rid).anyBlocked) {
      res.status(403).json({ error: 'Cannot call a blocked user' });
      return;
    }
  }

  const callId = crypto.randomUUID();
  const nowIso = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO calls (id, conversation_id, caller_id, call_type, status, started_at)
       VALUES (?, ?, ?, ?, 'ringing', ?)`,
    ).run(callId, conversationId ?? null, req.user!.id, validType, nowIso);

    const insertPart = db.prepare(
      `INSERT INTO call_participants (id, call_id, user_id, state, joined_at) VALUES (?, ?, ?, ?, ?)`,
    );
    insertPart.run(crypto.randomUUID(), callId, req.user!.id, 'connected', nowIso);
    for (const rid of recipientIds) {
      insertPart.run(crypto.randomUUID(), callId, rid, 'ringing', null);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  emitToUsers(recipientIds, 'call.initiated', {
    callId,
    conversationId: conversationId ?? null,
    callerId: req.user!.id,
    caller: getSanitizedUserProfile(req.user!.id, recipientIds[0]),
    callType: validType,
    startedAt: nowIso,
  });

  res.status(201).json({ callId, status: 'ringing', startedAt: nowIso });
});

socialRouter.patch('/calls/:id', (req: AuthRequest, res: Response) => {
  const callId = String(req.params.id);
  const { status } = req.body ?? {};
  const validStatuses = new Set(['active', 'ended', 'missed', 'rejected', 'busy']);
  if (!validStatuses.has(status)) {
    res.status(400).json({ error: 'Invalid call status' });
    return;
  }

  const db = getDb();
  const call = db.prepare('SELECT * FROM calls WHERE id = ?').get(callId) as Record<string, unknown> | undefined;
  if (!call) {
    res.status(404).json({ error: 'Call not found' });
    return;
  }

  const nowIso = new Date().toISOString();
  let durationSeconds = Number(call.duration_seconds ?? 0);
  const answeredAt = status === 'active' && !call.answered_at ? nowIso : (call.answered_at as string | null);
  const endedAt = status === 'ended' || status === 'missed' || status === 'rejected' || status === 'busy' ? nowIso : null;

  if (endedAt && answeredAt) {
    durationSeconds = Math.max(0, Math.round((new Date(endedAt).getTime() - new Date(answeredAt).getTime()) / 1000));
  }

  db.prepare(
    `UPDATE calls SET status = ?, answered_at = ?, ended_at = ?, duration_seconds = ? WHERE id = ?`,
  ).run(status, answeredAt, endedAt, durationSeconds, callId);

  if (status === 'active') {
    db.prepare(`UPDATE call_participants SET state = 'connected', joined_at = ? WHERE call_id = ? AND user_id = ?`).run(
      nowIso,
      callId,
      req.user!.id,
    );
  } else if (status === 'rejected') {
    db.prepare(`UPDATE call_participants SET state = 'declined', left_at = ? WHERE call_id = ? AND user_id = ?`).run(
      nowIso,
      callId,
      req.user!.id,
    );
  }

  const participants = db
    .prepare('SELECT user_id FROM call_participants WHERE call_id = ?')
    .all(callId) as Array<{ user_id: string }>;
  const targetUsers = participants.map((p) => p.user_id).filter((uid) => uid !== req.user!.id);

  const eventType =
    status === 'active' ? 'call.accepted' : status === 'rejected' || status === 'busy' ? 'call.rejected' : 'call.ended';
  emitToUsers(targetUsers, eventType, {
    callId,
    status,
    durationSeconds,
    byUserId: req.user!.id,
  });

  res.json({ callId, status, durationSeconds });
});

// ========================
// NOTIFICATIONS
// ========================
socialRouter.get('/notifications', (req: AuthRequest, res: Response) => {
  const rows = getDb()
    .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 50')
    .all(req.user!.id) as Array<Record<string, unknown>>;

  res.json({
    notifications: rows.map((r) => ({
      id: String(r.id),
      type: String(r.type),
      title: String(r.title),
      body: String(r.body),
      data: JSON.parse(String(r.data_json || '{}')),
      isRead: Boolean(r.is_read),
      createdAt: String(r.created_at),
    })),
  });
});

socialRouter.post('/notifications/read-all', (req: AuthRequest, res: Response) => {
  getDb().prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user!.id);
  res.json({ ok: true });
});

socialRouter.post('/notifications/push-subscribe', (req: AuthRequest, res: Response) => {
  const { endpoint, keys } = req.body ?? {};
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    res.status(400).json({ error: 'Valid Web Push subscription object is required' });
    return;
  }
  getDb()
    .prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id`,
    )
    .run(crypto.randomUUID(), req.user!.id, String(endpoint), String(keys.p256dh), String(keys.auth), new Date().toISOString());
  res.status(201).json({ subscribed: true });
});

// ========================
// OPTIONAL CONSENT-GATED AI ASSIST
// ========================
function assertAiConsent(userId: string): void {
  const row = getDb()
    .prepare('SELECT ai_consent_granted, ai_features_enabled FROM user_settings WHERE user_id = ?')
    .get(userId) as { ai_consent_granted: number; ai_features_enabled: number } | undefined;
  if (!row || !row.ai_consent_granted || !row.ai_features_enabled) {
    throw new Error('AI_CONSENT_REQUIRED');
  }
}

socialRouter.post('/ai/assist', async (req: AuthRequest, res: Response) => {
  try {
    assertAiConsent(req.user!.id);
  } catch {
    res.status(403).json({ error: 'Enable optional AI features with explicit consent in Settings first.' });
    return;
  }

  const { mode, text, targetLanguage, conversationMessages } = req.body ?? {};
  try {
    const ai = getGeminiClient();

    if (mode === 'smart_replies') {
      const context = Array.isArray(conversationMessages)
        ? conversationMessages.slice(-6).map((m: { sender?: string; content?: string }) => `${m.sender ?? 'User'}: ${m.content ?? ''}`).join('\n')
        : String(text ?? '');
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Suggest 3 concise, natural reply options (under 8 words each) for this chat snippet:\n${context}`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              replies: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
          },
        },
      });
      res.json(JSON.parse(resp.text ?? '{"replies":[]}'));
      return;
    }

    if (mode === 'translate') {
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Translate the following message accurately into ${String(targetLanguage || 'English')}. Return only the translated text.\n\n${String(text ?? '')}`,
      });
      res.json({ result: resp.text?.trim() ?? '' });
      return;
    }

    if (mode === 'grammar') {
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Proofread and fix grammar/spelling while preserving tone and meaning. Return only the corrected text.\n\n${String(text ?? '')}`,
      });
      res.json({ result: resp.text?.trim() ?? '' });
      return;
    }

    if (mode === 'summarize') {
      const context = Array.isArray(conversationMessages)
        ? conversationMessages.slice(-40).map((m: { sender?: string; content?: string }) => `${m.sender ?? 'User'}: ${m.content ?? ''}`).join('\n')
        : String(text ?? '');
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Summarize the key decisions, questions, and action items from this conversation in 3-5 concise bullet points:\n\n${context}`,
      });
      res.json({ result: resp.text?.trim() ?? '' });
      return;
    }

    if (mode === 'spam_check') {
      const resp = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `Classify whether this message looks like phishing, scam, or spam. Return JSON.\n\n${String(text ?? '')}`,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isSpam: { type: Type.BOOLEAN },
              reason: { type: Type.STRING },
            },
          },
        },
      });
      res.json(JSON.parse(resp.text ?? '{"isSpam":false,"reason":""}'));
      return;
    }

    res.status(400).json({ error: 'Unsupported AI mode' });
  } catch (err) {
    console.error('AI assist error:', err);
    res.status(502).json({ error: err instanceof Error ? err.message : 'AI service unavailable' });
  }
});

socialRouter.post('/ai/transcribe', statusUpload.single('audio'), async (req: AuthRequest, res: Response) => {
  try {
    assertAiConsent(req.user!.id);
  } catch {
    res.status(403).json({ error: 'Enable optional AI features with explicit consent in Settings first.' });
    return;
  }
  if (!req.file) {
    res.status(400).json({ error: 'Audio file is required' });
    return;
  }
  try {
    const ai = getGeminiClient();
    const resp = await ai.models.generateContent({
      model: 'gemini-3.5-transcribe',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: req.file.mimetype || 'audio/webm',
              data: req.file.buffer.toString('base64'),
            },
          },
          { text: 'Transcribe this voice message accurately.' },
        ],
      },
    });
    res.json({ transcript: resp.text?.trim() ?? '' });
  } catch (err) {
    console.error('AI transcribe error:', err);
    res.status(502).json({ error: err instanceof Error ? err.message : 'Transcription unavailable' });
  }
});

// ========================
// PROTECTED ADMIN DASHBOARD (Aggregate metrics only — never private message text)
// ========================
socialRouter.get('/admin/overview', requireAdmin, (_req: AuthRequest, res: Response) => {
  const db = getDb();
  const now = Date.now();
  const dayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const monthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();

  const totalUsers = (db.prepare('SELECT COUNT(*) AS c FROM users WHERE deleted_at IS NULL').get() as { c: number }).c;
  const dau = (db.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM user_profiles WHERE last_seen_at >= ?').get(dayAgo) as { c: number }).c;
  const mau = (db.prepare('SELECT COUNT(DISTINCT user_id) AS c FROM user_profiles WHERE last_seen_at >= ?').get(monthAgo) as { c: number }).c;
  const messageVolume = (db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
  const activeConversations = (db.prepare('SELECT COUNT(*) AS c FROM conversations').get() as { c: number }).c;
  const groupCount = (db.prepare('SELECT COUNT(*) AS c FROM groups').get() as { c: number }).c;
  const callCount = (db.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c;
  const openReports = (db.prepare(`SELECT COUNT(*) AS c FROM reports WHERE status IN ('open', 'reviewing')`).get() as { c: number }).c;
  const storageBytes = (db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS s FROM message_attachments').get() as { s: number }).s;

  res.json({
    metrics: {
      totalUsers,
      dailyActiveUsers: dau,
      monthlyActiveUsers: mau,
      messageVolume,
      activeConversations,
      groupCount,
      callCount,
      openReports,
      storageBytes,
      activeWsConnections: getActiveWsConnectionCount(),
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    },
  });
});

socialRouter.get('/admin/users', requireAdmin, (_req: AuthRequest, res: Response) => {
  const rows = getDb()
    .prepare(
      `SELECT u.id, u.username, u.email, u.phone, u.role, u.is_suspended, u.created_at,
              p.display_name, p.is_online, p.last_seen_at
       FROM users u
       INNER JOIN user_profiles p ON p.user_id = u.id
       WHERE u.deleted_at IS NULL
       ORDER BY u.created_at DESC
       LIMIT 100`,
    )
    .all() as Array<Record<string, unknown>>;

  res.json({
    users: rows.map((r) => ({
      id: String(r.id),
      username: String(r.username),
      email: r.email ? String(r.email) : null,
      phone: r.phone ? String(r.phone) : null,
      displayName: String(r.display_name),
      role: String(r.role),
      isSuspended: Boolean(r.is_suspended),
      isOnline: Boolean(r.is_online),
      lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
      createdAt: String(r.created_at),
    })),
  });
});

socialRouter.post('/admin/users/:id/suspend', requireAdmin, async (req: AuthRequest, res: Response) => {
  const targetId = String(req.params.id);
  if (targetId === req.user!.id) {
    res.status(400).json({ error: 'Cannot suspend yourself' });
    return;
  }
  const nowIso = new Date().toISOString();
  await invalidateSessionCachesForUser(targetId);
  getDb().prepare('UPDATE users SET is_suspended = 1, updated_at = ? WHERE id = ?').run(nowIso, targetId);
  getDb().prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ?').run(nowIso, targetId);
  writeAuditLog({
    actorId: req.user!.id,
    action: 'admin.user_suspended',
    targetType: 'user',
    targetId,
    ipAddress: req.ip,
  });
  res.json({ suspended: true });
});

socialRouter.post('/admin/users/:id/restore', requireAdmin, (req: AuthRequest, res: Response) => {
  const targetId = String(req.params.id);
  getDb()
    .prepare('UPDATE users SET is_suspended = 0, updated_at = ? WHERE id = ?')
    .run(new Date().toISOString(), targetId);
  writeAuditLog({
    actorId: req.user!.id,
    action: 'admin.user_restored',
    targetType: 'user',
    targetId,
    ipAddress: req.ip,
  });
  res.json({ suspended: false });
});

socialRouter.get('/admin/reports', requireAdmin, (_req: AuthRequest, res: Response) => {
  const rows = getDb()
    .prepare(
      `SELECT r.*, ru.username AS reporter_username, tu.username AS target_username
       FROM reports r
       LEFT JOIN users ru ON ru.id = r.reporter_id
       LEFT JOIN users tu ON tu.id = r.target_user_id
       ORDER BY r.created_at DESC LIMIT 100`,
    )
    .all() as Array<Record<string, unknown>>;

  res.json({
    reports: rows.map((r) => ({
      id: String(r.id),
      reporterUsername: r.reporter_username ? String(r.reporter_username) : 'unknown',
      targetUsername: r.target_username ? String(r.target_username) : null,
      targetUserId: r.target_user_id ? String(r.target_user_id) : null,
      category: String(r.category),
      details: String(r.details),
      status: String(r.status),
      resolutionNote: r.resolution_note ? String(r.resolution_note) : null,
      createdAt: String(r.created_at),
    })),
  });
});

socialRouter.patch('/admin/reports/:id', requireAdmin, (req: AuthRequest, res: Response) => {
  const status = req.body?.status;
  if (!['open', 'reviewing', 'resolved', 'dismissed'].includes(status)) {
    res.status(400).json({ error: 'Invalid report status' });
    return;
  }
  getDb()
    .prepare('UPDATE reports SET status = ?, reviewed_by = ?, resolution_note = ?, updated_at = ? WHERE id = ?')
    .run(status, req.user!.id, String(req.body?.resolutionNote ?? '').slice(0, 500), new Date().toISOString(), String(req.params.id));

  writeAuditLog({
    actorId: req.user!.id,
    action: 'admin.report_updated',
    targetType: 'report',
    targetId: String(req.params.id),
    metadata: { status },
    ipAddress: req.ip,
  });
  res.json({ status });
});

socialRouter.get('/admin/audit-logs', requireAdmin, (_req: AuthRequest, res: Response) => {
  const rows = getDb()
    .prepare(
      `SELECT a.*, u.username AS actor_username
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_id
       ORDER BY a.created_at DESC LIMIT 100`,
    )
    .all() as Array<Record<string, unknown>>;

  res.json({
    logs: rows.map((r) => ({
      id: String(r.id),
      actorUsername: r.actor_username ? String(r.actor_username) : 'system',
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: r.target_id ? String(r.target_id) : null,
      createdAt: String(r.created_at),
    })),
  });
});

export default socialRouter;
