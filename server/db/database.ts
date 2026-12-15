import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (!dbInstance) {
    return initDatabase();
  }
  return dbInstance;
}

export function resetDbForTests(): void {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore
    }
    dbInstance = null;
  }
}

export function initDatabase(dbPath?: string): DatabaseSync {
  if (dbInstance && !dbPath) {
    return dbInstance;
  }
  if (dbInstance && dbPath) {
    try {
      dbInstance.close();
    } catch {
      // ignore
    }
  }

  const targetPath = dbPath ?? process.env.CHATFLOW_DB_PATH ?? path.resolve(process.cwd(), 'data', 'chatflow.db');
  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }

  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA synchronous = NORMAL;');

  applyMigrations(db);
  dbInstance = db;
  return db;
}

function applyMigrations(db: DatabaseSync): void {
  db.exec(`
    -- 1. users
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      auth_provider TEXT NOT NULL DEFAULT 'email',
      external_auth_id TEXT UNIQUE,
      email TEXT UNIQUE,
      phone TEXT UNIQUE,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'moderator', 'admin')),
      two_step_enabled INTEGER NOT NULL DEFAULT 0,
      two_step_pin_hash TEXT,
      is_suspended INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT,
      recovery_token_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 2. user_profiles
    CREATE TABLE IF NOT EXISTS user_profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      about TEXT NOT NULL DEFAULT 'Hey there! I am using ChatFlow.',
      avatar_url TEXT,
      qr_code_token TEXT UNIQUE NOT NULL,
      last_seen_at TEXT,
      is_online INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    -- 3. user_settings
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('light', 'dark', 'system')),
      font_size TEXT NOT NULL DEFAULT 'medium' CHECK (font_size IN ('small', 'medium', 'large')),
      chat_wallpaper TEXT NOT NULL DEFAULT 'default',
      profile_photo_visibility TEXT NOT NULL DEFAULT 'everyone' CHECK (profile_photo_visibility IN ('everyone', 'contacts', 'nobody')),
      last_seen_visibility TEXT NOT NULL DEFAULT 'everyone' CHECK (last_seen_visibility IN ('everyone', 'contacts', 'nobody')),
      online_visibility TEXT NOT NULL DEFAULT 'everyone' CHECK (online_visibility IN ('everyone', 'contacts', 'nobody')),
      about_visibility TEXT NOT NULL DEFAULT 'everyone' CHECK (about_visibility IN ('everyone', 'contacts', 'nobody')),
      group_add_permission TEXT NOT NULL DEFAULT 'everyone' CHECK (group_add_permission IN ('everyone', 'contacts', 'nobody')),
      status_visibility TEXT NOT NULL DEFAULT 'contacts' CHECK (status_visibility IN ('everyone', 'contacts', 'nobody')),
      read_receipts_enabled INTEGER NOT NULL DEFAULT 1,
      notification_preview INTEGER NOT NULL DEFAULT 1,
      notification_sound INTEGER NOT NULL DEFAULT 1,
      do_not_disturb INTEGER NOT NULL DEFAULT 0,
      disappearing_default_seconds INTEGER NOT NULL DEFAULT 0,
      ai_consent_granted INTEGER NOT NULL DEFAULT 0,
      ai_features_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    -- 4. devices
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_name TEXT NOT NULL,
      device_type TEXT NOT NULL DEFAULT 'web',
      user_agent TEXT,
      push_capable INTEGER NOT NULL DEFAULT 0,
      last_active_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    -- 5. sessions
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id TEXT REFERENCES devices(id) ON DELETE SET NULL,
      token_hash TEXT NOT NULL UNIQUE,
      ip_address TEXT,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );

    -- 6. contacts
    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      contact_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      nickname TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (owner_id, contact_user_id)
    );

    -- 7. blocked_users
    CREATE TABLE IF NOT EXISTS blocked_users (
      id TEXT PRIMARY KEY,
      blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (blocker_id, blocked_id)
    );

    -- 8. conversations
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK (type IN ('direct', 'group', 'self', 'channel', 'community_announcement')),
      title TEXT,
      description TEXT,
      avatar_url TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      disappearing_seconds INTEGER NOT NULL DEFAULT 0,
      last_message_id TEXT,
      last_message_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 9. conversation_members
    CREATE TABLE IF NOT EXISTS conversation_members (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member', 'subscriber')),
      is_pinned INTEGER NOT NULL DEFAULT 0,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_muted INTEGER NOT NULL DEFAULT 0,
      muted_until TEXT,
      is_locked INTEGER NOT NULL DEFAULT 0,
      lock_pin_hash TEXT,
      folder TEXT NOT NULL DEFAULT 'all',
      draft_text TEXT NOT NULL DEFAULT '',
      unread_count INTEGER NOT NULL DEFAULT 0,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL,
      UNIQUE (conversation_id, user_id)
    );

    -- 10. messages (seq INTEGER PRIMARY KEY AUTOINCREMENT is not used for UUID pk, so we track seq via rowid or explicit monotonic counter)
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      client_message_id TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text' CHECK (type IN (
        'text', 'image', 'video', 'document', 'audio', 'voice',
        'gif', 'sticker', 'contact', 'location', 'poll', 'system', 'view_once'
      )),
      content TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      forwarded_from_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('pending', 'sent', 'delivered', 'read', 'failed')),
      is_edited INTEGER NOT NULL DEFAULT 0,
      deleted_for_everyone INTEGER NOT NULL DEFAULT 0,
      is_view_once INTEGER NOT NULL DEFAULT 0,
      viewed_by_json TEXT NOT NULL DEFAULT '[]',
      scheduled_at TEXT,
      dispatched_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (conversation_id, sender_id, client_message_id)
    );

    -- 11. message_attachments
    CREATE TABLE IF NOT EXISTS message_attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      uploader_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      storage_bucket TEXT NOT NULL DEFAULT 'chatflow-media',
      storage_path TEXT NOT NULL,
      original_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      duration_ms INTEGER,
      waveform_json TEXT,
      thumbnail_path TEXT,
      is_view_once INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- 12. message_reactions
    CREATE TABLE IF NOT EXISTS message_reactions (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (message_id, user_id, emoji)
    );

    -- 13. message_receipts
    CREATE TABLE IF NOT EXISTS message_receipts (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('delivered', 'read')),
      delivered_at TEXT,
      read_at TEXT,
      UNIQUE (message_id, user_id)
    );

    -- 14. message_edits
    CREATE TABLE IF NOT EXISTS message_edits (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      previous_content TEXT NOT NULL,
      edited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      edited_at TEXT NOT NULL
    );

    -- 15. message_deletions
    CREATE TABLE IF NOT EXISTS message_deletions (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      deleted_at TEXT NOT NULL,
      UNIQUE (message_id, user_id)
    );

    -- 16. pinned_messages
    CREATE TABLE IF NOT EXISTS pinned_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      pinned_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      pinned_at TEXT NOT NULL,
      UNIQUE (conversation_id, message_id)
    );

    -- 17. starred_messages
    CREATE TABLE IF NOT EXISTS starred_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      starred_at TEXT NOT NULL,
      UNIQUE (user_id, message_id)
    );

    -- 18. groups
    CREATE TABLE IF NOT EXISTS groups (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      announcements_only INTEGER NOT NULL DEFAULT 0,
      require_admin_approval INTEGER NOT NULL DEFAULT 0,
      max_members INTEGER NOT NULL DEFAULT 1024,
      created_at TEXT NOT NULL
    );

    -- 19. group_invites
    CREATE TABLE IF NOT EXISTS group_invites (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      invite_code TEXT NOT NULL UNIQUE,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      is_revoked INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT,
      created_at TEXT NOT NULL
    );

    -- Group join requests (companion to groups)
    CREATE TABLE IF NOT EXISTS group_join_requests (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      UNIQUE (conversation_id, user_id)
    );

    -- 20. communities
    CREATE TABLE IF NOT EXISTS communities (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar_url TEXT,
      is_public INTEGER NOT NULL DEFAULT 1,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      announcement_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL
    );

    -- 21. community_members
    CREATE TABLE IF NOT EXISTS community_members (
      id TEXT PRIMARY KEY,
      community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
      joined_at TEXT NOT NULL,
      UNIQUE (community_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS community_groups (
      community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL,
      PRIMARY KEY (community_id, conversation_id)
    );

    -- 22. channels
    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
      handle TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avatar_url TEXT,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      is_verified INTEGER NOT NULL DEFAULT 0,
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    -- 23. channel_followers
    CREATE TABLE IF NOT EXISTS channel_followers (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      muted INTEGER NOT NULL DEFAULT 0,
      followed_at TEXT NOT NULL,
      UNIQUE (channel_id, user_id)
    );

    -- 24. statuses
    CREATE TABLE IF NOT EXISTS statuses (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK (type IN ('text', 'image', 'video')),
      content TEXT NOT NULL DEFAULT '',
      media_path TEXT,
      background_color TEXT DEFAULT '#181818',
      caption TEXT DEFAULT '',
      privacy TEXT NOT NULL DEFAULT 'contacts' CHECK (privacy IN ('everyone', 'contacts', 'except')),
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- 25. status_views
    CREATE TABLE IF NOT EXISTS status_views (
      id TEXT PRIMARY KEY,
      status_id TEXT NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
      viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reaction TEXT,
      viewed_at TEXT NOT NULL,
      UNIQUE (status_id, viewer_id)
    );

    CREATE TABLE IF NOT EXISTS muted_status_users (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      muted_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (owner_id, muted_user_id)
    );

    -- 26. calls
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      caller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      call_type TEXT NOT NULL CHECK (call_type IN ('voice', 'video')),
      status TEXT NOT NULL DEFAULT 'ringing' CHECK (status IN ('ringing', 'active', 'ended', 'missed', 'rejected', 'busy')),
      started_at TEXT NOT NULL,
      answered_at TEXT,
      ended_at TEXT,
      duration_seconds INTEGER NOT NULL DEFAULT 0
    );

    -- 27. call_participants
    CREATE TABLE IF NOT EXISTS call_participants (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      state TEXT NOT NULL DEFAULT 'invited' CHECK (state IN ('invited', 'ringing', 'connected', 'declined', 'missed', 'left')),
      joined_at TEXT,
      left_at TEXT,
      UNIQUE (call_id, user_id)
    );

    -- 28. notifications
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      data_json TEXT NOT NULL DEFAULT '{}',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    -- 29. push_subscriptions
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- 30. reports
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      target_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
      target_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      category TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
      reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      resolution_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- 31. audit_logs
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      ip_address TEXT,
      created_at TEXT NOT NULL
    );

    -- 32. encryption_keys
    CREATE TABLE IF NOT EXISTS encryption_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
      identity_public_key TEXT NOT NULL,
      signed_prekey TEXT NOT NULL,
      key_fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (user_id, device_id)
    );

    -- OTP challenges (for phone OTP auth & account recovery)
    CREATE TABLE IF NOT EXISTS otp_challenges (
      id TEXT PRIMARY KEY,
      identifier TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('phone_auth', 'recovery')),
      attempts INTEGER NOT NULL DEFAULT 0,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL
    );

    -- QR device linking challenges
    CREATE TABLE IF NOT EXISTS qr_link_sessions (
      id TEXT PRIMARY KEY,
      link_secret_hash TEXT NOT NULL,
      device_name TEXT NOT NULL,
      approved_by_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      issued_token TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- Composite Indexes
    CREATE INDEX IF NOT EXISTS idx_conv_members_user ON conversation_members (user_id, is_archived, is_pinned);
    CREATE INDEX IF NOT EXISTS idx_conv_members_conv ON conversation_members (conversation_id, user_id);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages (conversation_id, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages (conversation_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_scheduled ON messages (scheduled_at, dispatched_at);
    CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages (expires_at);
    CREATE INDEX IF NOT EXISTS idx_receipts_msg ON message_receipts (message_id, user_id);
    CREATE INDEX IF NOT EXISTS idx_statuses_expires ON statuses (expires_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications (user_id, is_read, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_calls_started ON calls (started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users (LOWER(username));
    CREATE INDEX IF NOT EXISTS idx_profiles_display_lower ON user_profiles (LOWER(display_name));
    CREATE INDEX IF NOT EXISTS idx_blocked_reverse ON blocked_users (blocked_id, blocker_id);
  `);
}

export function verifyDatabaseHealth(): { connected: boolean; writable: boolean } {
  try {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT 1 AS ok
         FROM sqlite_master
         WHERE type = 'table' AND name IN ('users', 'user_profiles', 'user_settings', 'conversations', 'messages')`,
      )
      .all() as Array<{ ok: number }>;
    const hasCoreTables = row.length === 5;
    // Check read-only pragma to confirm writable permissions
    const ro = db.prepare('PRAGMA query_only').get() as { query_only: number } | undefined;
    return {
      connected: hasCoreTables,
      writable: hasCoreTables && Number(ro?.query_only ?? 0) === 0,
    };
  } catch {
    return { connected: false, writable: false };
  }
}

let lastSeq = 0;

export function nextMessageSeq(db: DatabaseSync): number {
  if (lastSeq === 0) {
    const row = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages').get() as { max_seq: number };
    lastSeq = Number(row?.max_seq ?? 0);
  }
  lastSeq += 1;
  return lastSeq;
}

export function resetSeqCacheForTests(): void {
  lastSeq = 0;
}
