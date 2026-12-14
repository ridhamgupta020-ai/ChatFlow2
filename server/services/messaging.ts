import crypto from 'node:crypto';
import { getDb, nextMessageSeq } from '../db/database.ts';
import {
  getMessageIdempotencyRedis,
  invalidateConversationCaches,
  setMessageIdempotencyRedis,
  setTypingIndicatorRedis,
} from '../lib/redis.ts';
import { isBlockedBetween } from './privacy.ts';
import { emitToUsers } from '../ws/bus.ts';

export interface SendMessageInput {
  conversationId: string;
  senderId: string;
  clientMessageId: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
  replyToId?: string | null;
  forwardedFromId?: string | null;
  isViewOnce?: boolean;
  scheduledAt?: string | null;
  attachmentIds?: string[];
}

export interface MessageDTO {
  id: string;
  seq: number;
  conversationId: string;
  senderId: string | null;
  senderUsername?: string | null;
  senderDisplayName?: string | null;
  senderAvatarUrl?: string | null;
  clientMessageId: string;
  type: string;
  content: string;
  metadata: Record<string, unknown>;
  replyToId: string | null;
  replyPreview?: { id: string; content: string; senderDisplayName: string | null; type: string } | null;
  forwardedFromId: string | null;
  status: string;
  isEdited: boolean;
  deletedForEveryone: boolean;
  isViewOnce: boolean;
  viewedBy: string[];
  scheduledAt: string | null;
  dispatchedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  attachments: Array<{
    id: string;
    originalName: string;
    mimeType: string;
    sizeBytes: number;
    durationMs: number | null;
    waveform: number[] | null;
    isViewOnce: boolean;
    url: string;
  }>;
  reactions: Array<{ emoji: string; userIds: string[]; count: number }>;
  receipts: Array<{ userId: string; status: string; deliveredAt: string | null; readAt: string | null }>;
  isStarred: boolean;
  isPinned: boolean;
}

export class ServiceError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function getConversationMemberIds(conversationId: string): string[] {
  const db = getDb();
  const rows = db
    .prepare('SELECT user_id FROM conversation_members WHERE conversation_id = ?')
    .all(conversationId) as Array<{ user_id: string }>;
  return rows.map((r) => r.user_id);
}

export function assertConversationMember(conversationId: string, userId: string): {
  role: string;
  convType: string;
  disappearingSeconds: number;
} {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT cm.role, c.type AS conv_type, c.disappearing_seconds
       FROM conversation_members cm
       INNER JOIN conversations c ON c.id = cm.conversation_id
       WHERE cm.conversation_id = ? AND cm.user_id = ?`,
    )
    .get(conversationId, userId) as
    | { role: string; conv_type: string; disappearing_seconds: number }
    | undefined;

  if (!row) {
    throw new ServiceError('You are not a member of this conversation', 403);
  }
  return {
    role: row.role,
    convType: row.conv_type,
    disappearingSeconds: row.disappearing_seconds,
  };
}

export function hydrateMessage(messageId: string, viewerUserId: string): MessageDTO | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT m.*, u.username AS sender_username, p.display_name AS sender_display_name, p.avatar_url AS sender_avatar_url
       FROM messages m
       LEFT JOIN users u ON u.id = m.sender_id
       LEFT JOIN user_profiles p ON p.user_id = m.sender_id
       WHERE m.id = ?`,
    )
    .get(messageId) as Record<string, unknown> | undefined;

  if (!row) return null;

  const isDeletedForViewer = db
    .prepare('SELECT 1 FROM message_deletions WHERE message_id = ? AND user_id = ?')
    .get(messageId, viewerUserId);
  if (isDeletedForViewer) {
    return null;
  }

  const attachments = (
    db
      .prepare('SELECT * FROM message_attachments WHERE message_id = ? ORDER BY created_at ASC')
      .all(messageId) as Array<Record<string, unknown>>
  ).map((a) => ({
    id: String(a.id),
    originalName: String(a.original_name),
    mimeType: String(a.mime_type),
    sizeBytes: Number(a.size_bytes),
    durationMs: a.duration_ms != null ? Number(a.duration_ms) : null,
    waveform: a.waveform_json ? (JSON.parse(String(a.waveform_json)) as number[]) : null,
    isViewOnce: Boolean(a.is_view_once),
    url: `/api/v1/attachments/${String(a.id)}`,
  }));

  const reactionRows = db
    .prepare('SELECT emoji, user_id FROM message_reactions WHERE message_id = ?')
    .all(messageId) as Array<{ emoji: string; user_id: string }>;
  const reactionMap = new Map<string, string[]>();
  for (const r of reactionRows) {
    const arr = reactionMap.get(r.emoji) ?? [];
    arr.push(r.user_id);
    reactionMap.set(r.emoji, arr);
  }
  const reactions = Array.from(reactionMap.entries()).map(([emoji, userIds]) => ({
    emoji,
    userIds,
    count: userIds.length,
  }));

  const receipts = (
    db
      .prepare('SELECT user_id, status, delivered_at, read_at FROM message_receipts WHERE message_id = ?')
      .all(messageId) as Array<{
      user_id: string;
      status: string;
      delivered_at: string | null;
      read_at: string | null;
    }>
  ).map((r) => ({
    userId: r.user_id,
    status: r.status,
    deliveredAt: r.delivered_at,
    readAt: r.read_at,
  }));

  const isStarred = Boolean(
    db.prepare('SELECT 1 FROM starred_messages WHERE user_id = ? AND message_id = ?').get(viewerUserId, messageId),
  );
  const isPinned = Boolean(
    db
      .prepare('SELECT 1 FROM pinned_messages WHERE conversation_id = ? AND message_id = ?')
      .get(String(row.conversation_id), messageId),
  );

  let replyPreview: MessageDTO['replyPreview'] = null;
  if (row.reply_to_id) {
    const replyRow = db
      .prepare(
        `SELECT m.id, m.content, m.type, m.deleted_for_everyone, p.display_name
         FROM messages m
         LEFT JOIN user_profiles p ON p.user_id = m.sender_id
         WHERE m.id = ?`,
      )
      .get(String(row.reply_to_id)) as
      | { id: string; content: string; type: string; deleted_for_everyone: number; display_name: string | null }
      | undefined;
    if (replyRow) {
      replyPreview = {
        id: replyRow.id,
        content: replyRow.deleted_for_everyone ? 'This message was deleted' : replyRow.content,
        senderDisplayName: replyRow.display_name,
        type: replyRow.type,
      };
    }
  }

  const deletedForEveryone = Boolean(row.deleted_for_everyone);
  const viewedBy = row.viewed_by_json ? (JSON.parse(String(row.viewed_by_json)) as string[]) : [];
  const isViewOnce = Boolean(row.is_view_once);
  const alreadyViewedByMe = isViewOnce && viewedBy.includes(viewerUserId) && row.sender_id !== viewerUserId;

  return {
    id: String(row.id),
    seq: Number(row.seq),
    conversationId: String(row.conversation_id),
    senderId: row.sender_id ? String(row.sender_id) : null,
    senderUsername: row.sender_username ? String(row.sender_username) : null,
    senderDisplayName: row.sender_display_name ? String(row.sender_display_name) : null,
    senderAvatarUrl: row.sender_avatar_url ? String(row.sender_avatar_url) : null,
    clientMessageId: String(row.client_message_id),
    type: String(row.type),
    content: deletedForEveryone
      ? 'This message was deleted'
      : alreadyViewedByMe
        ? 'Opened view-once message'
        : String(row.content),
    metadata: row.metadata_json ? (JSON.parse(String(row.metadata_json)) as Record<string, unknown>) : {},
    replyToId: row.reply_to_id ? String(row.reply_to_id) : null,
    replyPreview,
    forwardedFromId: row.forwarded_from_id ? String(row.forwarded_from_id) : null,
    status: String(row.status),
    isEdited: Boolean(row.is_edited),
    deletedForEveryone,
    isViewOnce,
    viewedBy,
    scheduledAt: row.scheduled_at ? String(row.scheduled_at) : null,
    dispatchedAt: row.dispatched_at ? String(row.dispatched_at) : null,
    expiresAt: row.expires_at ? String(row.expires_at) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    attachments: deletedForEveryone || alreadyViewedByMe ? [] : attachments,
    reactions,
    receipts,
    isStarred,
    isPinned,
  };
}

export function sendMessage(input: SendMessageInput): { message: MessageDTO; deduplicated: boolean } {
  const db = getDb();
  const membership = assertConversationMember(input.conversationId, input.senderId);

  if (!input.clientMessageId || input.clientMessageId.length > 128) {
    throw new ServiceError('Valid clientMessageId is required', 400);
  }

  // Idempotency check: prevent duplicate messages on network retry
  const existing = db
    .prepare(
      'SELECT id FROM messages WHERE conversation_id = ? AND sender_id = ? AND client_message_id = ?',
    )
    .get(input.conversationId, input.senderId, input.clientMessageId) as { id: string } | undefined;

  if (existing) {
    const dto = hydrateMessage(existing.id, input.senderId);
    if (dto) {
      return { message: dto, deduplicated: true };
    }
  }

  // Enforce group / channel / community announcement permissions
  if (membership.convType === 'channel' || membership.convType === 'community_announcement') {
    if (membership.role !== 'owner' && membership.role !== 'admin') {
      throw new ServiceError('Only admins can broadcast in this channel', 403);
    }
  }
  if (membership.convType === 'group') {
    const groupRow = db
      .prepare('SELECT announcements_only FROM groups WHERE conversation_id = ?')
      .get(input.conversationId) as { announcements_only: number } | undefined;
    if (groupRow?.announcements_only && membership.role !== 'owner' && membership.role !== 'admin') {
      throw new ServiceError('Only group admins can send messages in announcements mode', 403);
    }
  }

  // Enforce block rules for direct messages
  const memberIds = getConversationMemberIds(input.conversationId);
  if (membership.convType === 'direct') {
    const peerId = memberIds.find((id) => id !== input.senderId);
    if (peerId) {
      const block = isBlockedBetween(input.senderId, peerId);
      if (block.anyBlocked) {
        throw new ServiceError('Cannot send message: user is blocked', 403);
      }
    }
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const isScheduled = Boolean(input.scheduledAt && new Date(input.scheduledAt).getTime() > now.getTime());
  const messageId = crypto.randomUUID();
  const seq = nextMessageSeq(db);
  const expiresAt =
    membership.disappearingSeconds > 0
      ? new Date(now.getTime() + membership.disappearingSeconds * 1000).toISOString()
      : null;

  const initialStatus = isScheduled ? 'pending' : 'sent';

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO messages (
        id, seq, conversation_id, sender_id, client_message_id, type, content,
        metadata_json, reply_to_id, forwarded_from_id, status, is_edited,
        deleted_for_everyone, is_view_once, viewed_by_json, scheduled_at,
        dispatched_at, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, '[]', ?, ?, ?, ?, ?)`,
    ).run(
      messageId,
      seq,
      input.conversationId,
      input.senderId,
      input.clientMessageId,
      input.type || 'text',
      input.content ?? '',
      JSON.stringify(input.metadata ?? {}),
      input.replyToId ?? null,
      input.forwardedFromId ?? null,
      initialStatus,
      input.isViewOnce ? 1 : 0,
      input.scheduledAt ?? null,
      isScheduled ? null : nowIso,
      expiresAt,
      nowIso,
      nowIso,
    );

    if (input.attachmentIds && input.attachmentIds.length > 0) {
      const attachStmt = db.prepare(
        `UPDATE message_attachments SET message_id = ?, is_view_once = ? WHERE id = ? AND uploader_id = ?`,
      );
      for (const attId of input.attachmentIds) {
        attachStmt.run(messageId, input.isViewOnce ? 1 : 0, attId, input.senderId);
      }
    }

    if (!isScheduled) {
      db.prepare(
        `UPDATE conversations SET last_message_id = ?, last_message_at = ?, updated_at = ? WHERE id = ?`,
      ).run(messageId, nowIso, nowIso, input.conversationId);

      db.prepare(
        `UPDATE conversation_members
         SET unread_count = unread_count + 1
         WHERE conversation_id = ? AND user_id != ?`,
      ).run(input.conversationId, input.senderId);

      db.prepare(
        `UPDATE conversation_members
         SET last_read_seq = MAX(last_read_seq, ?), draft_text = ''
         WHERE conversation_id = ? AND user_id = ?`,
      ).run(seq, input.conversationId, input.senderId);
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const dto = hydrateMessage(messageId, input.senderId)!;
  if (!isScheduled) {
    // Emit to all members (each member sees sanitized copy; client filters own view_once if needed)
    emitToUsers(memberIds, 'message.created', dto);
    emitToUsers(memberIds, 'conversation.updated', {
      conversationId: input.conversationId,
      lastMessage: dto,
      lastMessageAt: nowIso,
    });
    void invalidateConversationCaches(memberIds);
    void setTypingIndicatorRedis({
      conversationId: input.conversationId,
      userId: input.senderId,
      username: dto.senderUsername ?? 'user',
      activity: 'typing',
      active: false,
    });
  }

  return { message: dto, deduplicated: false };
}

export async function sendMessageWithIdempotency(
  input: SendMessageInput,
): Promise<{ message: MessageDTO; deduplicated: boolean }> {
  if (input.conversationId && input.senderId && input.clientMessageId) {
    const cachedMsgId = await getMessageIdempotencyRedis(
      input.conversationId,
      input.senderId,
      input.clientMessageId,
    );
    if (cachedMsgId) {
      assertConversationMember(input.conversationId, input.senderId);
      const cachedDto = hydrateMessage(cachedMsgId, input.senderId);
      if (cachedDto) {
        return { message: cachedDto, deduplicated: true };
      }
    }
  }

  const result = sendMessage(input);
  if (input.conversationId && input.senderId && input.clientMessageId && result.message?.id) {
    void setMessageIdempotencyRedis(
      input.conversationId,
      input.senderId,
      input.clientMessageId,
      result.message.id,
    );
  }
  return result;
}

export function getPaginatedMessages(params: {
  conversationId: string;
  viewerUserId: string;
  beforeSeq?: number;
  afterSeq?: number;
  aroundId?: string;
  limit?: number;
}): { messages: MessageDTO[]; hasMoreOlder: boolean; hasMoreNewer: boolean } {
  assertConversationMember(params.conversationId, params.viewerUserId);
  const db = getDb();
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
  const nowIso = new Date().toISOString();

  // Common visibility predicate: exclude delete-for-me, exclude undispatched future scheduled messages (unless sender), exclude expired disappearing messages
  const visibilityClause = `
    m.conversation_id = ?
    AND NOT EXISTS (SELECT 1 FROM message_deletions md WHERE md.message_id = m.id AND md.user_id = ?)
    AND (m.scheduled_at IS NULL OR m.dispatched_at IS NOT NULL OR m.sender_id = ?)
    AND (m.expires_at IS NULL OR m.expires_at > ?)
  `;

  let rows: Array<{ id: string; seq: number }> = [];
  let hasMoreOlder = false;
  let hasMoreNewer = false;

  if (params.aroundId) {
    const anchor = db
      .prepare('SELECT seq FROM messages WHERE id = ? AND conversation_id = ?')
      .get(params.aroundId, params.conversationId) as { seq: number } | undefined;
    if (anchor) {
      const half = Math.floor(limit / 2);
      const older = db
        .prepare(
          `SELECT m.id, m.seq FROM messages m WHERE ${visibilityClause} AND m.seq <= ? ORDER BY m.seq DESC LIMIT ?`,
        )
        .all(params.conversationId, params.viewerUserId, params.viewerUserId, nowIso, anchor.seq, half + 1) as Array<{
        id: string;
        seq: number;
      }>;
      const newer = db
        .prepare(
          `SELECT m.id, m.seq FROM messages m WHERE ${visibilityClause} AND m.seq > ? ORDER BY m.seq ASC LIMIT ?`,
        )
        .all(params.conversationId, params.viewerUserId, params.viewerUserId, nowIso, anchor.seq, half + 1) as Array<{
        id: string;
        seq: number;
      }>;
      hasMoreOlder = older.length > half;
      hasMoreNewer = newer.length > half;
      rows = [...older.slice(0, half).reverse(), ...newer.slice(0, half)];
    }
  } else if (params.afterSeq !== undefined) {
    const raw = db
      .prepare(
        `SELECT m.id, m.seq FROM messages m WHERE ${visibilityClause} AND m.seq > ? ORDER BY m.seq ASC LIMIT ?`,
      )
      .all(params.conversationId, params.viewerUserId, params.viewerUserId, nowIso, params.afterSeq, limit + 1) as Array<{
      id: string;
      seq: number;
    }>;
    hasMoreNewer = raw.length > limit;
    rows = raw.slice(0, limit);
  } else if (params.beforeSeq !== undefined) {
    const raw = db
      .prepare(
        `SELECT m.id, m.seq FROM messages m WHERE ${visibilityClause} AND m.seq < ? ORDER BY m.seq DESC LIMIT ?`,
      )
      .all(params.conversationId, params.viewerUserId, params.viewerUserId, nowIso, params.beforeSeq, limit + 1) as Array<{
      id: string;
      seq: number;
    }>;
    hasMoreOlder = raw.length > limit;
    rows = raw.slice(0, limit).reverse();
  } else {
    const raw = db
      .prepare(
        `SELECT m.id, m.seq FROM messages m WHERE ${visibilityClause} ORDER BY m.seq DESC LIMIT ?`,
      )
      .all(params.conversationId, params.viewerUserId, params.viewerUserId, nowIso, limit + 1) as Array<{
      id: string;
      seq: number;
    }>;
    hasMoreOlder = raw.length > limit;
    rows = raw.slice(0, limit).reverse();
  }

  const messages: MessageDTO[] = [];
  for (const r of rows) {
    const dto = hydrateMessage(r.id, params.viewerUserId);
    if (dto) messages.push(dto);
  }

  return { messages, hasMoreOlder, hasMoreNewer };
}

export function acknowledgeDelivery(messageId: string, recipientUserId: string): void {
  const db = getDb();
  const msg = db
    .prepare('SELECT id, conversation_id, sender_id, status FROM messages WHERE id = ?')
    .get(messageId) as { id: string; conversation_id: string; sender_id: string | null; status: string } | undefined;

  if (!msg || msg.sender_id === recipientUserId) return;
  assertConversationMember(msg.conversation_id, recipientUserId);

  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT INTO message_receipts (id, message_id, user_id, status, delivered_at, read_at)
     VALUES (?, ?, ?, 'delivered', ?, NULL)
     ON CONFLICT (message_id, user_id) DO NOTHING`,
  ).run(crypto.randomUUID(), messageId, recipientUserId, nowIso);

  if (msg.status === 'sent') {
    db.prepare(`UPDATE messages SET status = 'delivered', updated_at = ? WHERE id = ?`).run(nowIso, messageId);
  }

  const memberIds = getConversationMemberIds(msg.conversation_id);
  emitToUsers(memberIds, 'message.delivered', {
    conversationId: msg.conversation_id,
    messageId,
    userId: recipientUserId,
    deliveredAt: nowIso,
  });
}

export function markConversationRead(conversationId: string, readerUserId: string, upToSeq?: number): void {
  assertConversationMember(conversationId, readerUserId);
  const db = getDb();
  const nowIso = new Date().toISOString();

  const readerSettings = db
    .prepare('SELECT read_receipts_enabled FROM user_settings WHERE user_id = ?')
    .get(readerUserId) as { read_receipts_enabled: number } | undefined;
  const sendReadReceipt = readerSettings ? Boolean(readerSettings.read_receipts_enabled) : true;

  const maxRow = db
    .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE conversation_id = ?')
    .get(conversationId) as { max_seq: number };
  const targetSeq = upToSeq !== undefined ? Math.min(upToSeq, maxRow.max_seq) : maxRow.max_seq;

  db.prepare(
    `UPDATE conversation_members
     SET unread_count = 0, last_read_seq = MAX(last_read_seq, ?)
     WHERE conversation_id = ? AND user_id = ?`,
  ).run(targetSeq, conversationId, readerUserId);

  if (!sendReadReceipt) {
    return;
  }

  const unreadMessages = db
    .prepare(
      `SELECT id, sender_id FROM messages
       WHERE conversation_id = ? AND seq <= ? AND sender_id != ? AND status != 'read'`,
    )
    .all(conversationId, targetSeq, readerUserId) as Array<{ id: string; sender_id: string | null }>;

  if (unreadMessages.length === 0) return;

  const upsertReceipt = db.prepare(
    `INSERT INTO message_receipts (id, message_id, user_id, status, delivered_at, read_at)
     VALUES (?, ?, ?, 'read', ?, ?)
     ON CONFLICT (message_id, user_id) DO UPDATE SET
       status = 'read',
       delivered_at = COALESCE(message_receipts.delivered_at, excluded.delivered_at),
       read_at = excluded.read_at`,
  );
  const updateMsgStatus = db.prepare(`UPDATE messages SET status = 'read', updated_at = ? WHERE id = ?`);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const m of unreadMessages) {
      upsertReceipt.run(crypto.randomUUID(), m.id, readerUserId, nowIso, nowIso);
      updateMsgStatus.run(nowIso, m.id);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const memberIds = getConversationMemberIds(conversationId);
  void invalidateConversationCaches([readerUserId]);
  emitToUsers(memberIds, 'message.read', {
    conversationId,
    readerUserId,
    upToSeq: targetSeq,
    messageIds: unreadMessages.map((m) => m.id),
    readAt: nowIso,
  });
}

export function editMessage(messageId: string, editorUserId: string, newContent: string): MessageDTO {
  const db = getDb();
  const msg = db
    .prepare('SELECT id, conversation_id, sender_id, content, deleted_for_everyone FROM messages WHERE id = ?')
    .get(messageId) as
    | { id: string; conversation_id: string; sender_id: string | null; content: string; deleted_for_everyone: number }
    | undefined;

  if (!msg) throw new ServiceError('Message not found', 404);
  if (msg.sender_id !== editorUserId) throw new ServiceError('You can only edit your own messages', 403);
  if (msg.deleted_for_everyone) throw new ServiceError('Cannot edit a deleted message', 400);
  if (!newContent.trim()) throw new ServiceError('Message content cannot be empty', 400);

  const nowIso = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO message_edits (id, message_id, previous_content, edited_by, edited_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(crypto.randomUUID(), messageId, msg.content, editorUserId, nowIso);

    db.prepare(`UPDATE messages SET content = ?, is_edited = 1, updated_at = ? WHERE id = ?`).run(
      newContent.trim(),
      nowIso,
      messageId,
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const dto = hydrateMessage(messageId, editorUserId)!;
  const memberIds = getConversationMemberIds(msg.conversation_id);
  void invalidateConversationCaches(memberIds);
  emitToUsers(memberIds, 'message.updated', dto);
  return dto;
}

export function deleteMessage(
  messageId: string,
  userId: string,
  scope: 'me' | 'everyone',
): { conversationId: string; messageId: string; scope: 'me' | 'everyone' } {
  const db = getDb();
  const msg = db
    .prepare('SELECT id, conversation_id, sender_id FROM messages WHERE id = ?')
    .get(messageId) as { id: string; conversation_id: string; sender_id: string | null } | undefined;

  if (!msg) throw new ServiceError('Message not found', 404);
  const membership = assertConversationMember(msg.conversation_id, userId);

  const nowIso = new Date().toISOString();
  if (scope === 'everyone') {
    const canDeleteForEveryone =
      msg.sender_id === userId || membership.role === 'owner' || membership.role === 'admin';
    if (!canDeleteForEveryone) {
      throw new ServiceError('Only the sender or an admin can delete for everyone', 403);
    }
    db.prepare(
      `UPDATE messages SET deleted_for_everyone = 1, content = '', metadata_json = '{}', updated_at = ? WHERE id = ?`,
    ).run(nowIso, messageId);

    const memberIds = getConversationMemberIds(msg.conversation_id);
    void invalidateConversationCaches(memberIds);
    emitToUsers(memberIds, 'message.deleted', {
      conversationId: msg.conversation_id,
      messageId,
      scope: 'everyone',
    });
  } else {
    db.prepare(
      `INSERT INTO message_deletions (id, message_id, user_id, deleted_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (message_id, user_id) DO NOTHING`,
    ).run(crypto.randomUUID(), messageId, userId, nowIso);
    void invalidateConversationCaches([userId]);
    emitToUsers([userId], 'message.deleted', {
      conversationId: msg.conversation_id,
      messageId,
      scope: 'me',
    });
  }

  return { conversationId: msg.conversation_id, messageId, scope };
}

export function toggleReaction(messageId: string, userId: string, emoji: string): MessageDTO {
  const db = getDb();
  const msg = db
    .prepare('SELECT id, conversation_id FROM messages WHERE id = ?')
    .get(messageId) as { id: string; conversation_id: string } | undefined;
  if (!msg) throw new ServiceError('Message not found', 404);
  assertConversationMember(msg.conversation_id, userId);

  const cleanEmoji = emoji.trim().slice(0, 16);
  if (!cleanEmoji) throw new ServiceError('Emoji required', 400);

  const existing = db
    .prepare('SELECT id FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
    .get(messageId, userId, cleanEmoji) as { id: string } | undefined;

  if (existing) {
    db.prepare('DELETE FROM message_reactions WHERE id = ?').run(existing.id);
  } else {
    db.prepare(
      'INSERT INTO message_reactions (id, message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(crypto.randomUUID(), messageId, userId, cleanEmoji, new Date().toISOString());
  }

  const dto = hydrateMessage(messageId, userId)!;
  const memberIds = getConversationMemberIds(msg.conversation_id);
  emitToUsers(memberIds, 'message.reaction', {
    conversationId: msg.conversation_id,
    messageId,
    reactions: dto.reactions,
  });
  return dto;
}

export function votePoll(messageId: string, userId: string, optionId: string): MessageDTO {
  const db = getDb();
  const msg = db
    .prepare('SELECT id, conversation_id, type, metadata_json FROM messages WHERE id = ?')
    .get(messageId) as { id: string; conversation_id: string; type: string; metadata_json: string } | undefined;
  if (!msg || msg.type !== 'poll') throw new ServiceError('Poll not found', 404);
  assertConversationMember(msg.conversation_id, userId);

  const metadata = JSON.parse(msg.metadata_json || '{}') as {
    question?: string;
    allowMultiple?: boolean;
    options?: Array<{ id: string; text: string; votes: string[] }>;
  };

  if (!Array.isArray(metadata.options)) {
    throw new ServiceError('Invalid poll structure', 400);
  }

  metadata.options = metadata.options.map((opt) => {
    const votes = Array.isArray(opt.votes) ? [...opt.votes] : [];
    const hasVoted = votes.includes(userId);
    if (opt.id === optionId) {
      if (hasVoted) {
        return { ...opt, votes: votes.filter((v) => v !== userId) };
      }
      return { ...opt, votes: [...votes, userId] };
    }
    if (!metadata.allowMultiple) {
      return { ...opt, votes: votes.filter((v) => v !== userId) };
    }
    return { ...opt, votes };
  });

  const nowIso = new Date().toISOString();
  db.prepare('UPDATE messages SET metadata_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(metadata),
    nowIso,
    messageId,
  );

  const dto = hydrateMessage(messageId, userId)!;
  const memberIds = getConversationMemberIds(msg.conversation_id);
  emitToUsers(memberIds, 'message.updated', dto);
  return dto;
}
