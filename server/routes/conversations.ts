import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import { getDb } from '../db/database.ts';
import { generateOpaqueToken, hashSecret, verifySecret } from '../lib/crypto.ts';
import {
  getCachedConversationList,
  getConversationTypingRedis,
  invalidateConversationCaches,
  setCachedConversationList,
} from '../lib/redis.ts';
import { requireAuth, type AuthRequest } from '../middleware/auth.ts';
import { assertConversationMember, getConversationMemberIds, hydrateMessage } from '../services/messaging.ts';
import { canAddUserToGroup, getSanitizedUserProfile, isBlockedBetween } from '../services/privacy.ts';
import { emitToUsers } from '../ws/bus.ts';

const conversationsRouter = Router();
conversationsRouter.use(requireAuth);

function buildConversationSummary(conversationId: string, viewerUserId: string) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT c.*, cm.role, cm.is_pinned, cm.is_archived, cm.is_muted, cm.muted_until,
              cm.is_locked, cm.folder, cm.draft_text, cm.unread_count, cm.last_read_seq
       FROM conversations c
       INNER JOIN conversation_members cm ON cm.conversation_id = c.id
       WHERE c.id = ? AND cm.user_id = ?`,
    )
    .get(conversationId, viewerUserId) as Record<string, unknown> | undefined;

  if (!row) return null;

  const membersRows = db
    .prepare('SELECT user_id, role FROM conversation_members WHERE conversation_id = ?')
    .all(conversationId) as Array<{ user_id: string; role: string }>;

  let peer: ReturnType<typeof getSanitizedUserProfile> = null;
  if (row.type === 'direct') {
    const peerMember = membersRows.find((m) => m.user_id !== viewerUserId);
    if (peerMember) {
      peer = getSanitizedUserProfile(peerMember.user_id, viewerUserId);
    }
  }

  let groupMeta: Record<string, unknown> | null = null;
  if (row.type === 'group') {
    const g = db.prepare('SELECT * FROM groups WHERE conversation_id = ?').get(conversationId) as
      | Record<string, unknown>
      | undefined;
    if (g) {
      groupMeta = {
        ownerId: String(g.owner_id),
        announcementsOnly: Boolean(g.announcements_only),
        requireAdminApproval: Boolean(g.require_admin_approval),
        memberCount: membersRows.length,
      };
    }
  }

  let channelMeta: Record<string, unknown> | null = null;
  if (row.type === 'channel') {
    const ch = db.prepare('SELECT * FROM channels WHERE conversation_id = ?').get(conversationId) as
      | Record<string, unknown>
      | undefined;
    if (ch) {
      const followersCount = db
        .prepare('SELECT COUNT(*) AS c FROM channel_followers WHERE channel_id = ?')
        .get(String(ch.id)) as { c: number };
      channelMeta = {
        channelId: String(ch.id),
        handle: String(ch.handle),
        isVerified: Boolean(ch.is_verified),
        isPublic: Boolean(ch.is_public),
        followerCount: Number(followersCount.c),
      };
    }
  }

  const lastMessage = row.last_message_id
    ? hydrateMessage(String(row.last_message_id), viewerUserId)
    : null;

  const pinnedMessages = (
    db
      .prepare('SELECT message_id FROM pinned_messages WHERE conversation_id = ? ORDER BY pinned_at DESC')
      .all(conversationId) as Array<{ message_id: string }>
  )
    .map((p) => hydrateMessage(p.message_id, viewerUserId))
    .filter(Boolean);

  return {
    id: String(row.id),
    type: String(row.type),
    title: row.type === 'direct' ? peer?.displayName ?? 'Direct Chat' : String(row.title ?? 'Conversation'),
    description: row.description ? String(row.description) : '',
    avatarUrl: row.type === 'direct' ? peer?.avatarUrl ?? null : row.avatar_url ? String(row.avatar_url) : null,
    disappearingSeconds: Number(row.disappearing_seconds ?? 0),
    myRole: String(row.role),
    isPinned: Boolean(row.is_pinned),
    isArchived: Boolean(row.is_archived),
    isMuted: Boolean(row.is_muted),
    isLocked: Boolean(row.is_locked),
    folder: String(row.folder ?? 'all'),
    draftText: String(row.draft_text ?? ''),
    unreadCount: Number(row.unread_count ?? 0),
    lastReadSeq: Number(row.last_read_seq ?? 0),
    lastMessageAt: row.last_message_at ? String(row.last_message_at) : String(row.created_at),
    lastMessage,
    peer,
    groupMeta,
    channelMeta,
    pinnedMessages,
  };
}

conversationsRouter.get('/conversations', async (req: AuthRequest, res: Response) => {
  const cached = await getCachedConversationList(req.user!.id);
  if (cached) {
    res.json({ conversations: cached });
    return;
  }

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT cm.conversation_id
       FROM conversation_members cm
       INNER JOIN conversations c ON c.id = cm.conversation_id
       WHERE cm.user_id = ?
       ORDER BY cm.is_pinned DESC, COALESCE(c.last_message_at, c.created_at) DESC`,
    )
    .all(req.user!.id) as Array<{ conversation_id: string }>;

  const conversations = rows
    .map((r) => buildConversationSummary(r.conversation_id, req.user!.id))
    .filter((c): c is NonNullable<typeof c> => c !== null);

  await setCachedConversationList(req.user!.id, conversations);
  res.json({ conversations });
});

conversationsRouter.get('/conversations/:id/typing', async (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  assertConversationMember(convId, req.user!.id);
  const typing = await getConversationTypingRedis(convId);
  res.json({ typing: typing.filter((t) => t.userId !== req.user!.id) });
});

conversationsRouter.post('/conversations/direct', (req: AuthRequest, res: Response) => {
  const { targetUserId } = req.body ?? {};
  if (!targetUserId || typeof targetUserId !== 'string') {
    res.status(400).json({ error: 'targetUserId is required' });
    return;
  }

  const db = getDb();
  if (targetUserId === req.user!.id) {
    const selfConv = db
      .prepare(
        `SELECT c.id FROM conversations c
         INNER JOIN conversation_members cm ON cm.conversation_id = c.id
         WHERE c.type = 'self' AND cm.user_id = ? LIMIT 1`,
      )
      .get(req.user!.id) as { id: string } | undefined;
    if (selfConv) {
      res.json({ conversation: buildConversationSummary(selfConv.id, req.user!.id) });
      return;
    }

    const nowIso = new Date().toISOString();
    const selfConvId = crypto.randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(
        `INSERT INTO conversations (id, type, title, description, created_by, created_at, updated_at)
         VALUES (?, 'self', 'Saved Notes', 'Personal notes, links, and reminders', ?, ?, ?)`,
      ).run(selfConvId, req.user!.id, nowIso, nowIso);

      db.prepare(
        `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
         VALUES (?, ?, ?, 'owner', 'personal', ?)`,
      ).run(crypto.randomUUID(), selfConvId, req.user!.id, nowIso);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    void invalidateConversationCaches([req.user!.id]);
    res.status(201).json({ conversation: buildConversationSummary(selfConvId, req.user!.id) });
    return;
  }

  const targetExists = db
    .prepare('SELECT id FROM users WHERE id = ? AND deleted_at IS NULL')
    .get(targetUserId);
  if (!targetExists) {
    res.status(404).json({ error: 'Target user not found' });
    return;
  }

  const blockInfo = isBlockedBetween(req.user!.id, targetUserId);
  if (blockInfo.anyBlocked) {
    res.status(403).json({ error: 'Cannot start conversation with a blocked user' });
    return;
  }

  // Atomically check for existing direct chat and create only if absent
  const nowIso = new Date().toISOString();
  const settings = db
    .prepare('SELECT disappearing_default_seconds FROM user_settings WHERE user_id = ?')
    .get(req.user!.id) as { disappearing_default_seconds: number } | undefined;

  let convId: string;
  let created = false;

  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db
      .prepare(
        `SELECT c.id FROM conversations c
         INNER JOIN conversation_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
         INNER JOIN conversation_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
         WHERE c.type = 'direct'
         LIMIT 1`,
      )
      .get(req.user!.id, targetUserId) as { id: string } | undefined;

    if (existing) {
      convId = existing.id;
    } else {
      convId = crypto.randomUUID();
      created = true;
      db.prepare(
        `INSERT INTO conversations (id, type, created_by, disappearing_seconds, created_at, updated_at)
         VALUES (?, 'direct', ?, ?, ?, ?)`,
      ).run(convId, req.user!.id, settings?.disappearing_default_seconds ?? 0, nowIso, nowIso);

      const insertMember = db.prepare(
        `INSERT INTO conversation_members (id, conversation_id, user_id, role, joined_at)
         VALUES (?, ?, ?, 'member', ?)`,
      );
      insertMember.run(crypto.randomUUID(), convId, req.user!.id, nowIso);
      insertMember.run(crypto.randomUUID(), convId, targetUserId, nowIso);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const summary = buildConversationSummary(convId, req.user!.id);
  if (!created) {
    res.json({ conversation: summary });
    return;
  }

  void invalidateConversationCaches([req.user!.id, targetUserId]);
  emitToUsers([targetUserId], 'conversation.updated', { conversationId: convId });
  res.status(201).json({ conversation: summary });
});

conversationsRouter.get('/conversations/:id', (req: AuthRequest, res: Response) => {
  const summary = buildConversationSummary(String(req.params.id), req.user!.id);
  if (!summary) {
    res.status(404).json({ error: 'Conversation not found or access denied' });
    return;
  }
  res.json({ conversation: summary });
});

conversationsRouter.patch('/conversations/:id/preferences', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  assertConversationMember(convId, req.user!.id);
  const body = req.body ?? {};
  const db = getDb();

  const current = db
    .prepare('SELECT * FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .get(convId, req.user!.id) as Record<string, unknown>;

  const isPinned = typeof body.isPinned === 'boolean' ? (body.isPinned ? 1 : 0) : Number(current.is_pinned);
  const isArchived = typeof body.isArchived === 'boolean' ? (body.isArchived ? 1 : 0) : Number(current.is_archived);
  const isMuted = typeof body.isMuted === 'boolean' ? (body.isMuted ? 1 : 0) : Number(current.is_muted);
  const folder = typeof body.folder === 'string' ? body.folder.slice(0, 32) : String(current.folder);
  const draftText = typeof body.draftText === 'string' ? body.draftText.slice(0, 4000) : String(current.draft_text);

  let isLocked = Number(current.is_locked);
  let lockPinHash = current.lock_pin_hash ? String(current.lock_pin_hash) : null;

  if (body.lockPin !== undefined) {
    if (body.lockPin === null || body.lockPin === '') {
      isLocked = 0;
      lockPinHash = null;
    } else if (/^[0-9]{4,6}$/.test(String(body.lockPin))) {
      isLocked = 1;
      lockPinHash = hashSecret(String(body.lockPin));
    } else {
      res.status(400).json({ error: 'Conversation lock PIN must be 4-6 digits' });
      return;
    }
  }

  db.prepare(
    `UPDATE conversation_members
     SET is_pinned = ?, is_archived = ?, is_muted = ?, is_locked = ?, lock_pin_hash = ?, folder = ?, draft_text = ?
     WHERE conversation_id = ? AND user_id = ?`,
  ).run(isPinned, isArchived, isMuted, isLocked, lockPinHash, folder, draftText, convId, req.user!.id);

  void invalidateConversationCaches([req.user!.id]);
  res.json({ conversation: buildConversationSummary(convId, req.user!.id) });
});

conversationsRouter.post('/conversations/:id/unlock', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  assertConversationMember(convId, req.user!.id);
  const { pin } = req.body ?? {};
  const row = getDb()
    .prepare('SELECT lock_pin_hash FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .get(convId, req.user!.id) as { lock_pin_hash: string | null } | undefined;

  if (!row?.lock_pin_hash || !verifySecret(String(pin ?? ''), row.lock_pin_hash)) {
    res.status(401).json({ error: 'Incorrect lock PIN' });
    return;
  }
  res.json({ unlocked: true });
});

conversationsRouter.patch('/conversations/:id/disappearing', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.convType === 'group' && membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Only group admins can update disappearing messages' });
    return;
  }
  const seconds = Math.max(0, Math.min(60 * 60 * 24 * 90, Number(req.body?.seconds ?? 0)));
  getDb()
    .prepare('UPDATE conversations SET disappearing_seconds = ?, updated_at = ? WHERE id = ?')
    .run(seconds, new Date().toISOString(), convId);

  const members = getConversationMemberIds(convId);
  void invalidateConversationCaches(members);
  emitToUsers(members, 'conversation.updated', {
    conversationId: convId,
    disappearingSeconds: seconds,
  });
  res.json({ disappearingSeconds: seconds });
});

conversationsRouter.get('/conversations/:id/media', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  assertConversationMember(convId, req.user!.id);
  const rows = getDb()
    .prepare(
      `SELECT ma.id, ma.message_id, ma.original_name, ma.mime_type, ma.size_bytes, ma.duration_ms, ma.created_at, m.sender_id
       FROM message_attachments ma
       INNER JOIN messages m ON m.id = ma.message_id
       WHERE m.conversation_id = ? AND m.deleted_for_everyone = 0
         AND NOT EXISTS (SELECT 1 FROM message_deletions md WHERE md.message_id = m.id AND md.user_id = ?)
       ORDER BY ma.created_at DESC
       LIMIT 150`,
    )
    .all(convId, req.user!.id) as Array<Record<string, unknown>>;

  res.json({
    media: rows.map((r) => ({
      id: String(r.id),
      messageId: String(r.message_id),
      originalName: String(r.original_name),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
      createdAt: String(r.created_at),
      url: `/api/v1/attachments/${String(r.id)}`,
    })),
  });
});

conversationsRouter.get('/conversations/:id/export', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  assertConversationMember(convId, req.user!.id);
  const format = String(req.query.format ?? 'json');

  const rows = getDb()
    .prepare(
      `SELECT m.created_at, m.type, m.content, p.display_name AS sender_name, u.username AS sender_username
       FROM messages m
       LEFT JOIN user_profiles p ON p.user_id = m.sender_id
       LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = ? AND m.deleted_for_everyone = 0
         AND NOT EXISTS (SELECT 1 FROM message_deletions md WHERE md.message_id = m.id AND md.user_id = ?)
       ORDER BY m.seq ASC`,
    )
    .all(convId, req.user!.id) as Array<Record<string, unknown>>;

  if (format === 'txt') {
    const lines = rows.map(
      (r) => `[${String(r.created_at)}] ${String(r.sender_name ?? r.sender_username ?? 'System')}: ${String(r.content)}`,
    );
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="chatflow-export-${convId.slice(0, 8)}.txt"`);
    res.send(lines.join('\n'));
    return;
  }

  res.setHeader('Content-Disposition', `attachment; filename="chatflow-export-${convId.slice(0, 8)}.json"`);
  res.json({ conversationId: convId, exportedAt: new Date().toISOString(), messages: rows });
});

// ========================
// GROUPS
// ========================
conversationsRouter.post('/groups', (req: AuthRequest, res: Response) => {
  const { name, description, memberIds, announcementsOnly, requireAdminApproval } = req.body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Group name is required' });
    return;
  }

  const db = getDb();
  const convId = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const requestedIds: string[] = Array.isArray(memberIds)
    ? Array.from(new Set(memberIds.map(String))).filter((id) => id !== req.user!.id)
    : [];

  const allowedIds = requestedIds.filter((uid) => canAddUserToGroup(uid, req.user!.id));

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO conversations (id, type, title, description, created_by, created_at, updated_at)
       VALUES (?, 'group', ?, ?, ?, ?, ?)`,
    ).run(convId, name.trim().slice(0, 80), String(description ?? '').trim().slice(0, 400), req.user!.id, nowIso, nowIso);

    db.prepare(
      `INSERT INTO groups (conversation_id, owner_id, announcements_only, require_admin_approval, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(convId, req.user!.id, announcementsOnly ? 1 : 0, requireAdminApproval ? 1 : 0, nowIso);

    const insertMember = db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, ?, 'groups', ?)`,
    );
    insertMember.run(crypto.randomUUID(), convId, req.user!.id, 'owner', nowIso);
    for (const uid of allowedIds) {
      insertMember.run(crypto.randomUUID(), convId, uid, 'member', nowIso);
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const allGroupMembers = [req.user!.id, ...allowedIds];
  void invalidateConversationCaches(allGroupMembers);
  emitToUsers(allGroupMembers, 'group.updated', { conversationId: convId });
  res.status(201).json({
    conversation: buildConversationSummary(convId, req.user!.id),
    skippedPrivacyCount: requestedIds.length - allowedIds.length,
  });
});

conversationsRouter.get('/groups/:id/details', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  assertConversationMember(convId, req.user!.id);
  const db = getDb();

  const group = db.prepare('SELECT * FROM groups WHERE conversation_id = ?').get(convId) as
    | Record<string, unknown>
    | undefined;
  if (!group) {
    res.status(404).json({ error: 'Group not found' });
    return;
  }

  const members = (
    db
      .prepare('SELECT user_id, role, joined_at FROM conversation_members WHERE conversation_id = ? ORDER BY joined_at ASC')
      .all(convId) as Array<{ user_id: string; role: string; joined_at: string }>
  ).map((m) => ({
    user: getSanitizedUserProfile(m.user_id, req.user!.id),
    role: m.role,
    joinedAt: m.joined_at,
  }));

  const invites = db
    .prepare('SELECT id, invite_code, is_revoked, created_at FROM group_invites WHERE conversation_id = ? AND is_revoked = 0')
    .all(convId) as Array<Record<string, unknown>>;

  const joinRequests = (
    db
      .prepare(`SELECT id, user_id, status, created_at FROM group_join_requests WHERE conversation_id = ? AND status = 'pending'`)
      .all(convId) as Array<{ id: string; user_id: string; status: string; created_at: string }>
  ).map((jr) => ({
    id: jr.id,
    user: getSanitizedUserProfile(jr.user_id, req.user!.id),
    status: jr.status,
    createdAt: jr.created_at,
  }));

  res.json({
    group: {
      conversationId: convId,
      ownerId: String(group.owner_id),
      announcementsOnly: Boolean(group.announcements_only),
      requireAdminApproval: Boolean(group.require_admin_approval),
    },
    members,
    invites: invites.map((i) => ({
      id: String(i.id),
      inviteCode: String(i.invite_code),
      createdAt: String(i.created_at),
    })),
    joinRequests,
  });
});

conversationsRouter.patch('/groups/:id', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Admin privileges required to update group' });
    return;
  }
  const { name, description, announcementsOnly, requireAdminApproval } = req.body ?? {};
  const db = getDb();
  const nowIso = new Date().toISOString();

  if (typeof name === 'string' && name.trim()) {
    db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(name.trim().slice(0, 80), nowIso, convId);
  }
  if (typeof description === 'string') {
    db.prepare('UPDATE conversations SET description = ?, updated_at = ? WHERE id = ?').run(description.trim().slice(0, 400), nowIso, convId);
  }
  if (typeof announcementsOnly === 'boolean') {
    db.prepare('UPDATE groups SET announcements_only = ? WHERE conversation_id = ?').run(announcementsOnly ? 1 : 0, convId);
  }
  if (typeof requireAdminApproval === 'boolean') {
    db.prepare('UPDATE groups SET require_admin_approval = ? WHERE conversation_id = ?').run(requireAdminApproval ? 1 : 0, convId);
  }

  emitToUsers(getConversationMemberIds(convId), 'group.updated', { conversationId: convId });
  res.json({ conversation: buildConversationSummary(convId, req.user!.id) });
});

conversationsRouter.post('/groups/:id/members', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Only admins can add group participants' });
    return;
  }
  const { userId } = req.body ?? {};
  if (!userId || !canAddUserToGroup(String(userId), req.user!.id)) {
    res.status(403).json({ error: 'User privacy settings prevent adding them to groups' });
    return;
  }

  getDb()
    .prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'member', 'groups', ?)
       ON CONFLICT (conversation_id, user_id) DO NOTHING`,
    )
    .run(crypto.randomUUID(), convId, String(userId), new Date().toISOString());

  const members = getConversationMemberIds(convId);
  void invalidateConversationCaches(members);
  emitToUsers(members, 'group.updated', { conversationId: convId });
  res.status(201).json({ ok: true });
});

conversationsRouter.patch('/groups/:id/members/:userId/role', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const targetUserId = String(req.params.userId);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Only admins can change member roles' });
    return;
  }

  const { role } = req.body ?? {};
  if (role !== 'admin' && role !== 'member') {
    res.status(400).json({ error: 'Role must be admin or member' });
    return;
  }

  const db = getDb();
  const group = db.prepare('SELECT owner_id FROM groups WHERE conversation_id = ?').get(convId) as { owner_id: string };
  if (targetUserId === group.owner_id) {
    res.status(400).json({ error: 'Cannot demote the group owner; transfer ownership first' });
    return;
  }

  db.prepare('UPDATE conversation_members SET role = ? WHERE conversation_id = ? AND user_id = ?').run(
    role,
    convId,
    targetUserId,
  );
  emitToUsers(getConversationMemberIds(convId), 'group.updated', { conversationId: convId });
  res.json({ ok: true });
});

conversationsRouter.delete('/groups/:id/members/:userId', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const targetUserId = String(req.params.userId);
  const membership = assertConversationMember(convId, req.user!.id);
  const isSelfLeave = targetUserId === req.user!.id;

  if (!isSelfLeave && membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Only admins can remove participants' });
    return;
  }

  const db = getDb();
  const group = db.prepare('SELECT owner_id FROM groups WHERE conversation_id = ?').get(convId) as { owner_id: string };
  if (targetUserId === group.owner_id) {
    res.status(400).json({ error: 'Owner must transfer ownership before leaving the group' });
    return;
  }

  const currentMembers = getConversationMemberIds(convId);
  db.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').run(convId, targetUserId);
  void invalidateConversationCaches(currentMembers);
  emitToUsers(currentMembers, 'group.updated', { conversationId: convId });
  res.json({ ok: true });
});

conversationsRouter.post('/groups/:id/transfer-ownership', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner') {
    res.status(403).json({ error: 'Only the group owner can transfer ownership' });
    return;
  }
  const { newOwnerId } = req.body ?? {};
  const db = getDb();
  const targetMember = db
    .prepare('SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?')
    .get(convId, String(newOwnerId ?? ''));
  if (!targetMember) {
    res.status(400).json({ error: 'New owner must already be a member of the group' });
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE groups SET owner_id = ? WHERE conversation_id = ?').run(String(newOwnerId), convId);
    db.prepare(`UPDATE conversation_members SET role = 'admin' WHERE conversation_id = ? AND user_id = ?`).run(
      convId,
      req.user!.id,
    );
    db.prepare(`UPDATE conversation_members SET role = 'owner' WHERE conversation_id = ? AND user_id = ?`).run(
      convId,
      String(newOwnerId),
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  emitToUsers(getConversationMemberIds(convId), 'group.updated', { conversationId: convId });
  res.json({ ok: true });
});

conversationsRouter.post('/groups/:id/invites', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Only admins can create invite links' });
    return;
  }
  const code = generateOpaqueToken(12);
  const id = crypto.randomUUID();
  getDb()
    .prepare(
      'INSERT INTO group_invites (id, conversation_id, invite_code, created_by, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(id, convId, code, req.user!.id, new Date().toISOString());

  res.status(201).json({ id, inviteCode: code });
});

conversationsRouter.post('/groups/:id/invites/:inviteId/revoke', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Only admins can revoke invite links' });
    return;
  }
  getDb()
    .prepare('UPDATE group_invites SET is_revoked = 1 WHERE id = ? AND conversation_id = ?')
    .run(String(req.params.inviteId), convId);
  res.json({ revoked: true });
});

conversationsRouter.post('/groups/join/:inviteCode', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const invite = db
    .prepare(
      `SELECT gi.conversation_id, g.require_admin_approval
       FROM group_invites gi
       INNER JOIN groups g ON g.conversation_id = gi.conversation_id
       WHERE gi.invite_code = ? AND gi.is_revoked = 0`,
    )
    .get(String(req.params.inviteCode)) as { conversation_id: string; require_admin_approval: number } | undefined;

  if (!invite) {
    res.status(404).json({ error: 'Invite link is invalid or has been revoked' });
    return;
  }

  const nowIso = new Date().toISOString();
  if (invite.require_admin_approval) {
    db.prepare(
      `INSERT INTO group_join_requests (id, conversation_id, user_id, status, created_at)
       VALUES (?, ?, ?, 'pending', ?)
       ON CONFLICT (conversation_id, user_id) DO UPDATE SET status = 'pending'`,
    ).run(crypto.randomUUID(), invite.conversation_id, req.user!.id, nowIso);
    res.json({ status: 'pending_approval', conversationId: invite.conversation_id });
    return;
  }

  db.prepare(
    `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
     VALUES (?, ?, ?, 'member', 'groups', ?)
     ON CONFLICT (conversation_id, user_id) DO NOTHING`,
  ).run(crypto.randomUUID(), invite.conversation_id, req.user!.id, nowIso);

  const members = getConversationMemberIds(invite.conversation_id);
  void invalidateConversationCaches(members);
  emitToUsers(members, 'group.updated', {
    conversationId: invite.conversation_id,
  });
  res.json({
    status: 'joined',
    conversation: buildConversationSummary(invite.conversation_id, req.user!.id),
  });
});

conversationsRouter.post('/groups/:id/join-requests/:reqId', (req: AuthRequest, res: Response) => {
  const convId = String(req.params.id);
  const membership = assertConversationMember(convId, req.user!.id);
  if (membership.role !== 'owner' && membership.role !== 'admin') {
    res.status(403).json({ error: 'Admin permission required' });
    return;
  }
  const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
  const db = getDb();
  const jr = db
    .prepare('SELECT user_id FROM group_join_requests WHERE id = ? AND conversation_id = ?')
    .get(String(req.params.reqId), convId) as { user_id: string } | undefined;
  if (!jr) {
    res.status(404).json({ error: 'Join request not found' });
    return;
  }
  db.prepare('UPDATE group_join_requests SET status = ?, reviewed_by = ? WHERE id = ?').run(
    decision,
    req.user!.id,
    String(req.params.reqId),
  );
  if (decision === 'approved') {
    db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'member', 'groups', ?)
       ON CONFLICT (conversation_id, user_id) DO NOTHING`,
    ).run(crypto.randomUUID(), convId, jr.user_id, new Date().toISOString());
    emitToUsers(getConversationMemberIds(convId), 'group.updated', { conversationId: convId });
  }
  res.json({ status: decision });
});

// ========================
// COMMUNITIES & CHANNELS
// ========================
conversationsRouter.get('/communities', (req: AuthRequest, res: Response) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT c.*,
              (SELECT COUNT(*) FROM community_members cm WHERE cm.community_id = c.id) AS member_count,
              EXISTS (SELECT 1 FROM community_members cm2 WHERE cm2.community_id = c.id AND cm2.user_id = ?) AS is_member
       FROM communities c
       WHERE c.is_public = 1 OR EXISTS (SELECT 1 FROM community_members cm3 WHERE cm3.community_id = c.id AND cm3.user_id = ?)
       ORDER BY c.created_at DESC`,
    )
    .all(req.user!.id, req.user!.id) as Array<Record<string, unknown>>;

  const communities = rows.map((r) => {
    const groups = db
      .prepare(
        `SELECT cv.id, cv.title, cv.description FROM community_groups cg
         INNER JOIN conversations cv ON cv.id = cg.conversation_id
         WHERE cg.community_id = ?`,
      )
      .all(String(r.id)) as Array<{ id: string; title: string; description: string }>;

    return {
      id: String(r.id),
      name: String(r.name),
      description: String(r.description),
      isPublic: Boolean(r.is_public),
      ownerId: String(r.owner_id),
      announcementConversationId: r.announcement_conversation_id ? String(r.announcement_conversation_id) : null,
      memberCount: Number(r.member_count),
      isMember: Boolean(r.is_member),
      groups,
    };
  });

  res.json({ communities });
});

conversationsRouter.post('/communities', (req: AuthRequest, res: Response) => {
  const { name, description, isPublic } = req.body ?? {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Community name is required' });
    return;
  }
  const db = getDb();
  const nowIso = new Date().toISOString();
  const commId = crypto.randomUUID();
  const announceConvId = crypto.randomUUID();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO conversations (id, type, title, description, created_by, created_at, updated_at)
       VALUES (?, 'community_announcement', ?, 'Community announcements', ?, ?, ?)`,
    ).run(announceConvId, `${name.trim()} Announcements`, req.user!.id, nowIso, nowIso);

    db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'owner', 'all', ?)`,
    ).run(crypto.randomUUID(), announceConvId, req.user!.id, nowIso);

    db.prepare(
      `INSERT INTO communities (id, name, description, is_public, owner_id, announcement_conversation_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      commId,
      name.trim().slice(0, 80),
      String(description ?? '').trim().slice(0, 400),
      isPublic === false ? 0 : 1,
      req.user!.id,
      announceConvId,
      nowIso,
    );

    db.prepare(
      `INSERT INTO community_members (id, community_id, user_id, role, joined_at)
       VALUES (?, ?, ?, 'owner', ?)`,
    ).run(crypto.randomUUID(), commId, req.user!.id, nowIso);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  res.status(201).json({ id: commId, announcementConversationId: announceConvId });
});

conversationsRouter.post('/communities/:id/join', (req: AuthRequest, res: Response) => {
  const commId = String(req.params.id);
  const db = getDb();
  const comm = db.prepare('SELECT * FROM communities WHERE id = ?').get(commId) as
    | { id: string; is_public: number; announcement_conversation_id: string | null }
    | undefined;
  if (!comm || !comm.is_public) {
    res.status(404).json({ error: 'Public community not found' });
    return;
  }
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO community_members (id, community_id, user_id, role, joined_at)
     VALUES (?, ?, ?, 'member', ?) ON CONFLICT (community_id, user_id) DO NOTHING`,
  ).run(crypto.randomUUID(), commId, req.user!.id, nowIso);

  if (comm.announcement_conversation_id) {
    db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'subscriber', 'all', ?) ON CONFLICT (conversation_id, user_id) DO NOTHING`,
    ).run(crypto.randomUUID(), comm.announcement_conversation_id, req.user!.id, nowIso);
  }
  res.json({ joined: true });
});

conversationsRouter.post('/communities/:id/leave', (req: AuthRequest, res: Response) => {
  const commId = String(req.params.id);
  const db = getDb();
  const comm = db.prepare('SELECT owner_id, announcement_conversation_id FROM communities WHERE id = ?').get(commId) as
    | { owner_id: string; announcement_conversation_id: string | null }
    | undefined;
  if (!comm) {
    res.status(404).json({ error: 'Community not found' });
    return;
  }
  if (comm.owner_id === req.user!.id) {
    res.status(400).json({ error: 'Community owner cannot leave' });
    return;
  }
  db.prepare('DELETE FROM community_members WHERE community_id = ? AND user_id = ?').run(commId, req.user!.id);
  if (comm.announcement_conversation_id) {
    db.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').run(
      comm.announcement_conversation_id,
      req.user!.id,
    );
  }
  res.json({ left: true });
});

conversationsRouter.get('/channels', (req: AuthRequest, res: Response) => {
  const q = String(req.query.q ?? '').trim().toLowerCase().replace(/^@+/, '');
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT ch.*,
              (SELECT COUNT(*) FROM channel_followers cf WHERE cf.channel_id = ch.id) AS follower_count,
              EXISTS (SELECT 1 FROM channel_followers cf2 WHERE cf2.channel_id = ch.id AND cf2.user_id = ?) AS is_following
       FROM channels ch
       WHERE (ch.is_public = 1 OR ch.owner_id = ?)
         AND (? = '' OR LOWER(ch.name) LIKE ? OR LOWER(ch.handle) LIKE ?)
       ORDER BY follower_count DESC, ch.created_at DESC`,
    )
    .all(req.user!.id, req.user!.id, q, `%${q}%`, `%${q}%`) as Array<Record<string, unknown>>;

  res.json({
    channels: rows.map((r) => ({
      id: String(r.id),
      conversationId: String(r.conversation_id),
      handle: String(r.handle),
      name: String(r.name),
      description: String(r.description),
      ownerId: String(r.owner_id),
      isVerified: Boolean(r.is_verified),
      isPublic: Boolean(r.is_public),
      followerCount: Number(r.follower_count),
      isFollowing: Boolean(r.is_following),
    })),
  });
});

conversationsRouter.post('/channels', (req: AuthRequest, res: Response) => {
  const { name, handle, description, isPublic } = req.body ?? {};
  if (!name || !handle || !/^[a-zA-Z0-9_]{3,24}$/.test(String(handle).trim())) {
    res.status(400).json({ error: 'Channel name and valid handle (3-24 chars) required' });
    return;
  }
  const db = getDb();
  const cleanHandle = String(handle).trim().toLowerCase();
  if (db.prepare('SELECT 1 FROM channels WHERE handle = ?').get(cleanHandle)) {
    res.status(409).json({ error: 'Channel handle already taken' });
    return;
  }

  const nowIso = new Date().toISOString();
  const convId = crypto.randomUUID();
  const channelId = crypto.randomUUID();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO conversations (id, type, title, description, created_by, created_at, updated_at)
       VALUES (?, 'channel', ?, ?, ?, ?, ?)`,
    ).run(convId, String(name).trim(), String(description ?? '').trim(), req.user!.id, nowIso, nowIso);

    db.prepare(
      `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
       VALUES (?, ?, ?, 'owner', 'channels', ?)`,
    ).run(crypto.randomUUID(), convId, req.user!.id, nowIso);

    db.prepare(
      `INSERT INTO channels (id, conversation_id, handle, name, description, owner_id, is_public, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(channelId, convId, cleanHandle, String(name).trim(), String(description ?? '').trim(), req.user!.id, isPublic === false ? 0 : 1, nowIso);

    db.prepare(
      `INSERT INTO channel_followers (id, channel_id, user_id, followed_at) VALUES (?, ?, ?, ?)`,
    ).run(crypto.randomUUID(), channelId, req.user!.id, nowIso);

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  void invalidateConversationCaches([req.user!.id]);
  res.status(201).json({ channelId, conversationId: convId });
});

conversationsRouter.post('/channels/:id/follow', (req: AuthRequest, res: Response) => {
  const channelId = String(req.params.id);
  const db = getDb();
  const ch = db.prepare('SELECT conversation_id FROM channels WHERE id = ?').get(channelId) as
    | { conversation_id: string }
    | undefined;
  if (!ch) {
    res.status(404).json({ error: 'Channel not found' });
    return;
  }
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO channel_followers (id, channel_id, user_id, followed_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (channel_id, user_id) DO NOTHING`,
  ).run(crypto.randomUUID(), channelId, req.user!.id, nowIso);

  db.prepare(
    `INSERT INTO conversation_members (id, conversation_id, user_id, role, folder, joined_at)
     VALUES (?, ?, ?, 'subscriber', 'channels', ?) ON CONFLICT (conversation_id, user_id) DO NOTHING`,
  ).run(crypto.randomUUID(), ch.conversation_id, req.user!.id, nowIso);

  void invalidateConversationCaches([req.user!.id]);
  res.json({ following: true, conversationId: ch.conversation_id });
});

conversationsRouter.delete('/channels/:id/follow', (req: AuthRequest, res: Response) => {
  const channelId = String(req.params.id);
  const db = getDb();
  const ch = db.prepare('SELECT conversation_id, owner_id FROM channels WHERE id = ?').get(channelId) as
    | { conversation_id: string; owner_id: string }
    | undefined;
  if (!ch) {
    res.status(404).json({ error: 'Channel not found' });
    return;
  }
  if (ch.owner_id === req.user!.id) {
    res.status(400).json({ error: 'Channel owner cannot unfollow own channel' });
    return;
  }
  db.prepare('DELETE FROM channel_followers WHERE channel_id = ? AND user_id = ?').run(channelId, req.user!.id);
  db.prepare('DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?').run(
    ch.conversation_id,
    req.user!.id,
  );
  void invalidateConversationCaches([req.user!.id]);
  res.json({ following: false });
});

export default conversationsRouter;
