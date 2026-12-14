import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { getDb } from '../db/database.ts';
import { checkWsMessageRateLimit, checkWsTypingRateLimit } from '../lib/ratelimit.ts';
import { setTypingIndicatorRedis, setUserPresenceRedis } from '../lib/redis.ts';
import {
  authenticateSessionTokenAsync,
  parseCookies,
  SESSION_COOKIE_NAME,
  type AuthenticatedUser,
} from '../middleware/auth.ts';
import {
  acknowledgeDelivery,
  assertConversationMember,
  getConversationMemberIds,
  markConversationRead,
  sendMessageWithIdempotency,
  toggleReaction,
} from '../services/messaging.ts';
import { emitToUsers, registerWsHub, type WsEnvelope } from './bus.ts';

interface ClientConn {
  ws: WebSocket;
  user: AuthenticatedUser;
  lastHeartbeatAt: number;
}

const userSockets = new Map<string, Set<ClientConn>>();
let totalConnections = 0;

function broadcastPresence(userId: string, isOnline: boolean, lastSeenAt: string): void {
  const db = getDb();
  const peers = db
    .prepare(
      `SELECT DISTINCT cm2.user_id
       FROM conversation_members cm1
       INNER JOIN conversation_members cm2 ON cm1.conversation_id = cm2.conversation_id
       WHERE cm1.user_id = ? AND cm2.user_id != ?`,
    )
    .all(userId, userId) as Array<{ user_id: string }>;

  const peerIds = peers.map((p) => p.user_id);
  if (peerIds.length === 0) return;

  // Respect user's online/last_seen visibility setting
  const settings = db
    .prepare('SELECT online_visibility, last_seen_visibility FROM user_settings WHERE user_id = ?')
    .get(userId) as { online_visibility: string; last_seen_visibility: string } | undefined;

  if (settings?.online_visibility === 'nobody') return;

  emitToUsers(peerIds, 'presence.updated', {
    userId,
    isOnline: settings?.online_visibility === 'everyone' ? isOnline : false,
    lastSeenAt: settings?.last_seen_visibility === 'nobody' ? null : lastSeenAt,
  });
}

function setUserOnlineState(userId: string, isOnline: boolean): void {
  const db = getDb();
  const nowIso = new Date().toISOString();
  db.prepare('UPDATE user_profiles SET is_online = ?, last_seen_at = ?, updated_at = ? WHERE user_id = ?').run(
    isOnline ? 1 : 0,
    nowIso,
    nowIso,
    userId,
  );
  void setUserPresenceRedis(userId, isOnline);
  broadcastPresence(userId, isOnline, nowIso);
}

export function setupWebSocketServer(httpServer: {
  on: (event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void) => void;
}): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  registerWsHub(
    (userIds: string[], envelope: WsEnvelope, excludeSessionId?: string) => {
      const serialized = JSON.stringify(envelope);
      for (const uid of userIds) {
        const set = userSockets.get(uid);
        if (!set) continue;
        for (const client of set) {
          if (excludeSessionId && client.user.sessionId === excludeSessionId) {
            continue;
          }
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(serialized);
          }
        }
      }
    },
    () => totalConnections,
  );

  httpServer.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (reqUrl.pathname !== '/ws') {
      // Allow Vite HMR or other upgrade paths if any exist; otherwise destroy
      return;
    }

    const queryToken = reqUrl.searchParams.get('token');
    const cookies = parseCookies(req.headers.cookie);
    const token = queryToken || cookies[SESSION_COOKIE_NAME];

    authenticateSessionTokenAsync(token)
      .then((user) => {
        if (socket.destroyed) return;
        if (!user) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req, user);
        });
      })
      .catch(() => {
        if (!socket.destroyed) {
          socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
          socket.destroy();
        }
      });
  });

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage, user: AuthenticatedUser) => {
    const conn: ClientConn = {
      ws,
      user,
      lastHeartbeatAt: Date.now(),
    };

    let set = userSockets.get(user.id);
    if (!set) {
      set = new Set();
      userSockets.set(user.id, set);
    }
    const wasOffline = set.size === 0;
    set.add(conn);
    totalConnections += 1;

    if (wasOffline) {
      setUserOnlineState(user.id, true);
    }

    // Update device activity
    if (user.deviceId) {
      getDb()
        .prepare('UPDATE devices SET last_active_at = ? WHERE id = ?')
        .run(new Date().toISOString(), user.deviceId);
    }

    ws.send(
      JSON.stringify({
        v: 1,
        type: 'connection.authenticated',
        payload: {
          userId: user.id,
          sessionId: user.sessionId,
          deviceId: user.deviceId,
        },
        timestamp: new Date().toISOString(),
      } satisfies WsEnvelope),
    );

    ws.on('message', async (raw) => {
      conn.lastHeartbeatAt = Date.now();
      let parsed: { type?: string; payload?: Record<string, unknown>; requestId?: string };
      try {
        parsed = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      const type = parsed.type;
      const payload = parsed.payload ?? {};

      try {
        if (type === 'ping' || type === 'presence.heartbeat') {
          void setUserPresenceRedis(user.id, true);
          ws.send(
            JSON.stringify({
              v: 1,
              type: 'presence.updated',
              payload: { ack: true, serverTime: new Date().toISOString() },
              timestamp: new Date().toISOString(),
            }),
          );
          return;
        }

        if (type === 'message.send') {
          const rl = await checkWsMessageRateLimit(user.id);
          if (!rl.success) {
            ws.send(
              JSON.stringify({
                v: 1,
                type: 'error',
                requestId: parsed.requestId,
                payload: { message: 'Message rate limit exceeded. Please slow down.' },
                timestamp: new Date().toISOString(),
              }),
            );
            return;
          }

          const conversationId = String(payload.conversationId ?? '');
          const clientMessageId = String(payload.clientMessageId ?? '');
          const msgType = String(payload.type ?? 'text');
          const content = String(payload.content ?? '');
          const result = await sendMessageWithIdempotency({
            conversationId,
            senderId: user.id,
            clientMessageId,
            type: msgType,
            content,
            metadata: (payload.metadata as Record<string, unknown>) ?? {},
            replyToId: payload.replyToId ? String(payload.replyToId) : null,
            forwardedFromId: payload.forwardedFromId ? String(payload.forwardedFromId) : null,
            isViewOnce: Boolean(payload.isViewOnce),
            scheduledAt: payload.scheduledAt ? String(payload.scheduledAt) : null,
            attachmentIds: Array.isArray(payload.attachmentIds)
              ? payload.attachmentIds.map(String)
              : undefined,
          });
          ws.send(
            JSON.stringify({
              v: 1,
              type: 'message.created',
              requestId: parsed.requestId,
              payload: result.message,
              timestamp: new Date().toISOString(),
            }),
          );
          return;
        }

        if (type === 'message.delivered') {
          const messageId = String(payload.messageId ?? '');
          if (messageId) acknowledgeDelivery(messageId, user.id);
          return;
        }

        if (type === 'message.read') {
          const conversationId = String(payload.conversationId ?? '');
          const upToSeq = payload.upToSeq !== undefined ? Number(payload.upToSeq) : undefined;
          if (conversationId) markConversationRead(conversationId, user.id, upToSeq);
          return;
        }

        if (type === 'message.reaction') {
          const messageId = String(payload.messageId ?? '');
          const emoji = String(payload.emoji ?? '');
          if (messageId && emoji) toggleReaction(messageId, user.id, emoji);
          return;
        }

        if (
          type === 'typing.started' ||
          type === 'typing.stopped' ||
          type === 'recording.started' ||
          type === 'recording.stopped'
        ) {
          const rl = await checkWsTypingRateLimit(user.id);
          if (!rl.success) return;

          const conversationId = String(payload.conversationId ?? '');
          if (!conversationId) return;
          assertConversationMember(conversationId, user.id);
          void setTypingIndicatorRedis({
            conversationId,
            userId: user.id,
            username: user.username,
            activity: type.startsWith('recording') ? 'recording' : 'typing',
            active: type.endsWith('.started'),
          });
          const memberIds = getConversationMemberIds(conversationId).filter((id) => id !== user.id);
          emitToUsers(memberIds, type, {
            conversationId,
            userId: user.id,
            username: user.username,
          });
          return;
        }

        if (
          type === 'call.initiated' ||
          type === 'call.accepted' ||
          type === 'call.rejected' ||
          type === 'call.ended' ||
          type === 'call.signal'
        ) {
          const targetUserId = payload.targetUserId ? String(payload.targetUserId) : null;
          const conversationId = payload.conversationId ? String(payload.conversationId) : null;
          let recipients: string[] = [];

          if (conversationId) {
            assertConversationMember(conversationId, user.id);
            recipients = getConversationMemberIds(conversationId).filter((id) => id !== user.id);
          } else if (targetUserId) {
            recipients = [targetUserId];
          }

          if (recipients.length > 0) {
            emitToUsers(recipients, type, {
              ...payload,
              fromUserId: user.id,
              fromUsername: user.username,
            });
          }
          return;
        }
      } catch (err) {
        ws.send(
          JSON.stringify({
            v: 1,
            type: 'error',
            requestId: parsed.requestId,
            payload: { message: err instanceof Error ? err.message : 'WebSocket action failed' },
            timestamp: new Date().toISOString(),
          }),
        );
      }
    });

    ws.on('close', () => {
      totalConnections = Math.max(0, totalConnections - 1);
      const sockets = userSockets.get(user.id);
      if (sockets) {
        sockets.delete(conn);
        if (sockets.size === 0) {
          userSockets.delete(user.id);
          setUserOnlineState(user.id, false);
        }
      }
    });
  });

  // Stale presence & heartbeat cleanup every 30s
  const interval = setInterval(() => {
    const cutoff = Date.now() - 75_000;
    for (const [uid, sockets] of userSockets.entries()) {
      for (const conn of sockets) {
        if (conn.lastHeartbeatAt < cutoff) {
          conn.ws.terminate();
          sockets.delete(conn);
          totalConnections = Math.max(0, totalConnections - 1);
        }
      }
      if (sockets.size === 0) {
        userSockets.delete(uid);
        setUserOnlineState(uid, false);
      }
    }
  }, 30_000);
  interval.unref();

  return wss;
}
