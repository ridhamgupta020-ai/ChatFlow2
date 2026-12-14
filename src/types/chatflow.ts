export type ThemeMode = 'light' | 'dark' | 'system';
export type VisibilityRule = 'everyone' | 'contacts' | 'nobody';
export type FontSizeMode = 'small' | 'medium' | 'large';

export interface UserSettings {
  theme: ThemeMode;
  fontSize: FontSizeMode;
  chatWallpaper: string;
  profilePhotoVisibility: VisibilityRule;
  lastSeenVisibility: VisibilityRule;
  onlineVisibility: VisibilityRule;
  aboutVisibility: VisibilityRule;
  groupAddPermission: VisibilityRule;
  statusVisibility: VisibilityRule;
  readReceiptsEnabled: boolean;
  notificationPreview: boolean;
  notificationSound: boolean;
  doNotDisturb: boolean;
  disappearingDefaultSeconds: number;
  aiConsentGranted: boolean;
  aiFeaturesEnabled: boolean;
}

export interface AuthUser {
  id: string;
  authProvider: string;
  email: string | null;
  phone: string | null;
  username: string;
  role: 'user' | 'moderator' | 'admin';
  twoStepEnabled: boolean;
  displayName: string;
  about: string;
  avatarUrl: string | null;
  qrCodeToken: string;
  isOnline: boolean;
  lastSeenAt: string | null;
  createdAt: string;
  settings: UserSettings | null;
}

export interface PublicUser {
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

export interface AttachmentItem {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number | null;
  waveform: number[] | null;
  isViewOnce: boolean;
  url: string;
}

export interface MessageReaction {
  emoji: string;
  userIds: string[];
  count: number;
}

export interface MessageReceipt {
  userId: string;
  status: string;
  deliveredAt: string | null;
  readAt: string | null;
}

export interface MessageItem {
  id: string;
  seq: number;
  conversationId: string;
  senderId: string | null;
  senderUsername?: string | null;
  senderDisplayName?: string | null;
  senderAvatarUrl?: string | null;
  clientMessageId: string;
  type:
    | 'text'
    | 'image'
    | 'video'
    | 'document'
    | 'audio'
    | 'voice'
    | 'gif'
    | 'sticker'
    | 'contact'
    | 'location'
    | 'poll'
    | 'system'
    | 'view_once';
  content: string;
  metadata: Record<string, unknown>;
  replyToId: string | null;
  replyPreview?: {
    id: string;
    content: string;
    senderDisplayName: string | null;
    type: string;
  } | null;
  forwardedFromId: string | null;
  status: 'pending' | 'sent' | 'delivered' | 'read' | 'failed';
  isEdited: boolean;
  deletedForEveryone: boolean;
  isViewOnce: boolean;
  viewedBy: string[];
  scheduledAt: string | null;
  dispatchedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  attachments: AttachmentItem[];
  reactions: MessageReaction[];
  receipts: MessageReceipt[];
  isStarred: boolean;
  isPinned: boolean;
}

export interface ConversationSummary {
  id: string;
  type: 'direct' | 'group' | 'self' | 'channel' | 'community_announcement';
  title: string;
  description: string;
  avatarUrl: string | null;
  disappearingSeconds: number;
  myRole: 'owner' | 'admin' | 'member' | 'subscriber';
  isPinned: boolean;
  isArchived: boolean;
  isMuted: boolean;
  isLocked: boolean;
  folder: string;
  draftText: string;
  unreadCount: number;
  lastReadSeq: number;
  lastMessageAt: string;
  lastMessage: MessageItem | null;
  peer: PublicUser | null;
  groupMeta: {
    ownerId: string;
    announcementsOnly: boolean;
    requireAdminApproval: boolean;
    memberCount: number;
  } | null;
  channelMeta: {
    channelId: string;
    handle: string;
    isVerified: boolean;
    isPublic: boolean;
    followerCount: number;
  } | null;
  pinnedMessages: MessageItem[];
}

export interface StatusItem {
  id: string;
  userId: string;
  author: PublicUser | null;
  type: 'text' | 'image' | 'video';
  content: string;
  mediaUrl: string | null;
  backgroundColor: string;
  caption: string;
  privacy: string;
  isMuted: boolean;
  viewedByMe: boolean;
  viewCount: number;
  viewers?: Array<{ user: PublicUser | null; reaction: string | null; viewedAt: string }>;
  expiresAt: string;
  createdAt: string;
}

export interface CallRecord {
  id: string;
  conversationId: string | null;
  callerId: string;
  caller: PublicUser | null;
  callType: 'voice' | 'video';
  status: 'ringing' | 'active' | 'ended' | 'missed' | 'rejected' | 'busy';
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  participants: Array<{ user: PublicUser | null; state: string }>;
}

export interface CommunityItem {
  id: string;
  name: string;
  description: string;
  isPublic: boolean;
  ownerId: string;
  announcementConversationId: string | null;
  memberCount: number;
  isMember: boolean;
  groups: Array<{ id: string; title: string; description: string }>;
}

export interface ChannelItem {
  id: string;
  conversationId: string;
  handle: string;
  name: string;
  description: string;
  ownerId: string;
  isVerified: boolean;
  isPublic: boolean;
  followerCount: number;
  isFollowing: boolean;
}
