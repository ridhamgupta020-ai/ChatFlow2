import React, { useEffect, useState } from 'react';
import {
  Archive,
  BellOff,
  Copy,
  Crown,
  Download,
  Flag,
  Link2,
  Lock,
  LogOut,
  Pin,
  ShieldAlert,
  Timer,
  UserPlus,
  X,
} from 'lucide-react';
import { apiFetch, getInMemoryToken } from '../lib/api';
import { useChatStore } from '../store/useChatStore';
import type { ConversationSummary, PublicUser } from '../types/chatflow';
import { Avatar } from './Avatar';

interface GroupDetails {
  group: {
    conversationId: string;
    ownerId: string;
    announcementsOnly: boolean;
    requireAdminApproval: boolean;
  };
  members: Array<{ user: PublicUser | null; role: string; joinedAt: string }>;
  invites: Array<{ id: string; inviteCode: string; createdAt: string }>;
  joinRequests: Array<{ id: string; user: PublicUser | null; status: string; createdAt: string }>;
}

interface MediaRow {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  url: string;
}

export const RightInfoPanel: React.FC<{
  conversation: ConversationSummary;
  onClose: () => void;
}> = ({ conversation, onClose }) => {
  const { user, upsertConversation, pushToast } = useChatStore();
  const [media, setMedia] = useState<MediaRow[]>([]);
  const [groupDetails, setGroupDetails] = useState<GroupDetails | null>(null);
  const [lockPinInput, setLockPinInput] = useState('');
  const [showLockInput, setShowLockInput] = useState(false);
  const [addMemberQuery, setAddMemberQuery] = useState('');
  const [addCandidates, setAddCandidates] = useState<PublicUser[]>([]);

  const isGroupAdmin = conversation.myRole === 'owner' || conversation.myRole === 'admin';

  const loadData = async () => {
    try {
      const mRes = await apiFetch<{ media: MediaRow[] }>(`/api/v1/conversations/${conversation.id}/media`);
      setMedia(mRes.media);
    } catch {
      setMedia([]);
    }
    if (conversation.type === 'group') {
      try {
        const gRes = await apiFetch<GroupDetails>(`/api/v1/groups/${conversation.id}/details`);
        setGroupDetails(gRes);
      } catch {
        setGroupDetails(null);
      }
    } else {
      setGroupDetails(null);
    }
  };

  useEffect(() => {
    void loadData();
  }, [conversation.id]);

  const updatePref = async (patch: Record<string, unknown>) => {
    try {
      const res = await apiFetch<{ conversation: ConversationSummary }>(
        `/api/v1/conversations/${conversation.id}/preferences`,
        { method: 'PATCH', body: JSON.stringify(patch) },
      );
      upsertConversation(res.conversation);
    } catch (err) {
      pushToast({ title: 'Update failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  const handleExport = async (format: 'txt' | 'json') => {
    try {
      const token = getInMemoryToken();
      const res = await fetch(`/api/v1/conversations/${conversation.id}/export?format=${format}`, {
        credentials: 'include',
        headers: {
          'X-Requested-With': 'ChatFlow',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (!res.ok) {
        throw new Error(`Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chatflow-${conversation.title.replace(/\s+/g, '_')}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      pushToast({ title: 'Export failed', body: err instanceof Error ? err.message : 'Unable to export conversation', tone: 'error' });
    }
  };

  return (
    <aside
      aria-label="Conversation details"
      className="h-full w-full md:w-[320px] lg:w-[340px] shrink-0 overflow-y-auto border-l border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#101010] p-4"
    >
      <div className="flex items-center justify-between pb-3 border-b border-neutral-200 dark:border-neutral-800">
        <h3 className="font-display text-sm font-semibold">Conversation Info</h3>
        <button type="button" onClick={onClose} aria-label="Close info panel" className="text-neutral-400 hover:text-neutral-600">
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Header profile */}
      <div className="py-5 flex flex-col items-center text-center border-b border-neutral-200 dark:border-neutral-800">
        <Avatar src={conversation.avatarUrl} name={conversation.title} size="xl" isOnline={Boolean(conversation.peer?.isOnline)} />
        <h4 className="mt-3 font-display text-base font-bold">{conversation.title}</h4>
        {conversation.peer && (
          <p className="text-xs text-neutral-500">@{conversation.peer.username}</p>
        )}
        {(conversation.peer?.about || conversation.description) && (
          <p className="mt-2 text-xs text-neutral-600 dark:text-neutral-400 max-w-[240px]">
            {conversation.peer?.about || conversation.description}
          </p>
        )}
      </div>

      {/* Preferences & Actions */}
      <div className="py-4 space-y-2 border-b border-neutral-200 dark:border-neutral-800 text-xs">
        <button
          type="button"
          onClick={() => void updatePref({ isPinned: !conversation.isPinned })}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 hover:bg-neutral-100 dark:hover:bg-[#181818]"
        >
          <span className="flex items-center gap-2.5">
            <Pin className="h-4 w-4 text-[#FF6B35]" />
            <span>{conversation.isPinned ? 'Unpin conversation' : 'Pin conversation'}</span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => void updatePref({ isMuted: !conversation.isMuted })}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 hover:bg-neutral-100 dark:hover:bg-[#181818]"
        >
          <span className="flex items-center gap-2.5">
            <BellOff className="h-4 w-4 text-[#FF6B35]" />
            <span>{conversation.isMuted ? 'Unmute notifications' : 'Mute notifications'}</span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => void updatePref({ isArchived: !conversation.isArchived })}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 hover:bg-neutral-100 dark:hover:bg-[#181818]"
        >
          <span className="flex items-center gap-2.5">
            <Archive className="h-4 w-4 text-[#FF6B35]" />
            <span>{conversation.isArchived ? 'Unarchive conversation' : 'Archive conversation'}</span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            if (conversation.isLocked) {
              void updatePref({ lockPin: null });
            } else {
              setShowLockInput((v) => !v);
            }
          }}
          className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 hover:bg-neutral-100 dark:hover:bg-[#181818]"
        >
          <span className="flex items-center gap-2.5">
            <Lock className="h-4 w-4 text-[#FF6B35]" />
            <span>{conversation.isLocked ? 'Remove conversation lock' : 'Lock conversation with PIN'}</span>
          </span>
        </button>

        {showLockInput && !conversation.isLocked && (
          <div className="flex gap-1.5 px-2.5">
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={lockPinInput}
              onChange={(e) => setLockPinInput(e.target.value)}
              placeholder="4-6 digit PIN"
              className="flex-1 rounded border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-[#181818] px-2 py-1 font-mono text-xs"
            />
            <button
              type="button"
              onClick={async () => {
                await updatePref({ lockPin: lockPinInput });
                setShowLockInput(false);
                setLockPinInput('');
              }}
              className="rounded bg-[#FF6B35] px-2.5 py-1 text-white font-medium"
            >
              Lock
            </button>
          </div>
        )}

        <div className="flex items-center justify-between px-2.5 py-2">
          <span className="flex items-center gap-2.5">
            <Timer className="h-4 w-4 text-[#FF6B35]" />
            <span>Disappearing messages</span>
          </span>
          <select
            value={conversation.disappearingSeconds}
            onChange={async (e) => {
              try {
                await apiFetch(`/api/v1/conversations/${conversation.id}/disappearing`, {
                  method: 'PATCH',
                  body: JSON.stringify({ seconds: Number(e.target.value) }),
                });
                void loadData();
              } catch (err) {
                pushToast({ title: 'Update failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
              }
            }}
            className="rounded border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#181818] px-2 py-1 text-xs"
          >
            <option value={0}>Off</option>
            <option value={86400}>24 hours</option>
            <option value={604800}>7 days</option>
            <option value={7776000}>90 days</option>
          </select>
        </div>

        <div className="flex items-center justify-between px-2.5 py-2">
          <span className="flex items-center gap-2.5">
            <Download className="h-4 w-4 text-[#FF6B35]" />
            <span>Export history</span>
          </span>
          <div className="flex gap-1">
            <button
              type="button"
              onClick={() => void handleExport('txt')}
              className="rounded border border-neutral-200 dark:border-neutral-700 px-2 py-0.5 hover:border-[#FF6B35]"
            >
              TXT
            </button>
            <button
              type="button"
              onClick={() => void handleExport('json')}
              className="rounded border border-neutral-200 dark:border-neutral-700 px-2 py-0.5 hover:border-[#FF6B35]"
            >
              JSON
            </button>
          </div>
        </div>
      </div>

      {/* Media Gallery */}
      <div className="py-4 border-b border-neutral-200 dark:border-neutral-800">
        <div className="text-xs font-semibold text-neutral-500 mb-2">
          Shared Media & Files ({media.length})
        </div>
        {media.length === 0 ? (
          <p className="text-xs text-neutral-500">No shared media yet.</p>
        ) : (
          <div className="grid grid-cols-3 gap-1.5">
            {media.slice(0, 9).map((m) =>
              m.mimeType.startsWith('image/') ? (
                <a key={m.id} href={m.url} target="_blank" rel="noreferrer">
                  <img src={m.url} alt={m.originalName} className="h-20 w-full rounded object-cover" />
                </a>
              ) : (
                <a
                  key={m.id}
                  href={m.url}
                  download={m.originalName}
                  className="flex h-20 items-center justify-center rounded border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-1 text-[10px] text-center break-all"
                >
                  {m.originalName}
                </a>
              ),
            )}
          </div>
        )}
      </div>

      {/* Group Management */}
      {groupDetails && (
        <div className="py-4 space-y-3 border-b border-neutral-200 dark:border-neutral-800 text-xs">
          <div className="font-semibold text-neutral-500">
            Participants ({groupDetails.members.length})
          </div>

          {isGroupAdmin && (
            <div className="space-y-2 rounded-lg border border-neutral-200 dark:border-neutral-800 p-2.5">
              <label className="flex items-center justify-between">
                <span>Announcements only</span>
                <input
                  type="checkbox"
                  checked={groupDetails.group.announcementsOnly}
                  onChange={async (e) => {
                    try {
                      await apiFetch(`/api/v1/groups/${conversation.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ announcementsOnly: e.target.checked }),
                      });
                      void loadData();
                    } catch (err) {
                      pushToast({ title: 'Update failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                    }
                  }}
                  className="accent-[#FF6B35]"
                />
              </label>
              <label className="flex items-center justify-between">
                <span>Require admin approval</span>
                <input
                  type="checkbox"
                  checked={groupDetails.group.requireAdminApproval}
                  onChange={async (e) => {
                    try {
                      await apiFetch(`/api/v1/groups/${conversation.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ requireAdminApproval: e.target.checked }),
                      });
                      void loadData();
                    } catch (err) {
                      pushToast({ title: 'Update failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                    }
                  }}
                  className="accent-[#FF6B35]"
                />
              </label>

              {/* Invite Link */}
              <div className="pt-1 border-t border-neutral-200 dark:border-neutral-800">
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await apiFetch(`/api/v1/groups/${conversation.id}/invites`, { method: 'POST' });
                      void loadData();
                    } catch (err) {
                      pushToast({ title: 'Invite error', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                    }
                  }}
                  className="flex items-center gap-1.5 text-[#FF6B35] font-medium"
                >
                  <Link2 className="h-3.5 w-3.5" /> Generate Invite Code
                </button>
                {groupDetails.invites.map((inv) => (
                  <div key={inv.id} className="mt-1.5 flex items-center justify-between gap-1 font-mono text-[10px]">
                    <span className="truncate">{inv.inviteCode}</span>
                    <div className="flex gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(inv.inviteCode);
                          pushToast({ title: 'Invite code copied', body: inv.inviteCode, tone: 'info' });
                        }}
                        className="text-neutral-500 hover:text-[#FF6B35]"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await apiFetch(`/api/v1/groups/${conversation.id}/invites/${inv.id}/revoke`, {
                              method: 'POST',
                            });
                            void loadData();
                          } catch (err) {
                            pushToast({ title: 'Revoke failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                          }
                        }}
                        className="text-red-500"
                      >
                        Revoke
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              {/* Add Participant */}
              <div className="pt-1 border-t border-neutral-200 dark:border-neutral-800">
                <input
                  type="text"
                  value={addMemberQuery}
                  onChange={async (e) => {
                    setAddMemberQuery(e.target.value);
                    if (!e.target.value.trim()) {
                      setAddCandidates([]);
                      return;
                    }
                    try {
                      const res = await apiFetch<{ users: PublicUser[] }>(
                        `/api/v1/users/search?q=${encodeURIComponent(e.target.value)}`,
                      );
                      setAddCandidates(res.users);
                    } catch {
                      setAddCandidates([]);
                    }
                  }}
                  placeholder="Add member by username..."
                  className="w-full rounded border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-2 py-1"
                />
                {addCandidates.map((u) => (
                  <button
                    key={u.id}
                    type="button"
                    onClick={async () => {
                      try {
                        await apiFetch(`/api/v1/groups/${conversation.id}/members`, {
                          method: 'POST',
                          body: JSON.stringify({ userId: u.id }),
                        });
                        setAddMemberQuery('');
                        setAddCandidates([]);
                        void loadData();
                      } catch (err) {
                        pushToast({
                          title: 'Cannot add user',
                          body: err instanceof Error ? err.message : 'Privacy restricted',
                          tone: 'error',
                        });
                      }
                    }}
                    className="mt-1 flex w-full items-center justify-between rounded p-1 hover:bg-neutral-100 dark:hover:bg-[#101010]"
                  >
                    <span>@{u.username}</span>
                    <UserPlus className="h-3.5 w-3.5 text-[#FF6B35]" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Pending Join Requests */}
          {isGroupAdmin && groupDetails.joinRequests.length > 0 && (
            <div className="space-y-1.5">
              <div className="font-semibold text-amber-500">Join Requests</div>
              {groupDetails.joinRequests.map((jr) => (
                <div key={jr.id} className="flex items-center justify-between rounded border border-neutral-200 dark:border-neutral-800 p-2">
                  <span>@{jr.user?.username}</span>
                  <div className="flex gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch(`/api/v1/groups/${conversation.id}/join-requests/${jr.id}`, {
                            method: 'POST',
                            body: JSON.stringify({ decision: 'approved' }),
                          });
                          void loadData();
                        } catch (err) {
                          pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                        }
                      }}
                      className="text-emerald-600 font-medium"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch(`/api/v1/groups/${conversation.id}/join-requests/${jr.id}`, {
                            method: 'POST',
                            body: JSON.stringify({ decision: 'rejected' }),
                          });
                          void loadData();
                        } catch (err) {
                          pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                        }
                      }}
                      className="text-red-500"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Member List */}
          <div className="space-y-1.5">
            {groupDetails.members.map((m) => (
              <div key={m.user?.id ?? m.joinedAt} className="flex items-center justify-between py-1">
                <div className="flex items-center gap-2 min-w-0">
                  <Avatar src={m.user?.avatarUrl} name={m.user?.displayName || 'User'} size="xs" />
                  <div className="min-w-0">
                    <div className="truncate font-medium">{m.user?.displayName}</div>
                    <div className="text-[10px] text-neutral-500">{m.role}</div>
                  </div>
                </div>
                {isGroupAdmin && m.user && m.user.id !== user?.id && m.role !== 'owner' && (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch(`/api/v1/groups/${conversation.id}/members/${m.user!.id}/role`, {
                            method: 'PATCH',
                            body: JSON.stringify({ role: m.role === 'admin' ? 'member' : 'admin' }),
                          });
                          void loadData();
                        } catch (err) {
                          pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                        }
                      }}
                      className="text-[11px] text-[#FF6B35]"
                    >
                      {m.role === 'admin' ? 'Demote' : 'Make Admin'}
                    </button>
                    {conversation.myRole === 'owner' && (
                      <button
                        type="button"
                        title="Transfer Ownership"
                        onClick={async () => {
                          try {
                            await apiFetch(`/api/v1/groups/${conversation.id}/transfer-ownership`, {
                              method: 'POST',
                              body: JSON.stringify({ newOwnerId: m.user!.id }),
                            });
                            void loadData();
                          } catch (err) {
                            pushToast({ title: 'Transfer failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                          }
                        }}
                        className="text-amber-500"
                      >
                        <Crown className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch(`/api/v1/groups/${conversation.id}/members/${m.user!.id}`, {
                            method: 'DELETE',
                          });
                          void loadData();
                        } catch (err) {
                          pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                        }
                      }}
                      className="text-red-500 text-[11px]"
                    >
                      Remove
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          {conversation.myRole !== 'owner' && (
            <button
              type="button"
              onClick={async () => {
                try {
                  await apiFetch(`/api/v1/groups/${conversation.id}/members/${user?.id}`, {
                    method: 'DELETE',
                  });
                  onClose();
                } catch (err) {
                  pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
                }
              }}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-red-300 dark:border-red-900 py-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
            >
              <LogOut className="h-3.5 w-3.5" /> Leave Group
            </button>
          )}
        </div>
      )}

      {/* Safety: Contacts, Block & Report */}
      {conversation.peer && (
        <div className="py-4 space-y-2 text-xs">
          <button
            type="button"
            onClick={async () => {
              try {
                if (conversation.peer!.isContact) {
                  await apiFetch(`/api/v1/contacts/${conversation.peer!.id}`, { method: 'DELETE' });
                  pushToast({ title: 'Removed contact', body: conversation.peer!.displayName, tone: 'info' });
                } else {
                  await apiFetch('/api/v1/contacts', {
                    method: 'POST',
                    body: JSON.stringify({ userId: conversation.peer!.id }),
                  });
                  pushToast({ title: 'Added to contacts', body: conversation.peer!.displayName, tone: 'success' });
                }
              } catch (err) {
                pushToast({ title: 'Contact update failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
              }
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 hover:bg-neutral-100 dark:hover:bg-[#181818]"
          >
            <UserPlus className="h-4 w-4 text-[#FF6B35]" />
            <span>{conversation.peer.isContact ? 'Remove from Contacts' : 'Save to Contacts'}</span>
          </button>

          <button
            type="button"
            onClick={async () => {
              try {
                const isBlocked = conversation.peer!.isBlockedByMe;
                await apiFetch(`/api/v1/users/${conversation.peer!.id}/block`, {
                  method: isBlocked ? 'DELETE' : 'POST',
                });
                pushToast({
                  title: isBlocked ? 'User unblocked' : 'User blocked',
                  body: conversation.peer!.displayName,
                  tone: 'info',
                });
              } catch (err) {
                pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
              }
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
          >
            <ShieldAlert className="h-4 w-4" />
            <span>{conversation.peer.isBlockedByMe ? 'Unblock User' : 'Block User'}</span>
          </button>

          <button
            type="button"
            onClick={async () => {
              try {
                await apiFetch('/api/v1/reports', {
                  method: 'POST',
                  body: JSON.stringify({
                    targetUserId: conversation.peer!.id,
                    targetConversationId: conversation.id,
                    category: 'abuse_or_spam',
                    details: 'Reported from conversation panel',
                  }),
                });
                pushToast({ title: 'Report submitted', body: 'Moderation team will review this report.', tone: 'success' });
              } catch (err) {
                pushToast({ title: 'Report failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
              }
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30"
          >
            <Flag className="h-4 w-4" />
            <span>Report User</span>
          </button>
        </div>
      )}
    </aside>
  );
};
