import { apiFetch, getInMemoryToken } from './api';
import { getOfflineOutbox, removeFromOfflineOutbox } from './offlineStore';
import { useChatStore } from '../store/useChatStore';
import type { ConversationSummary, MessageItem, PublicUser } from '../types/chatflow';

type SignalHandler = (eventType: string, payload: Record<string, unknown>) => void;

class ChatWsClient {
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private isClosedManually = false;
  private signalListeners = new Set<SignalHandler>();

  subscribeSignals(handler: SignalHandler): () => void {
    this.signalListeners.add(handler);
    return () => this.signalListeners.delete(handler);
  }

  connect(): void {
    const store = useChatStore.getState();
    if (!store.user) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.isClosedManually = false;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getInMemoryToken();
    const tokenParam = token ? `?token=${encodeURIComponent(token)}` : '';
    const url = `${protocol}//${window.location.host}/ws${tokenParam}`;

    const socket = new WebSocket(url);
    this.ws = socket;

    socket.onopen = () => {
      this.reconnectAttempt = 0;
      useChatStore.getState().setWsConnected(true);
      this.startHeartbeat();
      void this.syncMissedAndFlushOutbox();
    };

    socket.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data as string) as { type: string; payload: Record<string, unknown> };
        this.handleEvent(msg.type, msg.payload);
      } catch {
        // ignore malformed packet
      }
    };

    socket.onclose = () => {
      useChatStore.getState().setWsConnected(false);
      this.stopHeartbeat();
      this.ws = null;
      if (!this.isClosedManually && useChatStore.getState().user) {
        this.scheduleReconnect();
      }
    };

    socket.onerror = () => {
      // handled in onclose
    };
  }

  disconnect(): void {
    this.isClosedManually = true;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    useChatStore.getState().setWsConnected(false);
  }

  send(type: string, payload: Record<string, unknown>): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ v: 1, type, payload }));
      return true;
    }
    return false;
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      this.send('presence.heartbeat', {});
    }, 25_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 5));
    this.reconnectAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private async syncMissedAndFlushOutbox(): Promise<void> {
    const store = useChatStore.getState();
    if (!store.user) return;

    // 1. Flush offline queued messages
    const outbox = await getOfflineOutbox();
    for (const item of outbox) {
      try {
        const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
          method: 'POST',
          body: JSON.stringify(item),
        });
        store.upsertMessage(res.message);
        await removeFromOfflineOutbox(item.clientMessageId);
      } catch {
        // leave in outbox if still offline
      }
    }

    // 2. Fetch missed messages since highest known sequence
    try {
      const syncRes = await apiFetch<{ messages: MessageItem[] }>(
        `/api/v1/messages/sync?sinceSeq=${store.highestSeq}`,
      );
      for (const m of syncRes.messages) {
        store.upsertMessage(m);
      }
    } catch {
      // ignore
    }
  }

  private handleEvent(type: string, payload: Record<string, unknown>): void {
    const store = useChatStore.getState();
    const myId = store.user?.id;

    if (type === 'message.created' || type === 'message.updated') {
      const m = payload as unknown as MessageItem;
      store.upsertMessage(m);

      // Acknowledge delivery if incoming
      if (type === 'message.created' && m.senderId && m.senderId !== myId) {
        this.send('message.delivered', { messageId: m.id });
        if (store.selectedConversationId === m.conversationId && document.visibilityState === 'visible') {
          this.send('message.read', { conversationId: m.conversationId, upToSeq: m.seq });
        } else if (!store.user?.settings?.doNotDisturb) {
          this.notifyNewMessage(m);
        }
      }
      return;
    }

    if (type === 'message.deleted') {
      const convId = String(payload.conversationId ?? '');
      const messageId = String(payload.messageId ?? '');
      const scope = String(payload.scope ?? 'me');
      if (scope === 'me') {
        store.removeMessage(convId, messageId);
      } else {
        const list = store.messagesByConv[convId] ?? [];
        const target = list.find((item) => item.id === messageId);
        if (target) {
          store.upsertMessage({
            ...target,
            deletedForEveryone: true,
            content: 'This message was deleted',
            attachments: [],
          });
        }
      }
      return;
    }

    if (type === 'message.delivered') {
      store.markMessageDeliveredLocal(String(payload.conversationId ?? ''), String(payload.messageId ?? ''));
      return;
    }

    if (type === 'message.read') {
      store.markConversationReadLocal(
        String(payload.conversationId ?? ''),
        String(payload.readerUserId ?? ''),
        Array.isArray(payload.messageIds) ? payload.messageIds.map(String) : undefined,
      );
      return;
    }

    if (type === 'message.reaction') {
      store.updateReactions(
        String(payload.conversationId ?? ''),
        String(payload.messageId ?? ''),
        payload.reactions as MessageItem['reactions'],
      );
      return;
    }

    if (type === 'typing.started' || type === 'typing.stopped') {
      const convId = String(payload.conversationId ?? '');
      const userId = String(payload.userId ?? '');
      const username = String(payload.username ?? '');
      store.setTyping(convId, userId, username, type === 'typing.started');
      return;
    }

    if (type === 'recording.started' || type === 'recording.stopped') {
      const convId = String(payload.conversationId ?? '');
      const userId = String(payload.userId ?? '');
      const username = String(payload.username ?? '');
      store.setRecording(convId, userId, username, type === 'recording.started');
      return;
    }

    if (type === 'presence.updated' && payload.userId) {
      store.updatePresence(
        String(payload.userId),
        Boolean(payload.isOnline),
        payload.lastSeenAt ? String(payload.lastSeenAt) : null,
      );
      return;
    }

    if (type === 'conversation.updated' || type === 'group.updated') {
      const convId = String(payload.conversationId ?? '');
      if (convId) {
        void apiFetch<{ conversation: ConversationSummary }>(`/api/v1/conversations/${convId}`)
          .then((res) => store.upsertConversation(res.conversation))
          .catch(() => {});
      }
      return;
    }

    if (type.startsWith('call.')) {
      if (type === 'call.initiated') {
        const caller = (payload.caller as PublicUser | null) ?? null;
        if (!store.activeCall) {
          store.setActiveCall({
            callId: String(payload.callId),
            conversationId: payload.conversationId ? String(payload.conversationId) : null,
            peer: caller,
            callType: payload.callType === 'video' ? 'video' : 'voice',
            direction: 'incoming',
            status: 'ringing',
            startedAt: Date.now(),
          });
        }
      }
      for (const listener of this.signalListeners) {
        listener(type, payload);
      }
    }
  }

  private notifyNewMessage(m: MessageItem): void {
    const store = useChatStore.getState();
    const conv = store.conversations.find((c) => c.id === m.conversationId);
    if (conv?.isMuted) return;

    const showPreview = store.user?.settings?.notificationPreview ?? true;
    const title = m.senderDisplayName || m.senderUsername || 'ChatFlow';
    const body = showPreview ? m.content || `Sent a ${m.type}` : 'New message received';

    store.pushToast({ title, body, tone: 'info' });

    if (
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      document.visibilityState !== 'visible'
    ) {
      try {
        new Notification(title, { body, icon: '/pwa-192x192.png' });
      } catch {
        // ignore browser restriction
      }
    }
  }
}

export const wsClient = new ChatWsClient();
