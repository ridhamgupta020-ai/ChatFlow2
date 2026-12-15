import React, { useEffect, useState } from 'react';
import { Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Video } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useChatStore } from '../store/useChatStore';
import type { CallRecord } from '../types/chatflow';
import { Avatar } from './Avatar';

export const CallsView: React.FC<{
  onStartDirectCall: (userId: string, callType: 'voice' | 'video') => void;
}> = ({ onStartDirectCall }) => {
  const user = useChatStore((s) => s.user);
  const [calls, setCalls] = useState<CallRecord[]>([]);
  const [loading, setLoading] = useState(true);

  const pushToast = useChatStore((s) => s.pushToast);

  useEffect(() => {
    let cancelled = false;
    void apiFetch<{ calls: CallRecord[] }>('/api/v1/calls')
      .then((res) => {
        if (!cancelled) setCalls(res.calls);
      })
      .catch((err) => {
        if (!cancelled) {
          pushToast({
            title: 'Could not load calls',
            body: err instanceof Error ? err.message : 'Unable to fetch call history',
            tone: 'error',
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pushToast]);

  return (
    <div className="flex-1 overflow-y-auto bg-white dark:bg-[#101010] p-6">
      <div className="mx-auto max-w-3xl">
        <h2 className="font-display text-xl font-bold">Call History</h2>
        <p className="mt-1 text-xs text-neutral-500">Recent voice and video calls across your devices.</p>

        {loading ? (
          <p className="mt-8 text-sm text-neutral-500">Loading call history...</p>
        ) : calls.length === 0 ? (
          <div className="mt-10 rounded-xl border border-neutral-200 dark:border-neutral-800 p-8 text-center">
            <p className="text-sm font-medium">No calls yet</p>
            <p className="mt-1 text-xs text-neutral-500">
              Open any direct conversation and click the phone or video icon to place a WebRTC call.
            </p>
          </div>
        ) : (
          <div className="mt-6 divide-y divide-neutral-200 dark:divide-neutral-800 border-t border-b border-neutral-200 dark:border-neutral-800">
            {calls.map((c) => {
              const isOutgoing = c.callerId === user?.id;
              const peer = isOutgoing
                ? c.participants.find((p) => p.user && p.user.id !== user?.id)?.user
                : c.caller;

              return (
                <div key={c.id} className="flex items-center justify-between py-3.5 gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <Avatar src={peer?.avatarUrl} name={peer?.displayName || 'Participant'} size="md" />
                    <div className="min-w-0">
                      <div className="font-medium text-sm truncate">
                        {peer?.displayName || 'Call Participant'}
                      </div>
                      <div className="flex items-center gap-2 text-xs text-neutral-500">
                        {c.status === 'missed' || c.status === 'rejected' ? (
                          <PhoneMissed className="h-3.5 w-3.5 text-red-500" />
                        ) : isOutgoing ? (
                          <PhoneOutgoing className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <PhoneIncoming className="h-3.5 w-3.5 text-[#FF6B35]" />
                        )}
                        <span className="capitalize">{c.status}</span>
                        <span>·</span>
                        <span className="font-mono tabular-nums">
                          {new Date(c.startedAt).toLocaleString()}
                        </span>
                        {c.durationSeconds > 0 && (
                          <>
                            <span>·</span>
                            <span className="font-mono tabular-nums">{c.durationSeconds}s</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>

                  {peer && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onStartDirectCall(peer.id, 'voice')}
                        className="flex h-9 w-9 items-center justify-center rounded-lg border border-neutral-200 dark:border-neutral-800 hover:border-[#FF6B35] text-neutral-600 dark:text-neutral-300"
                      >
                        <Phone className="h-4 w-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onStartDirectCall(peer.id, 'video')}
                        className="flex h-9 w-9 items-center justify-center rounded-lg border border-neutral-200 dark:border-neutral-800 hover:border-[#FF6B35] text-neutral-600 dark:text-neutral-300"
                      >
                        <Video className="h-4 w-4" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
