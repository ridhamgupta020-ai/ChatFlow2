import { getDb } from '../db/database.ts';

export interface PublicUserView {
  id: string;
  username: string;
  displayName: string;
  about: string | null;
  avatarUrl: string | null;
  isOnline: boolean;
  lastSeenAt: string | null;
  qrCodeToken?: string;
  isBlockedByMe: boolean;
  hasBlockedMe: boolean;
  isContact: boolean;
}

export function isBlockedBetween(userA: string, userB: string): {
  aBlockedB: boolean;
  bBlockedA: boolean;
  anyBlocked: boolean;
} {
  if (userA === userB) {
    return { aBlockedB: false, bBlockedA: false, anyBlocked: false };
  }
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT blocker_id, blocked_id FROM blocked_users
       WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
    )
    .all(userA, userB, userB, userA) as Array<{ blocker_id: string; blocked_id: string }>;

  const aBlockedB = rows.some((r) => r.blocker_id === userA && r.blocked_id === userB);
  const bBlockedA = rows.some((r) => r.blocker_id === userB && r.blocked_id === userA);
  return { aBlockedB, bBlockedA, anyBlocked: aBlockedB || bBlockedA };
}

export function isContactOf(ownerId: string, targetUserId: string): boolean {
  const db = getDb();
  const row = db
    .prepare('SELECT 1 FROM contacts WHERE owner_id = ? AND contact_user_id = ?')
    .get(ownerId, targetUserId);
  return Boolean(row);
}

function passesVisibilityRule(
  rule: string,
  targetUserId: string,
  viewerUserId: string,
): boolean {
  if (targetUserId === viewerUserId) return true;
  if (rule === 'everyone') return true;
  if (rule === 'nobody') return false;
  if (rule === 'contacts') {
    return isContactOf(targetUserId, viewerUserId);
  }
  return false;
}

export function getSanitizedUserProfile(
  targetUserId: string,
  viewerUserId: string,
): PublicUserView | null {
  const db = getDb();
  const target = db
    .prepare(
      `SELECT u.id, u.username, u.deleted_at,
              p.display_name, p.about, p.avatar_url, p.is_online, p.last_seen_at, p.qr_code_token,
              s.profile_photo_visibility, s.last_seen_visibility, s.online_visibility, s.about_visibility
       FROM users u
       INNER JOIN user_profiles p ON p.user_id = u.id
       INNER JOIN user_settings s ON s.user_id = u.id
       WHERE u.id = ?`,
    )
    .get(targetUserId) as
    | {
        id: string;
        username: string;
        deleted_at: string | null;
        display_name: string;
        about: string;
        avatar_url: string | null;
        is_online: number;
        last_seen_at: string | null;
        qr_code_token: string;
        profile_photo_visibility: string;
        last_seen_visibility: string;
        online_visibility: string;
        about_visibility: string;
      }
    | undefined;

  if (!target || target.deleted_at) {
    return null;
  }

  const blockInfo = isBlockedBetween(viewerUserId, targetUserId);
  const viewerSettings = db
    .prepare('SELECT last_seen_visibility FROM user_settings WHERE user_id = ?')
    .get(viewerUserId) as { last_seen_visibility: string } | undefined;

  const isSelf = targetUserId === viewerUserId;
  const isContact = !isSelf && isContactOf(viewerUserId, targetUserId);

  if (blockInfo.anyBlocked && !isSelf) {
    return {
      id: target.id,
      username: target.username,
      displayName: target.display_name,
      about: null,
      avatarUrl: null,
      isOnline: false,
      lastSeenAt: null,
      isBlockedByMe: blockInfo.aBlockedB,
      hasBlockedMe: blockInfo.bBlockedA,
      isContact,
    };
  }

  const showPhoto = passesVisibilityRule(target.profile_photo_visibility, targetUserId, viewerUserId);
  const showAbout = passesVisibilityRule(target.about_visibility, targetUserId, viewerUserId);
  const viewerSharesLastSeen = !viewerSettings || viewerSettings.last_seen_visibility !== 'nobody';
  const showLastSeen =
    isSelf ||
    (viewerSharesLastSeen &&
      passesVisibilityRule(target.last_seen_visibility, targetUserId, viewerUserId));
  const showOnline =
    isSelf ||
    (showLastSeen && passesVisibilityRule(target.online_visibility, targetUserId, viewerUserId));

  return {
    id: target.id,
    username: target.username,
    displayName: target.display_name,
    about: showAbout ? target.about : null,
    avatarUrl: showPhoto ? target.avatar_url : null,
    isOnline: showOnline ? Boolean(target.is_online) : false,
    lastSeenAt: showLastSeen ? target.last_seen_at : null,
    qrCodeToken: isSelf ? target.qr_code_token : undefined,
    isBlockedByMe: blockInfo.aBlockedB,
    hasBlockedMe: blockInfo.bBlockedA,
    isContact,
  };
}

export function canViewerSeePresence(targetUserId: string, viewerUserId: string): boolean {
  if (targetUserId === viewerUserId) return true;
  if (isBlockedBetween(viewerUserId, targetUserId).anyBlocked) return false;

  const db = getDb();
  const viewerSettings = db
    .prepare('SELECT last_seen_visibility FROM user_settings WHERE user_id = ?')
    .get(viewerUserId) as { last_seen_visibility: string } | undefined;
  if (viewerSettings?.last_seen_visibility === 'nobody') return false;

  const targetSettings = db
    .prepare('SELECT last_seen_visibility, online_visibility FROM user_settings WHERE user_id = ?')
    .get(targetUserId) as { last_seen_visibility: string; online_visibility: string } | undefined;
  if (!targetSettings) return false;

  return (
    passesVisibilityRule(targetSettings.last_seen_visibility, targetUserId, viewerUserId) &&
    passesVisibilityRule(targetSettings.online_visibility, targetUserId, viewerUserId)
  );
}

export function canAddUserToGroup(targetUserId: string, inviterUserId: string): boolean {
  if (targetUserId === inviterUserId) return true;
  const blockInfo = isBlockedBetween(inviterUserId, targetUserId);
  if (blockInfo.anyBlocked) return false;

  const db = getDb();
  const row = db
    .prepare('SELECT group_add_permission FROM user_settings WHERE user_id = ?')
    .get(targetUserId) as { group_add_permission: string } | undefined;

  if (!row) return false;
  if (row.group_add_permission === 'everyone') return true;
  if (row.group_add_permission === 'nobody') return false;
  if (row.group_add_permission === 'contacts') {
    return isContactOf(targetUserId, inviterUserId);
  }
  return false;
}
