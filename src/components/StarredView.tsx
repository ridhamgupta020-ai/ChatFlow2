import React, { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, Search, Star } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useChatStore } from '../store/useChatStore';
import type { MessageItem } from '../types/chatflow';

export const StarredView: React.FC = () => {
  const { conversations, setSelectedConversationId, setJumpToMessageId, setActiveNav, pushToast } = useChatStore();
  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);

  const loadStarred = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ messages: MessageItem[] }>('/api/v1/messages/starred');
      setMessages(res.messages);
    } catch (err) {
      pushToast({
        title: 'Failed to load starred messages',
        body: err instanceof Error ? err.message : 'Network error',
        tone: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void loadStarred();
  }, [loadStarred]);

  const unstar = async (messageId: string) => {
    try {
      await apiFetch(`/api/v1/messages/${messageId}/star`, { method: 'POST' });
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
    } catch {
      // ignore
    }
  };

  const filtered = messages.filter(
    (m) =>
      !filter.trim() ||
      m.content.toLowerCase().includes(filter.toLowerCase()) ||
      (m.senderDisplayName ?? '').toLowerCase().includes(filter.toLowerCase()),
  );

  return (
    <div className="flex flex-1 flex-col bg-white dark:bg-[#101010] overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-5 py-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 dark:border-neutral-800 pb-4">
          <div>
            <h1 className="font-display text-xl font-semibold text-neutral-900 dark:text-neutral-100">
              Starred Messages
            </h1>
            <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
              Important messages bookmarked across your conversations
            </p>
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-neutral-400" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter starred..."
              className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] pl-9 pr-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
            />
          </div>
        </div>

        {loading ? (
          <p className="text-sm text-neutral-500 py-8">Loading starred messages...</p>
        ) : filtered.length === 0 ? (
          <div className="rounded-xl border border-dashed border-neutral-200 dark:border-neutral-800 py-14 text-center space-y-2">
            <Star className="h-7 w-7 text-neutral-400 mx-auto" />
            <p className="text-sm font-medium text-neutral-700 dark:text-neutral-300">No starred messages</p>
            <p className="text-xs text-neutral-500">
              Hover over any message in a conversation and click the star icon to save it here.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {filtered.map((m) => {
              const conv = conversations.find((c) => c.id === m.conversationId);
              return (
                <div
                  key={m.id}
                  className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-4 flex items-start justify-between gap-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 text-xs text-neutral-500">
                      <span className="font-semibold text-neutral-800 dark:text-neutral-200">
                        {m.senderDisplayName || m.senderUsername || 'User'}
                      </span>
                      <span>in</span>
                      <span className="font-medium text-[#FF6B35] truncate">{conv?.title || 'Conversation'}</span>
                      <span>·</span>
                      <span className="font-mono text-[11px]">
                        {new Date(m.createdAt).toLocaleDateString()}
                      </span>
                    </div>
                    <p className="text-sm text-neutral-900 dark:text-neutral-100 whitespace-pre-wrap break-words">
                      {m.content || `[${m.type}]`}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedConversationId(m.conversationId);
                        setJumpToMessageId(m.id);
                        setActiveNav('chats');
                      }}
                      className="inline-flex items-center gap-1 rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                    >
                      <span>Jump</span>
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void unstar(m.id)}
                      title="Remove star"
                      className="rounded-lg p-1.5 text-amber-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                    >
                      <Star className="h-4 w-4 fill-current" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
