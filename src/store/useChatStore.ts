import { create } from 'zustand';
import type {
  AuthUser,
  ConversationSummary,
  MessageItem,
  PublicUser,
  ThemeMode,
} from '../types/chatflow';

export type NavSection =
  | 'chats'
  | 'calls'
  | 'status'
  | 'communities'
  | 'archived'
  | 'starred'
  | 'settings'
  | 'profile'
  | 'admin';

export interface ActiveCallState {
  callId: string;
  conversationId: string | null;
  peer: PublicUser | null;
  callType: 'voice' | 'video';
  direction: 'outgoing' | 'incoming';
  status: 'ringing' | 'connecting' | 'connected';
  startedAt: number;
}

export interface ToastNotice {
  id: string;
  title: string;
  body: string;
  tone?: 'info' | 'error' | 'success';
}

interface ChatStoreState {
  user: AuthUser | null;
  authChecked: boolean;
  theme: ThemeMode;
  activeNav: NavSection;
  conversations: ConversationSummary[];
  selectedConversationId: string | null;
  messagesByConv: Record<string, MessageItem[]>;
  hasOlderByConv: Record<string, boolean>;
  typingUsersByConv: Record<string, Record<string, string>>;
  recordingUsersByConv: Record<string, Record<string, string>>;
  wsConnected: boolean;
  rightPanelOpen: boolean;
  jumpToMessageId: string | null;
  activeCall: ActiveCallState | null;
  toasts: ToastNotice[];
  highestSeq: number;

  setUser: (user: AuthUser | null) => void;
  setAuthChecked: (checked: boolean) => void;
  setTheme: (theme: ThemeMode) => void;
  setActiveNav: (nav: NavSection) => void;
  setConversations: (convs: ConversationSummary[]) => void;
  upsertConversation: (conv: ConversationSummary) => void;
  setSelectedConversationId: (id: string | null) => void;
  setMessages: (convId: string, messages: MessageItem[], hasOlder?: boolean) => void;
  prependOlderMessages: (convId: string, older: MessageItem[], hasOlder: boolean) => void;
  upsertMessage: (msg: MessageItem) => void;
  markMessageFailed: (convId: string, clientMessageId: string) => void;
  removeMessage: (convId: string, messageId: string) => void;
  updateReactions: (convId: string, messageId: string, reactions: MessageItem['reactions']) => void;
  markConversationReadLocal: (convId: string, readerUserId: string, messageIds?: string[]) => void;
  markMessageDeliveredLocal: (convId: string, messageId: string) => void;
  setTyping: (convId: string, userId: string, username: string, active: boolean) => void;
  setRecording: (convId: string, userId: string, username: string, active: boolean) => void;
  updatePresence: (userId: string, isOnline: boolean, lastSeenAt: string | null) => void;
  setWsConnected: (connected: boolean) => void;
  setRightPanelOpen: (open: boolean) => void;
  setJumpToMessageId: (id: string | null) => void;
  setActiveCall: (call: ActiveCallState | null) => void;
  pushToast: (toast: Omit<ToastNotice, 'id'>) => void;
  dismissToast: (id: string) => void;
  resetOnLogout: () => void;
}

export const useChatStore = create<ChatStoreState>((set) => ({
  user: null,
  authChecked: false,
  theme: 'dark',
  activeNav: 'chats',
  conversations: [],
  selectedConversationId: null,
  messagesByConv: {},
  hasOlderByConv: {},
  typingUsersByConv: {},
  recordingUsersByConv: {},
  wsConnected: false,
  rightPanelOpen: false,
  jumpToMessageId: null,
  activeCall: null,
  toasts: [],
  highestSeq: 0,

  setUser: (user) =>
    set((s) => ({
      user,
      theme: user?.settings?.theme ?? s.theme,
    })),

  setAuthChecked: (authChecked) => set({ authChecked }),
  setTheme: (theme) => set({ theme }),
  setActiveNav: (activeNav) => set({ activeNav }),

  setConversations: (conversations) => set({ conversations }),

  upsertConversation: (conv) =>
    set((s) => {
      const idx = s.conversations.findIndex((c) => c.id === conv.id);
      const next = [...s.conversations];
      if (idx >= 0) {
        next[idx] = conv;
      } else {
        next.unshift(conv);
      }
      next.sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
      });
      return { conversations: next };
    }),

  setSelectedConversationId: (selectedConversationId) => set({ selectedConversationId }),

  setMessages: (convId, messages, hasOlder) =>
    set((s) => {
      const maxSeq = messages.reduce((acc, m) => Math.max(acc, m.seq || 0), s.highestSeq);
      return {
        messagesByConv: { ...s.messagesByConv, [convId]: messages },
        hasOlderByConv: hasOlder !== undefined ? { ...s.hasOlderByConv, [convId]: hasOlder } : s.hasOlderByConv,
        highestSeq: maxSeq,
      };
    }),

  prependOlderMessages: (convId, older, hasOlder) =>
    set((s) => {
      const current = s.messagesByConv[convId] ?? [];
      const existingIds = new Set(current.map((m) => m.id));
      const deduped = older.filter((m) => !existingIds.has(m.id));
      return {
        messagesByConv: { ...s.messagesByConv, [convId]: [...deduped, ...current] },
        hasOlderByConv: { ...s.hasOlderByConv, [convId]: hasOlder },
      };
    }),

  upsertMessage: (msg) =>
    set((s) => {
      const list = s.messagesByConv[msg.conversationId] ?? [];
      const existingIdx = list.findIndex(
        (m) => m.id === msg.id || (msg.clientMessageId && m.clientMessageId === msg.clientMessageId),
      );
      const nextList = [...list];
      if (existingIdx >= 0) {
        nextList[existingIdx] = msg;
      } else {
        nextList.push(msg);
      }
      nextList.sort((a, b) => (a.seq || Number.MAX_SAFE_INTEGER) - (b.seq || Number.MAX_SAFE_INTEGER));

      const updatedConvs = s.conversations.map((c) => {
        if (c.id !== msg.conversationId) return c;
        const isIncoming = msg.senderId !== s.user?.id && s.selectedConversationId !== c.id;
        return {
          ...c,
          lastMessage: msg,
          lastMessageAt: msg.createdAt,
          unreadCount: isIncoming && existingIdx === -1 ? c.unreadCount + 1 : c.unreadCount,
        };
      });
      updatedConvs.sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        return new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime();
      });

      return {
        messagesByConv: { ...s.messagesByConv, [msg.conversationId]: nextList },
        conversations: updatedConvs,
        highestSeq: Math.max(s.highestSeq, msg.seq || 0),
      };
    }),

  markMessageFailed: (convId, clientMessageId) =>
    set((s) => {
      const list = s.messagesByConv[convId] ?? [];
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: list.map((m) => (m.clientMessageId === clientMessageId ? { ...m, status: 'failed' } : m)),
        },
      };
    }),

  removeMessage: (convId, messageId) =>
    set((s) => {
      const list = s.messagesByConv[convId] ?? [];
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: list.filter((m) => m.id !== messageId),
        },
      };
    }),

  updateReactions: (convId, messageId, reactions) =>
    set((s) => {
      const list = s.messagesByConv[convId] ?? [];
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: list.map((m) => (m.id === messageId ? { ...m, reactions } : m)),
        },
      };
    }),

  markConversationReadLocal: (convId, readerUserId, messageIds) =>
    set((s) => {
      const list = s.messagesByConv[convId] ?? [];
      const idSet = messageIds ? new Set(messageIds) : null;
      const nextList = list.map((m) => {
        if (m.senderId === readerUserId) return m;
        if (idSet && !idSet.has(m.id)) return m;
        return { ...m, status: 'read' as const };
      });
      const nextConvs = s.conversations.map((c) =>
        c.id === convId && readerUserId === s.user?.id ? { ...c, unreadCount: 0 } : c,
      );
      return {
        messagesByConv: { ...s.messagesByConv, [convId]: nextList },
        conversations: nextConvs,
      };
    }),

  markMessageDeliveredLocal: (convId, messageId) =>
    set((s) => {
      const list = s.messagesByConv[convId] ?? [];
      return {
        messagesByConv: {
          ...s.messagesByConv,
          [convId]: list.map((m) => (m.id === messageId && m.status === 'sent' ? { ...m, status: 'delivered' } : m)),
        },
      };
    }),

  setTyping: (convId, userId, username, active) =>
    set((s) => {
      const current = { ...(s.typingUsersByConv[convId] ?? {}) };
      if (active) current[userId] = username;
      else delete current[userId];
      return { typingUsersByConv: { ...s.typingUsersByConv, [convId]: current } };
    }),

  setRecording: (convId, userId, username, active) =>
    set((s) => {
      const current = { ...(s.recordingUsersByConv[convId] ?? {}) };
      if (active) current[userId] = username;
      else delete current[userId];
      return { recordingUsersByConv: { ...s.recordingUsersByConv, [convId]: current } };
    }),

  updatePresence: (userId, isOnline, lastSeenAt) =>
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.peer && c.peer.id === userId
          ? { ...c, peer: { ...c.peer, isOnline, lastSeenAt } }
          : c,
      ),
    })),

  setWsConnected: (wsConnected) => set({ wsConnected }),
  setRightPanelOpen: (rightPanelOpen) => set({ rightPanelOpen }),
  setJumpToMessageId: (jumpToMessageId) => set({ jumpToMessageId }),
  setActiveCall: (activeCall) => set({ activeCall }),

  pushToast: (toast) =>
    set((s) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      return { toasts: [...s.toasts.slice(-3), { ...toast, id }] };
    }),

  dismissToast: (id) =>
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  resetOnLogout: () =>
    set({
      user: null,
      conversations: [],
      selectedConversationId: null,
      messagesByConv: {},
      hasOlderByConv: {},
      typingUsersByConv: {},
      recordingUsersByConv: {},
      wsConnected: false,
      activeCall: null,
      highestSeq: 0,
    }),
}));
