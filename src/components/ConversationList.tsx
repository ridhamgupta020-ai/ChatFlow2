import React, { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Archive,
  Bookmark,
  Check,
  CheckCheck,
  Lock,
  MessageSquarePlus,
  Pin,
  Search,
  Users,
  VolumeX,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useChatStore } from '../store/useChatStore';
import type { ConversationSummary, MessageItem, PublicUser } from '../types/chatflow';
import { Avatar } from './Avatar';

function formatListTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

interface ConversationListProps {
  archivedOnly?: boolean;
  onSelectConversation: (convId: string) => void;
}

export const ConversationList: React.FC<ConversationListProps> = ({
  archivedOnly = false,
  onSelectConversation,
}) => {
  const {
    user,
    conversations,
    selectedConversationId,
    typingUsersByConv,
    recordingUsersByConv,
    upsertConversation,
    setJumpToMessageId,
    setActiveNav,
    pushToast,
  } = useChatStore();

  const [searchQuery, setSearchQuery] = useState('');
  const [folder, setFolder] = useState<'all' | 'unread' | 'groups' | 'channels' | 'personal'>('all');
  const [showNewModal, setShowNewModal] = useState<'direct' | 'group' | null>(null);
  const [showGlobalSearch, setShowGlobalSearch] = useState(false);

  // User discovery & group creation state
  const [userQuery, setUserQuery] = useState('');
  const [foundUsers, setFoundUsers] = useState<PublicUser[]>([]);
  const [searchingUsers, setSearchingUsers] = useState(false);
  const [groupName, setGroupName] = useState('');
  const [groupDesc, setGroupDesc] = useState('');
  const [selectedGroupMembers, setSelectedGroupMembers] = useState<string[]>([]);
  const [inviteCodeInput, setInviteCodeInput] = useState('');

  // Global search state
  const [globalQ, setGlobalQ] = useState('');
  const [globalType, setGlobalType] = useState<string>('');
  const [globalResults, setGlobalResults] = useState<MessageItem[]>([]);
  const [globalSearching, setGlobalSearching] = useState(false);

  const parentRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return conversations.filter((c) => {
      if (archivedOnly ? !c.isArchived : c.isArchived) return false;
      if (folder === 'unread' && c.unreadCount === 0) return false;
      if (folder === 'groups' && c.type !== 'group') return false;
      if (folder === 'channels' && c.type !== 'channel' && c.type !== 'community_announcement') return false;
      if (folder === 'personal' && c.type !== 'self') return false;
      if (q) {
        const hay = `${c.title} ${c.peer?.username ?? ''} ${c.lastMessage?.content ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [conversations, archivedOnly, folder, searchQuery]);

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 74,
    overscan: 8,
  });

  const handleDiscoverUsers = async (q: string) => {
    setUserQuery(q);
    setSearchingUsers(true);
    try {
      const res = await apiFetch<{ users: PublicUser[] }>(`/api/v1/users/search?q=${encodeURIComponent(q)}`);
      setFoundUsers(res.users);
    } catch {
      setFoundUsers([]);
    } finally {
      setSearchingUsers(false);
    }
  };

  const startDirectChat = async (targetUserId: string) => {
    try {
      const res = await apiFetch<{ conversation: ConversationSummary }>('/api/v1/conversations/direct', {
        method: 'POST',
        body: JSON.stringify({ targetUserId }),
      });
      upsertConversation(res.conversation);
      setShowNewModal(null);
      setActiveNav('chats');
      onSelectConversation(res.conversation.id);
    } catch (err) {
      pushToast({
        title: 'Cannot start chat',
        body: err instanceof Error ? err.message : 'Request failed',
        tone: 'error',
      });
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;
    try {
      const res = await apiFetch<{ conversation: ConversationSummary; skippedPrivacyCount: number }>(
        '/api/v1/groups',
        {
          method: 'POST',
          body: JSON.stringify({
            name: groupName.trim(),
            description: groupDesc.trim(),
            memberIds: selectedGroupMembers,
          }),
        },
      );
      upsertConversation(res.conversation);
      setShowNewModal(null);
      setGroupName('');
      setGroupDesc('');
      setSelectedGroupMembers([]);
      onSelectConversation(res.conversation.id);
      if (res.skippedPrivacyCount > 0) {
        pushToast({
          title: 'Group created',
          body: `${res.skippedPrivacyCount} user(s) were omitted due to their group privacy settings.`,
          tone: 'info',
        });
      }
    } catch (err) {
      pushToast({
        title: 'Group creation failed',
        body: err instanceof Error ? err.message : 'Error creating group',
        tone: 'error',
      });
    }
  };

  const handleJoinViaInvite = async () => {
    if (!inviteCodeInput.trim()) return;
    try {
      const res = await apiFetch<{ status: string; conversation?: ConversationSummary }>(
        `/api/v1/groups/join/${encodeURIComponent(inviteCodeInput.trim())}`,
        { method: 'POST' },
      );
      if (res.conversation) {
        upsertConversation(res.conversation);
        setShowNewModal(null);
        setInviteCodeInput('');
        onSelectConversation(res.conversation.id);
      } else {
        pushToast({ title: 'Join request sent', body: 'Waiting for group admin approval.', tone: 'info' });
        setShowNewModal(null);
      }
    } catch (err) {
      pushToast({
        title: 'Invalid invite',
        body: err instanceof Error ? err.message : 'Could not join group',
        tone: 'error',
      });
    }
  };

  const runGlobalSearch = async (q: string, type: string) => {
    setGlobalQ(q);
    setGlobalType(type);
    if (!q.trim() && !type) {
      setGlobalResults([]);
      return;
    }
    setGlobalSearching(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set('q', q.trim());
      if (type) params.set('type', type);
      const res = await apiFetch<{ results: MessageItem[] }>(`/api/v1/search?${params.toString()}`);
      setGlobalResults(res.results);
    } catch {
      setGlobalResults([]);
    } finally {
      setGlobalSearching(false);
    }
  };

  return (
    <aside
      aria-label="Conversations"
      className="flex h-full w-full md:w-[340px] lg:w-[370px] shrink-0 flex-col border-r border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#101010]"
    >
      {/* Panel Header */}
      <div className="flex items-center justify-between px-4 pt-4 pb-3">
        <h2 className="font-display text-lg font-bold tracking-tight text-neutral-900 dark:text-neutral-100 flex items-center gap-2">
          {archivedOnly ? (
            <>
              <Archive className="h-4 w-4 text-[#FF6B35]" />
              <span>Archived</span>
            </>
          ) : (
            <span>Chats</span>
          )}
        </h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Global message & media search"
            aria-label="Global search"
            onClick={() => setShowGlobalSearch((v) => !v)}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818] transition-colors"
          >
            <Search className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="New direct chat"
            aria-label="New chat"
            onClick={() => {
              setShowNewModal('direct');
              void handleDiscoverUsers('');
            }}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818] transition-colors"
          >
            <MessageSquarePlus className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="New group"
            aria-label="New group"
            onClick={() => {
              setShowNewModal('group');
              void handleDiscoverUsers('');
            }}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818] transition-colors"
          >
            <Users className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Search Input */}
      <div className="px-4 pb-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-neutral-400" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search conversations or @username"
            aria-label="Search conversations"
            className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] pl-9 pr-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-500 focus:border-[#FF6B35] focus:outline-none"
          />
        </div>
      </div>

      {/* Chat Folder Filter Tabs */}
      {!archivedOnly && (
        <div
          role="tablist"
          aria-label="Chat folders"
          className="flex items-center gap-1 px-4 pb-2.5 overflow-x-auto no-scrollbar"
        >
          {(
            [
              { id: 'all', label: 'All' },
              { id: 'unread', label: 'Unread' },
              { id: 'groups', label: 'Groups' },
              { id: 'channels', label: 'Channels' },
              { id: 'personal', label: 'Notes' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={folder === f.id}
              onClick={() => setFolder(f.id)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                folder === f.id
                  ? 'bg-[#FF6B35] text-white'
                  : 'bg-neutral-100 dark:bg-[#181818] text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-200'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      )}

      {/* Global Message & Media Search Drawer */}
      {showGlobalSearch && (
        <div className="mx-4 mb-3 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-3">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs font-semibold text-neutral-800 dark:text-neutral-200">
              Global Message Search
            </span>
            <button
              type="button"
              onClick={() => setShowGlobalSearch(false)}
              className="text-neutral-400 hover:text-neutral-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <input
            type="text"
            value={globalQ}
            onChange={(e) => void runGlobalSearch(e.target.value, globalType)}
            placeholder="Search messages, documents, links..."
            className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#101010] px-2.5 py-1.5 text-xs focus:border-[#FF6B35] focus:outline-none"
          />
          <div className="mt-2 flex gap-1 overflow-x-auto">
            {[
              { id: '', label: 'All' },
              { id: 'image', label: 'Images' },
              { id: 'document', label: 'Docs' },
              { id: 'links', label: 'Links' },
              { id: 'voice', label: 'Audio' },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => void runGlobalSearch(globalQ, t.id)}
                className={`px-2 py-0.5 rounded text-[11px] font-medium whitespace-nowrap ${
                  globalType === t.id
                    ? 'bg-[#FF6B35] text-white'
                    : 'bg-white dark:bg-[#101010] text-neutral-500 border border-neutral-200 dark:border-neutral-800'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
          <div className="mt-2 max-h-48 overflow-y-auto space-y-1">
            {globalSearching && <p className="text-[11px] text-neutral-500">Searching...</p>}
            {!globalSearching && globalResults.length === 0 && (globalQ || globalType) && (
              <p className="text-[11px] text-neutral-500">No matching messages found.</p>
            )}
            {globalResults.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  setJumpToMessageId(m.id);
                  onSelectConversation(m.conversationId);
                  setShowGlobalSearch(false);
                }}
                className="w-full text-left rounded-lg p-2 hover:bg-white dark:hover:bg-[#101010] transition-colors"
              >
                <div className="flex items-center justify-between text-[11px] text-neutral-500">
                  <span className="font-medium text-neutral-800 dark:text-neutral-200 truncate">
                    {m.senderDisplayName || m.senderUsername || 'Message'}
                  </span>
                  <span className="font-mono tabular-nums">{formatListTime(m.createdAt)}</span>
                </div>
                <p className="text-xs text-neutral-600 dark:text-neutral-400 truncate mt-0.5">
                  {m.content || `[${m.type}]`}
                </p>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Virtualized Conversation List */}
      <div ref={parentRef} className="flex-1 overflow-y-auto border-t border-neutral-100 dark:border-neutral-800/80">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <p className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
              {archivedOnly ? 'No archived conversations' : 'No conversations yet'}
            </p>
            <p className="mt-1 text-xs text-neutral-500 max-w-[220px]">
              {archivedOnly
                ? 'Archived chats remain muted and hidden from your main inbox.'
                : 'Find another user by username or start a group conversation.'}
            </p>
            {!archivedOnly && (
              <button
                type="button"
                onClick={() => {
                  setShowNewModal('direct');
                  void handleDiscoverUsers('');
                }}
                className="mt-4 rounded-lg bg-[#FF6B35] px-4 py-2 text-xs font-semibold text-white hover:bg-[#e85a26]"
              >
                Start a Conversation
              </button>
            )}
          </div>
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
            {virtualizer.getVirtualItems().map((vRow) => {
              const conv = filtered[vRow.index];
              const isSelected = conv.id === selectedConversationId;
              const typingNames = Object.values(typingUsersByConv[conv.id] ?? {});
              const recordingNames = Object.values(recordingUsersByConv[conv.id] ?? {});
              const isSelf = conv.type === 'self';

              let previewText = 'No messages yet';
              if (recordingNames.length > 0) {
                previewText = `${recordingNames[0]} is recording audio...`;
              } else if (typingNames.length > 0) {
                previewText = `${typingNames[0]} is typing...`;
              } else if (conv.draftText) {
                previewText = `Draft: ${conv.draftText}`;
              } else if (conv.lastMessage) {
                previewText = conv.lastMessage.deletedForEveryone
                  ? 'This message was deleted'
                  : conv.lastMessage.content || `[${conv.lastMessage.type}]`;
              }

              return (
                <div
                  key={conv.id}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: `${vRow.size}px`,
                    transform: `translateY(${vRow.start}px)`,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onSelectConversation(conv.id)}
                    className={`flex h-full w-full items-center gap-3 px-4 text-left border-b border-neutral-100 dark:border-neutral-800/60 transition-colors ${
                      isSelected
                        ? 'bg-[#FF6B35]/10 dark:bg-[#FF6B35]/15'
                        : 'hover:bg-neutral-50 dark:hover:bg-[#181818]'
                    }`}
                  >
                    {isSelf ? (
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#FF6B35]/15 text-[#FF6B35]">
                        <Bookmark className="h-5 w-5" />
                      </div>
                    ) : (
                      <Avatar
                        src={conv.avatarUrl}
                        name={conv.title}
                        size="md"
                        isOnline={Boolean(conv.peer?.isOnline)}
                      />
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100 flex items-center gap-1.5">
                          {conv.title}
                          {conv.isLocked && <Lock className="h-3 w-3 text-neutral-400 shrink-0" />}
                        </span>
                        <span className="shrink-0 font-mono text-[11px] tabular-nums text-neutral-500">
                          {formatListTime(conv.lastMessageAt)}
                        </span>
                      </div>

                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1 min-w-0">
                          {conv.lastMessage &&
                            conv.lastMessage.senderId === user?.id &&
                            typingNames.length === 0 &&
                            recordingNames.length === 0 &&
                            !conv.draftText && (
                              <span className="shrink-0">
                                {conv.lastMessage.status === 'read' ? (
                                  <CheckCheck className="h-3.5 w-3.5 text-[#FF6B35]" />
                                ) : conv.lastMessage.status === 'delivered' ? (
                                  <CheckCheck className="h-3.5 w-3.5 text-neutral-400" />
                                ) : (
                                  <Check className="h-3.5 w-3.5 text-neutral-400" />
                                )}
                              </span>
                            )}
                          <p
                            className={`truncate text-xs ${
                              typingNames.length > 0 || recordingNames.length > 0
                                ? 'text-[#FF6B35] font-medium'
                                : conv.draftText
                                  ? 'text-amber-600 dark:text-amber-400'
                                  : 'text-neutral-500 dark:text-neutral-400'
                            }`}
                          >
                            {previewText}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {conv.isMuted && <VolumeX className="h-3.5 w-3.5 text-neutral-400" />}
                          {conv.isPinned && <Pin className="h-3.5 w-3.5 text-neutral-400" />}
                          {conv.unreadCount > 0 && (
                            <span className="inline-flex min-w-[20px] h-5 items-center justify-center rounded-full bg-[#FF6B35] px-1.5 font-mono text-[11px] font-semibold tabular-nums text-white">
                              {conv.unreadCount}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* New Direct Chat / New Group Modal */}
      {showNewModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-200 dark:border-neutral-800">
              <h3 className="font-display text-base font-semibold">
                {showNewModal === 'direct' ? 'Start New Conversation' : 'Create Group or Join via Invite'}
              </h3>
              <button
                type="button"
                onClick={() => setShowNewModal(null)}
                className="text-neutral-400 hover:text-neutral-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {showNewModal === 'group' && (
              <form onSubmit={handleCreateGroup} className="mt-4 space-y-3">
                <input
                  type="text"
                  required
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="Group name"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
                <input
                  type="text"
                  value={groupDesc}
                  onChange={(e) => setGroupDesc(e.target.value)}
                  placeholder="Group description (optional)"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
                <div className="text-xs font-medium text-neutral-500">
                  Select participants ({selectedGroupMembers.length} selected):
                </div>
                <div className="max-h-40 overflow-y-auto space-y-1 border border-neutral-200 dark:border-neutral-800 rounded-lg p-2">
                  {foundUsers.map((u) => {
                    const checked = selectedGroupMembers.includes(u.id);
                    return (
                      <label
                        key={u.id}
                        className="flex items-center gap-2.5 rounded-md p-1.5 hover:bg-neutral-100 dark:hover:bg-[#101010] cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedGroupMembers((prev) =>
                              checked ? prev.filter((id) => id !== u.id) : [...prev, u.id],
                            )
                          }
                          className="accent-[#FF6B35]"
                        />
                        <Avatar src={u.avatarUrl} name={u.displayName} size="xs" />
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-medium truncate">{u.displayName}</div>
                          <div className="text-[11px] text-neutral-500 truncate">@{u.username}</div>
                        </div>
                      </label>
                    );
                  })}
                  {foundUsers.length === 0 && (
                    <p className="text-xs text-neutral-500 p-2">No other registered users found yet.</p>
                  )}
                </div>
                <button
                  type="submit"
                  className="w-full rounded-lg bg-[#FF6B35] py-2 text-sm font-semibold text-white hover:bg-[#e85a26]"
                >
                  Create Group
                </button>

                <div className="pt-3 border-t border-neutral-200 dark:border-neutral-800">
                  <div className="text-xs font-medium text-neutral-500 mb-1.5">Or join with invite code:</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={inviteCodeInput}
                      onChange={(e) => setInviteCodeInput(e.target.value)}
                      placeholder="Paste group invite code"
                      className="flex-1 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-1.5 text-xs focus:border-[#FF6B35] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleJoinViaInvite()}
                      className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800"
                    >
                      Join
                    </button>
                  </div>
                </div>
              </form>
            )}

            {showNewModal === 'direct' && (
              <div className="mt-4 space-y-3">
                <input
                  type="text"
                  value={userQuery}
                  onChange={(e) => void handleDiscoverUsers(e.target.value)}
                  placeholder="Search by @username, display name, or email..."
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
                <div className="max-h-72 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800">
                  {searchingUsers && <p className="py-4 text-center text-xs text-neutral-500">Searching users...</p>}
                  {!searchingUsers && foundUsers.length === 0 && (
                    <p className="py-6 text-center text-xs text-neutral-500">
                      No other users found. Open another browser/incognito tab to register a second user and chat in real time!
                    </p>
                  )}
                  {foundUsers.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => void startDirectChat(u.id)}
                      className="flex w-full items-center gap-3 py-2.5 px-2 text-left hover:bg-neutral-50 dark:hover:bg-[#101010] rounded-lg"
                    >
                      <Avatar src={u.avatarUrl} name={u.displayName} size="sm" isOnline={u.isOnline} />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium truncate">{u.displayName}</div>
                        <div className="text-xs text-neutral-500 truncate">@{u.username}</div>
                      </div>
                      <span className="text-xs font-medium text-[#FF6B35]">Chat</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};
