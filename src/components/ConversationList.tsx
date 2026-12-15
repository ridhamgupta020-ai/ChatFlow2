import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertCircle,
  Archive,
  Bookmark,
  Check,
  CheckCheck,
  ChevronRight,
  Loader2,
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
  const [userSearchError, setUserSearchError] = useState<string | null>(null);
  const [startingChatUserId, setStartingChatUserId] = useState<string | null>(null);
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
  const discoverSeqRef = useRef(0);
  const discoverAbortRef = useRef<AbortController | null>(null);
  const skipNextDebounceRef = useRef(false);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^@+/, '');
    return conversations.filter((c) => {
      if (archivedOnly ? !c.isArchived : c.isArchived) return false;
      if (folder === 'unread' && c.unreadCount === 0) return false;
      if (folder === 'groups' && c.type !== 'group') return false;
      if (folder === 'channels' && c.type !== 'channel' && c.type !== 'community_announcement') return false;
      if (folder === 'personal' && c.type !== 'self') return false;
      if (q) {
        const selfHandle = c.type === 'self' ? `${user?.username ?? ''} ${user?.displayName ?? ''}` : '';
        const hay =
          `${c.title} ${c.peer?.username ?? ''} ${c.peer?.displayName ?? ''} ${selfHandle} ${c.lastMessage?.content ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [conversations, archivedOnly, folder, searchQuery, user?.username, user?.displayName]);

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 74,
    initialRect: { width: 340, height: 600 },
    overscan: 8,
  });

  const executeDiscoverUsers = useCallback(async (q: string) => {
    discoverAbortRef.current?.abort();
    const controller = new AbortController();
    discoverAbortRef.current = controller;
    const seq = ++discoverSeqRef.current;

    setUserSearchError(null);
    setSearchingUsers(true);
    try {
      const res = await apiFetch<{ users: PublicUser[] }>(
        `/api/v1/users/search?q=${encodeURIComponent(q)}`,
        { signal: controller.signal },
      );
      if (seq === discoverSeqRef.current) {
        setFoundUsers(res.users);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (seq === discoverSeqRef.current) {
        setFoundUsers([]);
        setUserSearchError(err instanceof Error ? err.message : 'Unable to load users. Please try again.');
      }
    } finally {
      if (seq === discoverSeqRef.current && !controller.signal.aborted) {
        setSearchingUsers(false);
      }
    }
  }, []);

  const openNewModal = useCallback(
    (mode: 'direct' | 'group', initialQuery = '') => {
      skipNextDebounceRef.current = true;
      setShowNewModal(mode);
      setUserQuery(initialQuery);
      setUserSearchError(null);
      setStartingChatUserId(null);
      void executeDiscoverUsers(initialQuery);
    },
    [executeDiscoverUsers],
  );

  const closeNewModal = useCallback(() => {
    discoverAbortRef.current?.abort();
    setShowNewModal(null);
    setUserSearchError(null);
    setSearchingUsers(false);
    setStartingChatUserId(null);
  }, []);

  useEffect(() => {
    if (!showNewModal) return;
    if (skipNextDebounceRef.current) {
      skipNextDebounceRef.current = false;
      return;
    }

    setUserSearchError(null);
    setSearchingUsers(true);
    const timer = window.setTimeout(() => {
      void executeDiscoverUsers(userQuery);
    }, 300);

    return () => {
      window.clearTimeout(timer);
    };
  }, [showNewModal, userQuery, executeDiscoverUsers]);

  useEffect(() => {
    return () => {
      discoverAbortRef.current?.abort();
    };
  }, []);

  const startDirectChat = async (targetUserId: string) => {
    if (startingChatUserId) return;
    setStartingChatUserId(targetUserId);
    try {
      const res = await apiFetch<{ conversation: ConversationSummary }>('/api/v1/conversations/direct', {
        method: 'POST',
        body: JSON.stringify({ targetUserId }),
      });
      upsertConversation(res.conversation);
      closeNewModal();
      setActiveNav('chats');
      onSelectConversation(res.conversation.id);
    } catch (err) {
      pushToast({
        title: 'Cannot start chat',
        body: err instanceof Error ? err.message : 'Request failed',
        tone: 'error',
      });
    } finally {
      setStartingChatUserId(null);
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
            onClick={() => openNewModal('direct', '')}
            className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818] transition-colors"
          >
            <MessageSquarePlus className="h-4 w-4" />
          </button>
          <button
            type="button"
            title="New group"
            aria-label="New group"
            onClick={() => openNewModal('group', '')}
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
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search conversations or @username"
            aria-label="Search conversations"
            className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] pl-9 pr-8 py-2 text-xs text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-500 focus:border-[#FF6B35] focus:outline-none"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="Clear conversation search"
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-700 hover:text-neutral-700 dark:hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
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
              {archivedOnly
                ? 'No archived conversations'
                : searchQuery.trim()
                  ? 'No matching conversations'
                  : 'No conversations yet'}
            </p>
            <p className="mt-1 text-xs text-neutral-500 max-w-[220px]">
              {archivedOnly
                ? 'Archived chats remain muted and hidden from your main inbox.'
                : searchQuery.trim()
                  ? 'Search users by @username to start a new direct chat.'
                  : 'Find another user by username or start a group conversation.'}
            </p>
            {!archivedOnly && (
              <button
                type="button"
                onClick={() => openNewModal('direct', searchQuery.trim())}
                className="mt-4 rounded-lg bg-[#FF6B35] px-4 py-2 text-xs font-semibold text-white hover:bg-[#e85a26]"
              >
                {searchQuery.trim() ? `Find "${searchQuery.trim()}"` : 'Start a Conversation'}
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
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="new-chat-modal-title"
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 p-0 sm:p-4"
        >
          <div className="flex w-full max-w-md max-h-[88dvh] flex-col overflow-hidden rounded-t-2xl sm:rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#141414] shadow-2xl">
            {/* Modal Header */}
            <div className="flex items-center justify-between px-4 py-3.5 border-b border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#181818]">
              <div>
                <h3 id="new-chat-modal-title" className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                  {showNewModal === 'direct' ? 'Start New Conversation' : 'Create Group or Join via Invite'}
                </h3>
                {showNewModal === 'direct' && (
                  <p className="text-[11px] text-neutral-500 dark:text-neutral-400">
                    {searchingUsers
                      ? 'Searching contacts...'
                      : `${foundUsers.length} ${foundUsers.length === 1 ? 'contact' : 'contacts'} available`}
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="Close modal"
                onClick={closeNewModal}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-neutral-400 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {showNewModal === 'group' && (
              <form onSubmit={handleCreateGroup} className="flex-1 overflow-y-auto p-4 space-y-3">
                <input
                  type="text"
                  required
                  value={groupName}
                  onChange={(e) => setGroupName(e.target.value)}
                  placeholder="Group name"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                />
                <input
                  type="text"
                  value={groupDesc}
                  onChange={(e) => setGroupDesc(e.target.value)}
                  placeholder="Group description (optional)"
                  className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                />
                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-neutral-400" />
                  <input
                    type="text"
                    value={userQuery}
                    onChange={(e) => setUserQuery(e.target.value)}
                    placeholder="Filter participants by username or display name..."
                    aria-label="Filter group participants"
                    className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] pl-9 pr-8 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                  />
                  {userQuery && (
                    <button
                      type="button"
                      aria-label="Clear participant search"
                      onClick={() => setUserQuery('')}
                      className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-700"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="text-xs font-medium text-neutral-500">
                  Select participants ({selectedGroupMembers.length} selected):
                </div>
                <div className="max-h-44 overflow-y-auto space-y-1 border border-neutral-200 dark:border-neutral-800 rounded-lg p-2 bg-neutral-50/40 dark:bg-[#101010]">
                  {searchingUsers && (
                    <div className="flex items-center justify-center gap-2 py-4 text-xs text-neutral-500">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#FF6B35]" />
                      <span>Searching users...</span>
                    </div>
                  )}
                  {!searchingUsers && userSearchError && (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-red-500/10 p-2 text-xs text-red-500">
                      <span>{userSearchError}</span>
                      <button
                        type="button"
                        onClick={() => void executeDiscoverUsers(userQuery)}
                        className="font-semibold underline"
                      >
                        Retry
                      </button>
                    </div>
                  )}
                  {!searchingUsers &&
                    !userSearchError &&
                    foundUsers.map((u) => {
                      const checked = selectedGroupMembers.includes(u.id);
                      return (
                        <label
                          key={u.id}
                          className="flex items-center gap-2.5 rounded-md p-1.5 hover:bg-neutral-100 dark:hover:bg-[#181818] cursor-pointer"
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
                          <Avatar src={u.avatarUrl} name={u.displayName} size="xs" isOnline={u.isOnline} />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-medium truncate">{u.displayName}</div>
                            <div className="text-[11px] text-neutral-500 truncate">@{u.username}</div>
                          </div>
                        </label>
                      );
                    })}
                  {!searchingUsers && !userSearchError && foundUsers.length === 0 && (
                    <p className="text-xs text-neutral-500 p-2 text-center">No matching users found</p>
                  )}
                </div>
                <button
                  type="submit"
                  className="w-full rounded-lg bg-[#FF6B35] py-2 text-sm font-semibold text-white hover:bg-[#e85a26] transition-colors"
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
              <div className="flex flex-1 min-h-0 flex-col">
                {/* Sticky Search Bar */}
                <div className="p-3.5 border-b border-neutral-100 dark:border-neutral-800/80 bg-white dark:bg-[#141414]">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-neutral-400" />
                    <input
                      type="text"
                      autoFocus
                      value={userQuery}
                      onChange={(e) => setUserQuery(e.target.value)}
                      placeholder="Search by username or display name..."
                      aria-label="Search users"
                      className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] pl-9 pr-9 py-2 text-sm text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-500 focus:border-[#FF6B35] focus:outline-none"
                    />
                    {userQuery && (
                      <button
                        type="button"
                        aria-label="Clear search"
                        onClick={() => setUserQuery('')}
                        className="absolute right-2.5 top-2 flex h-5 w-5 items-center justify-center rounded-full text-neutral-400 hover:bg-neutral-200 dark:hover:bg-neutral-800 hover:text-neutral-700 dark:hover:text-neutral-200 transition-colors"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                {/* WhatsApp-style Contact List */}
                <div className="flex-1 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800/70">
                  {searchingUsers && (
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex flex-col items-center justify-center gap-2 py-10 text-xs text-neutral-500"
                    >
                      <Loader2 className="h-5 w-5 animate-spin text-[#FF6B35]" />
                      <span>Searching users...</span>
                    </div>
                  )}

                  {!searchingUsers && userSearchError && (
                    <div role="alert" className="flex flex-col items-center justify-center gap-2.5 px-6 py-10 text-center">
                      <AlertCircle className="h-6 w-6 text-red-500" />
                      <p className="text-xs text-red-500 dark:text-red-400">{userSearchError}</p>
                      <button
                        type="button"
                        onClick={() => void executeDiscoverUsers(userQuery)}
                        className="rounded-lg bg-[#FF6B35] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#e85a26] transition-colors"
                      >
                        Retry
                      </button>
                    </div>
                  )}

                  {!searchingUsers && !userSearchError && foundUsers.length === 0 && (
                    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                      <div className="flex h-11 w-11 items-center justify-center rounded-full bg-neutral-100 dark:bg-[#1e1e1e] text-neutral-400 mb-3">
                        <Search className="h-5 w-5" />
                      </div>
                      <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">
                        No matching users found
                      </p>
                      <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400 max-w-[240px]">
                        {userQuery.trim()
                          ? 'Check the spelling or search by another username or display name.'
                          : 'No other registered users are available yet.'}
                      </p>
                    </div>
                  )}

                  {!searchingUsers &&
                    !userSearchError &&
                    foundUsers.map((u) => {
                      const isOpening = startingChatUserId === u.id;
                      return (
                        <button
                          key={u.id}
                          type="button"
                          disabled={Boolean(startingChatUserId)}
                          onClick={() => void startDirectChat(u.id)}
                          className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-neutral-50 dark:hover:bg-[#1b1b1b] disabled:opacity-60 transition-colors"
                        >
                          <Avatar src={u.avatarUrl} name={u.displayName} size="md" isOnline={u.isOnline} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                                {u.displayName}
                              </span>
                              {u.isOnline && (
                                <span className="shrink-0 text-[10px] font-medium text-emerald-500">
                                  Online
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 text-xs text-neutral-500 dark:text-neutral-400 truncate">
                              <span className="truncate font-mono text-[11px] text-[#FF6B35]/90">
                                @{u.username}
                              </span>
                              {u.about && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span className="truncate">{u.about}</span>
                                </>
                              )}
                            </div>
                          </div>
                          <span className="shrink-0 text-[#FF6B35]">
                            {isOpening ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <ChevronRight className="h-4 w-4" />
                            )}
                          </span>
                        </button>
                      );
                    })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};
