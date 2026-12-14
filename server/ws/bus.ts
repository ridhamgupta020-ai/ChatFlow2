export type WsEventType =
  | 'connection.authenticated'
  | 'message.send'
  | 'message.created'
  | 'message.updated'
  | 'message.deleted'
  | 'message.delivered'
  | 'message.read'
  | 'message.reaction'
  | 'typing.started'
  | 'typing.stopped'
  | 'recording.started'
  | 'recording.stopped'
  | 'presence.updated'
  | 'conversation.updated'
  | 'group.updated'
  | 'call.initiated'
  | 'call.accepted'
  | 'call.rejected'
  | 'call.ended'
  | 'call.signal'
  | 'notification.created'
  | 'status.created';

export interface WsEnvelope<T = unknown> {
  v: 1;
  type: WsEventType;
  payload: T;
  timestamp: string;
}

type UserBroadcaster = (userIds: string[], envelope: WsEnvelope, excludeSessionId?: string) => void;
type OnlineCounter = () => number;

let userBroadcaster: UserBroadcaster = () => {};
let onlineCounter: OnlineCounter = () => 0;

export function registerWsHub(broadcaster: UserBroadcaster, counter: OnlineCounter): void {
  userBroadcaster = broadcaster;
  onlineCounter = counter;
}

export function emitToUsers(userIds: string[], type: WsEventType, payload: unknown, excludeSessionId?: string): void {
  if (userIds.length === 0) return;
  userBroadcaster(userIds, {
    v: 1,
    type,
    payload,
    timestamp: new Date().toISOString(),
  }, excludeSessionId);
}

export function getActiveWsConnectionCount(): number {
  return onlineCounter();
}
