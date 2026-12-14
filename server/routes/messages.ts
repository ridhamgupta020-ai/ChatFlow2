import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Response } from 'express';
import multer from 'multer';
import { getDb } from '../db/database.ts';
import { isSupabaseConfigured, uploadToSupabaseStorage } from '../db/supabaseClient.ts';
import { isAllowedMimeType, isSafePublicHttpUrl, validateFileMagicBytes } from '../lib/crypto.ts';
import { createDistributedRateLimiter } from '../lib/ratelimit.ts';
import { requireAuth, type AuthRequest } from '../middleware/auth.ts';
import {
  acknowledgeDelivery,
  assertConversationMember,
  deleteMessage,
  editMessage,
  getConversationMemberIds,
  getPaginatedMessages,
  hydrateMessage,
  markConversationRead,
  sendMessageWithIdempotency,
  ServiceError,
  toggleReaction,
  votePoll,
} from '../services/messaging.ts';
import { emitToUsers } from '../ws/bus.ts';

const messagesRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const sendLimiter = createDistributedRateLimiter({
  prefix: 'msg',
  maxRequests: 40,
  window: '10 s',
  windowMs: 10_000,
});
const uploadLimiter = createDistributedRateLimiter({
  prefix: 'upload',
  maxRequests: 20,
  window: '1 m',
  windowMs: 60_000,
});

messagesRouter.use(requireAuth);

function handleServiceError(res: Response, err: unknown): void {
  if (err instanceof ServiceError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  console.error('Messaging error:', err);
  res.status(500).json({ error: 'Internal server error' });
}

messagesRouter.get('/conversations/:id/messages', (req: AuthRequest, res: Response) => {
  try {
    const beforeSeq = req.query.beforeSeq !== undefined ? Number(req.query.beforeSeq) : undefined;
    const afterSeq = req.query.afterSeq !== undefined ? Number(req.query.afterSeq) : undefined;
    const aroundId = req.query.aroundId ? String(req.query.aroundId) : undefined;
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : 50;

    const result = getPaginatedMessages({
      conversationId: String(req.params.id),
      viewerUserId: req.user!.id,
      beforeSeq: Number.isFinite(beforeSeq) ? beforeSeq : undefined,
      afterSeq: Number.isFinite(afterSeq) ? afterSeq : undefined,
      aroundId,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    res.json(result);
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.get('/messages/sync', (req: AuthRequest, res: Response) => {
  const sinceSeq = Number(req.query.sinceSeq ?? 0);
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT m.id
       FROM messages m
       INNER JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
       WHERE cm.user_id = ? AND m.seq > ?
       ORDER BY m.seq ASC
       LIMIT 200`,
    )
    .all(req.user!.id, Number.isFinite(sinceSeq) ? sinceSeq : 0) as Array<{ id: string }>;

  const messages = rows
    .map((r) => hydrateMessage(r.id, req.user!.id))
    .filter((m): m is NonNullable<typeof m> => m !== null);

  res.json({ messages });
});

messagesRouter.post('/messages', sendLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const {
      conversationId,
      clientMessageId,
      type,
      content,
      metadata,
      replyToId,
      forwardedFromId,
      isViewOnce,
      scheduledAt,
      attachmentIds,
    } = req.body ?? {};

    const result = await sendMessageWithIdempotency({
      conversationId: String(conversationId ?? ''),
      senderId: req.user!.id,
      clientMessageId: String(clientMessageId ?? crypto.randomUUID()),
      type: String(type ?? 'text'),
      content: String(content ?? ''),
      metadata: typeof metadata === 'object' && metadata ? metadata : {},
      replyToId: replyToId ? String(replyToId) : null,
      forwardedFromId: forwardedFromId ? String(forwardedFromId) : null,
      isViewOnce: Boolean(isViewOnce),
      scheduledAt: scheduledAt ? String(scheduledAt) : null,
      attachmentIds: Array.isArray(attachmentIds) ? attachmentIds.map(String) : undefined,
    });

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.patch('/messages/:id', (req: AuthRequest, res: Response) => {
  try {
    const updated = editMessage(String(req.params.id), req.user!.id, String(req.body?.content ?? ''));
    res.json({ message: updated });
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.delete('/messages/:id', (req: AuthRequest, res: Response) => {
  try {
    const scope = req.query.scope === 'everyone' || req.body?.scope === 'everyone' ? 'everyone' : 'me';
    const result = deleteMessage(String(req.params.id), req.user!.id, scope);
    res.json(result);
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.post('/messages/bulk-delete', (req: AuthRequest, res: Response) => {
  try {
    const ids: string[] = Array.isArray(req.body?.messageIds) ? req.body.messageIds.map(String) : [];
    const scope = req.body?.scope === 'everyone' ? 'everyone' : 'me';
    for (const id of ids.slice(0, 100)) {
      deleteMessage(id, req.user!.id, scope);
    }
    res.json({ deletedCount: ids.length });
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.post('/messages/:id/delivered', (req: AuthRequest, res: Response) => {
  try {
    acknowledgeDelivery(String(req.params.id), req.user!.id);
    res.json({ ok: true });
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.post('/conversations/:id/read', (req: AuthRequest, res: Response) => {
  try {
    const upToSeq = req.body?.upToSeq !== undefined ? Number(req.body.upToSeq) : undefined;
    markConversationRead(String(req.params.id), req.user!.id, upToSeq);
    res.json({ ok: true });
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.post('/messages/:id/reactions', (req: AuthRequest, res: Response) => {
  try {
    const message = toggleReaction(String(req.params.id), req.user!.id, String(req.body?.emoji ?? ''));
    res.json({ message });
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.post('/messages/:id/poll-vote', (req: AuthRequest, res: Response) => {
  try {
    const message = votePoll(String(req.params.id), req.user!.id, String(req.body?.optionId ?? ''));
    res.json({ message });
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.post('/messages/:id/view-once', (req: AuthRequest, res: Response) => {
  const messageId = String(req.params.id);
  const db = getDb();
  const row = db.prepare('SELECT id, conversation_id, is_view_once, viewed_by_json FROM messages WHERE id = ?').get(messageId) as
    | { id: string; conversation_id: string; is_view_once: number; viewed_by_json: string }
    | undefined;
  if (!row || !row.is_view_once) {
    res.status(404).json({ error: 'View-once message not found' });
    return;
  }
  assertConversationMember(row.conversation_id, req.user!.id);
  const viewedBy = JSON.parse(row.viewed_by_json || '[]') as string[];
  if (!viewedBy.includes(req.user!.id)) {
    viewedBy.push(req.user!.id);
    db.prepare('UPDATE messages SET viewed_by_json = ?, updated_at = ? WHERE id = ?').run(
      JSON.stringify(viewedBy),
      new Date().toISOString(),
      messageId,
    );
  }
  res.json({ viewed: true });
});

// Starred & Pinned messages
messagesRouter.get('/messages/starred', (req: AuthRequest, res: Response) => {
  const rows = getDb()
    .prepare('SELECT message_id FROM starred_messages WHERE user_id = ? ORDER BY starred_at DESC LIMIT 100')
    .all(req.user!.id) as Array<{ message_id: string }>;

  const messages = rows
    .map((r) => hydrateMessage(r.message_id, req.user!.id))
    .filter((m): m is NonNullable<typeof m> => m !== null);
  res.json({ messages });
});

messagesRouter.post('/messages/:id/star', (req: AuthRequest, res: Response) => {
  const messageId = String(req.params.id);
  const db = getDb();
  const msg = db.prepare('SELECT conversation_id FROM messages WHERE id = ?').get(messageId) as
    | { conversation_id: string }
    | undefined;
  if (!msg) {
    res.status(404).json({ error: 'Message not found' });
    return;
  }
  assertConversationMember(msg.conversation_id, req.user!.id);

  const existing = db
    .prepare('SELECT id FROM starred_messages WHERE user_id = ? AND message_id = ?')
    .get(req.user!.id, messageId) as { id: string } | undefined;

  if (existing) {
    db.prepare('DELETE FROM starred_messages WHERE id = ?').run(existing.id);
    res.json({ starred: false });
  } else {
    db.prepare('INSERT INTO starred_messages (id, user_id, message_id, starred_at) VALUES (?, ?, ?, ?)').run(
      crypto.randomUUID(),
      req.user!.id,
      messageId,
      new Date().toISOString(),
    );
    res.json({ starred: true });
  }
});

messagesRouter.post('/messages/:id/pin', (req: AuthRequest, res: Response) => {
  const messageId = String(req.params.id);
  const db = getDb();
  const msg = db.prepare('SELECT conversation_id FROM messages WHERE id = ?').get(messageId) as
    | { conversation_id: string }
    | undefined;
  if (!msg) {
    res.status(404).json({ error: 'Message not found' });
    return;
  }
  assertConversationMember(msg.conversation_id, req.user!.id);

  const existing = db
    .prepare('SELECT id FROM pinned_messages WHERE conversation_id = ? AND message_id = ?')
    .get(msg.conversation_id, messageId) as { id: string } | undefined;

  if (existing) {
    db.prepare('DELETE FROM pinned_messages WHERE id = ?').run(existing.id);
    emitToUsers(getConversationMemberIds(msg.conversation_id), 'conversation.updated', {
      conversationId: msg.conversation_id,
    });
    res.json({ pinned: false });
  } else {
    db.prepare(
      'INSERT INTO pinned_messages (id, conversation_id, message_id, pinned_by, pinned_at) VALUES (?, ?, ?, ?, ?)',
    ).run(crypto.randomUUID(), msg.conversation_id, messageId, req.user!.id, new Date().toISOString());
    emitToUsers(getConversationMemberIds(msg.conversation_id), 'conversation.updated', {
      conversationId: msg.conversation_id,
    });
    res.json({ pinned: true });
  }
});

// SSRF-safe Link Preview
messagesRouter.post('/messages/link-preview', async (req: AuthRequest, res: Response) => {
  const safeUrl = isSafePublicHttpUrl(String(req.body?.url ?? ''));
  if (!safeUrl) {
    res.status(400).json({ error: 'Invalid or disallowed URL' });
    return;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const resp = await fetch(safeUrl.toString(), {
      signal: controller.signal,
      headers: { 'User-Agent': 'ChatFlowLinkPreview/1.0' },
      redirect: 'manual',
    });
    clearTimeout(timer);
    if (!resp.ok) {
      res.json({ url: safeUrl.toString(), title: safeUrl.hostname, description: '' });
      return;
    }
    const html = (await resp.text()).slice(0, 64_000);
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const descMatch = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    res.json({
      url: safeUrl.toString(),
      domain: safeUrl.hostname,
      title: titleMatch?.[1]?.trim() ?? safeUrl.hostname,
      description: descMatch?.[1]?.trim() ?? '',
    });
  } catch {
    res.json({ url: safeUrl.toString(), domain: safeUrl.hostname, title: safeUrl.hostname, description: '' });
  }
});

// Attachments Upload & Authenticated Streaming
messagesRouter.post('/attachments/upload', uploadLimiter, upload.single('file'), async (req: AuthRequest, res: Response) => {
  const file = req.file;
  const conversationId = String(req.body?.conversationId ?? '');
  if (!file) {
    res.status(400).json({ error: 'File is required' });
    return;
  }
  if (conversationId) {
    try {
      assertConversationMember(conversationId, req.user!.id);
    } catch (err) {
      handleServiceError(res, err);
      return;
    }
  }
  if (!isAllowedMimeType(file.mimetype) || !validateFileMagicBytes(file.buffer, file.mimetype)) {
    res.status(400).json({ error: 'Unsupported file type or mismatched file signature' });
    return;
  }

  const attId = crypto.randomUUID();
  const safeOriginal = path.basename(file.originalname || 'attachment').replace(/[^a-zA-Z0-9._-]/g, '_');
  const storageKey = `${req.user!.id}/${attId}-${safeOriginal}`;

  // Store locally (always available) AND mirror to Supabase Storage if configured
  const baseDir = path.resolve(process.cwd(), 'data', 'uploads');
  const fullPath = path.resolve(baseDir, storageKey);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  if (!fullPath.startsWith(baseDir + path.sep)) {
    res.status(400).json({ error: 'Invalid upload path' });
    return;
  }
  fs.writeFileSync(fullPath, file.buffer);

  if (isSupabaseConfigured()) {
    try {
      await uploadToSupabaseStorage('chatflow-media', storageKey, file.buffer, file.mimetype);
    } catch (err) {
      console.warn('Supabase storage upload warning:', err);
    }
  }

  // Create placeholder attachment row bound upon message creation (using a temporary message link or updating via message_attachments)
  // Note: message_id FK requires a valid message_id or we insert attachment when message is created, OR we store upload manifest in attachments table?
  // Because schema has message_id NOT NULL REFERENCES messages(id), let's store pending upload metadata in a temp staging table OR allow nullable message_id in SQLite!
  // Let's check: in SQLite we defined message_id TEXT NOT NULL REFERENCES messages(id). Let's create a pending_uploads table on the fly if needed or insert after!
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_uploads (
      id TEXT PRIMARY KEY,
      uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      storage_path TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      duration_ms INTEGER,
      waveform_json TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const durationMs = req.body?.durationMs ? Number(req.body.durationMs) : null;
  const waveformJson = req.body?.waveform ? String(req.body.waveform) : null;

  db.prepare(
    `INSERT INTO pending_uploads (id, uploader_id, storage_path, original_name, mime_type, size_bytes, duration_ms, waveform_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    attId,
    req.user!.id,
    storageKey,
    safeOriginal,
    file.mimetype,
    file.size,
    durationMs,
    waveformJson,
    new Date().toISOString(),
  );

  res.status(201).json({
    attachment: {
      id: attId,
      originalName: safeOriginal,
      mimeType: file.mimetype,
      sizeBytes: file.size,
      durationMs,
      url: `/api/v1/attachments/${attId}`,
    },
  });
});

// Helper route: attach pending uploads when sending message with attachmentIds
messagesRouter.post('/messages/with-attachments', sendLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const {
      conversationId,
      clientMessageId,
      type,
      content,
      metadata,
      replyToId,
      isViewOnce,
      scheduledAt,
      attachmentIds,
    } = req.body ?? {};

    const db = getDb();
    const ids: string[] = Array.isArray(attachmentIds) ? attachmentIds.map(String) : [];

    // First send the message cleanly
    const result = await sendMessageWithIdempotency({
      conversationId: String(conversationId ?? ''),
      senderId: req.user!.id,
      clientMessageId: String(clientMessageId ?? crypto.randomUUID()),
      type: String(type ?? 'document'),
      content: String(content ?? ''),
      metadata: typeof metadata === 'object' && metadata ? metadata : {},
      replyToId: replyToId ? String(replyToId) : null,
      isViewOnce: Boolean(isViewOnce),
      scheduledAt: scheduledAt ? String(scheduledAt) : null,
    });

    if (ids.length > 0 && !result.deduplicated) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS pending_uploads (
          id TEXT PRIMARY KEY,
          uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          storage_path TEXT NOT NULL,
          original_name TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          duration_ms INTEGER,
          waveform_json TEXT,
          created_at TEXT NOT NULL
        );
      `);
      for (const attId of ids) {
        const pending = db
          .prepare('SELECT * FROM pending_uploads WHERE id = ? AND uploader_id = ?')
          .get(attId, req.user!.id) as Record<string, unknown> | undefined;
        if (pending) {
          db.prepare(
            `INSERT INTO message_attachments (id, message_id, uploader_id, storage_bucket, storage_path, original_name, mime_type, size_bytes, duration_ms, waveform_json, is_view_once, created_at)
             VALUES (?, ?, ?, 'chatflow-media', ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            String(pending.id),
            result.message.id,
            req.user!.id,
            String(pending.storage_path),
            String(pending.original_name),
            String(pending.mime_type),
            Number(pending.size_bytes),
            pending.duration_ms != null ? Number(pending.duration_ms) : null,
            pending.waveform_json ? String(pending.waveform_json) : null,
            isViewOnce ? 1 : 0,
            new Date().toISOString(),
          );
          db.prepare('DELETE FROM pending_uploads WHERE id = ?').run(attId);
        }
      }
      const hydrated = hydrateMessage(result.message.id, req.user!.id)!;
      const memberIds = getConversationMemberIds(hydrated.conversationId);
      emitToUsers(memberIds, 'message.updated', hydrated);
      res.status(201).json({ message: hydrated, deduplicated: false });
      return;
    }

    res.status(result.deduplicated ? 200 : 201).json(result);
  } catch (err) {
    handleServiceError(res, err);
  }
});

messagesRouter.get('/attachments/:id', (req: AuthRequest, res: Response) => {
  const attId = String(req.params.id);
  const db = getDb();
  const att = db
    .prepare(
      `SELECT ma.*, m.conversation_id
       FROM message_attachments ma
       INNER JOIN messages m ON m.id = ma.message_id
       WHERE ma.id = ?`,
    )
    .get(attId) as { storage_path: string; mime_type: string; original_name: string; conversation_id: string; uploader_id: string } | undefined;

  let storagePath: string | null = null;
  let mimeType = 'application/octet-stream';
  let originalName = 'file';

  if (att) {
    try {
      assertConversationMember(att.conversation_id, req.user!.id);
    } catch {
      res.status(403).json({ error: 'Access denied to this attachment' });
      return;
    }
    storagePath = att.storage_path;
    mimeType = att.mime_type;
    originalName = att.original_name;
  } else {
    const pending = db
      .prepare('SELECT storage_path, mime_type, original_name FROM pending_uploads WHERE id = ? AND uploader_id = ?')
      .get(attId, req.user!.id) as { storage_path: string; mime_type: string; original_name: string } | undefined;
    if (pending) {
      storagePath = pending.storage_path;
      mimeType = pending.mime_type;
      originalName = pending.original_name;
    }
  }

  if (!storagePath) {
    res.status(404).json({ error: 'Attachment not found' });
    return;
  }

  const baseDir = path.resolve(process.cwd(), 'data', 'uploads');
  const fullPath = path.resolve(baseDir, storagePath);
  if (!fullPath.startsWith(baseDir + path.sep) || !fs.existsSync(fullPath)) {
    res.status(404).json({ error: 'Attachment file missing' });
    return;
  }

  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Disposition', `inline; filename="${originalName}"`);
  res.sendFile(fullPath);
});

// Global & Conversation Search
messagesRouter.get('/search', (req: AuthRequest, res: Response) => {
  const q = String(req.query.q ?? '').trim().toLowerCase();
  const conversationId = req.query.conversationId ? String(req.query.conversationId) : null;
  const typeFilter = req.query.type ? String(req.query.type) : null;
  const dateFrom = req.query.dateFrom ? String(req.query.dateFrom) : null;
  const dateTo = req.query.dateTo ? String(req.query.dateTo) : null;

  const db = getDb();
  const pattern = `%${q}%`;
  const rows = db
    .prepare(
      `SELECT m.id
       FROM messages m
       INNER JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
       WHERE cm.user_id = ?
         AND m.deleted_for_everyone = 0
         AND NOT EXISTS (SELECT 1 FROM message_deletions md WHERE md.message_id = m.id AND md.user_id = ?)
         AND (? IS NULL OR m.conversation_id = ?)
         AND (? IS NULL OR m.type = ? OR (? = 'links' AND (m.content LIKE '%http://%' OR m.content LIKE '%https://%')))
         AND (? IS NULL OR m.created_at >= ?)
         AND (? IS NULL OR m.created_at <= ?)
         AND (? = '' OR LOWER(m.content) LIKE ?)
       ORDER BY m.created_at DESC
       LIMIT 60`,
    )
    .all(
      req.user!.id,
      req.user!.id,
      conversationId,
      conversationId,
      typeFilter,
      typeFilter,
      typeFilter,
      dateFrom,
      dateFrom,
      dateTo,
      dateTo,
      q,
      pattern,
    ) as Array<{ id: string }>;

  const results = rows
    .map((r) => hydrateMessage(r.id, req.user!.id))
    .filter((m): m is NonNullable<typeof m> => m !== null);

  res.json({ results });
});

export default messagesRouter;
