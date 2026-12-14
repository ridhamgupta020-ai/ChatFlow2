import React, { useCallback, useEffect, useState } from 'react';
import {
  BadgeCheck,
  Globe,
  Lock,
  Megaphone,
  MessageSquare,
  Plus,
  Search,
  Users,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useChatStore } from '../store/useChatStore';
import type { ChannelItem, CommunityItem, ConversationSummary } from '../types/chatflow';

export const CommunitiesView: React.FC = () => {
  const { user, upsertConversation, setSelectedConversationId, setActiveNav, pushToast } = useChatStore();
  const [tab, setTab] = useState<'communities' | 'channels'>('communities');

  const [communities, setCommunities] = useState<CommunityItem[]>([]);
  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);

  // Create Community Modal
  const [showCreateComm, setShowCreateComm] = useState(false);
  const [commName, setCommName] = useState('');
  const [commDesc, setCommDesc] = useState('');
  const [commPublic, setCommPublic] = useState(true);

  // Create Channel Modal
  const [showCreateChan, setShowCreateChan] = useState(false);
  const [chanName, setChanName] = useState('');
  const [chanHandle, setChanHandle] = useState('');
  const [chanDesc, setChanDesc] = useState('');
  const [chanPublic, setChanPublic] = useState(true);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [commRes, chanRes] = await Promise.all([
        apiFetch<{ communities: CommunityItem[] }>('/api/v1/communities'),
        apiFetch<{ channels: ChannelItem[] }>(`/api/v1/channels?q=${encodeURIComponent(query)}`),
      ]);
      setCommunities(commRes.communities);
      setChannels(chanRes.channels);
    } catch (err) {
      pushToast({
        title: 'Failed to load spaces',
        body: err instanceof Error ? err.message : 'Network error',
        tone: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, [query, pushToast]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openConversation = async (conversationId: string) => {
    try {
      const res = await apiFetch<{ conversation: ConversationSummary }>(`/api/v1/conversations/${conversationId}`);
      upsertConversation(res.conversation);
      setSelectedConversationId(conversationId);
      setActiveNav('chats');
    } catch (err) {
      pushToast({
        title: 'Unable to open chat',
        body: err instanceof Error ? err.message : 'Join first to open announcements',
        tone: 'error',
      });
    }
  };

  const handleCreateCommunity = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/communities', {
        method: 'POST',
        body: JSON.stringify({ name: commName, description: commDesc, isPublic: commPublic }),
      });
      setCommName('');
      setCommDesc('');
      setShowCreateComm(false);
      await loadData();
      pushToast({ title: 'Community created', body: 'Announcement thread is ready.', tone: 'success' });
    } catch (err) {
      pushToast({ title: 'Error', body: err instanceof Error ? err.message : 'Failed', tone: 'error' });
    }
  };

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/v1/channels', {
        method: 'POST',
        body: JSON.stringify({
          name: chanName,
          handle: chanHandle.replace(/^@/, ''),
          description: chanDesc,
          isPublic: chanPublic,
        }),
      });
      setChanName('');
      setChanHandle('');
      setChanDesc('');
      setShowCreateChan(false);
      await loadData();
      pushToast({ title: 'Channel created', body: 'Subscribers can now follow updates.', tone: 'success' });
    } catch (err) {
      pushToast({ title: 'Error', body: err instanceof Error ? err.message : 'Failed', tone: 'error' });
    }
  };

  const toggleCommunityMembership = async (comm: CommunityItem) => {
    try {
      await apiFetch(`/api/v1/communities/${comm.id}/${comm.isMember ? 'leave' : 'join'}`, { method: 'POST' });
      await loadData();
    } catch (err) {
      pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  const toggleChannelFollow = async (ch: ChannelItem) => {
    try {
      await apiFetch(`/api/v1/channels/${ch.id}/follow`, {
        method: ch.isFollowing ? 'DELETE' : 'POST',
      });
      await loadData();
    } catch (err) {
      pushToast({ title: 'Action failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  const filteredCommunities = communities.filter(
    (c) =>
      !query.trim() ||
      c.name.toLowerCase().includes(query.toLowerCase()) ||
      c.description.toLowerCase().includes(query.toLowerCase()),
  );

  return (
    <div className="flex flex-1 flex-col bg-white dark:bg-[#101010] overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-5 py-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 dark:border-neutral-800 pb-4">
          <div>
            <h1 className="font-display text-xl font-semibold text-neutral-900 dark:text-neutral-100">
              Communities &amp; Channels
            </h1>
            <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
              Organize announcement groups or follow broadcast channels
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => (tab === 'communities' ? setShowCreateComm(true) : setShowCreateChan(true))}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#FF6B35] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#e85a26]"
            >
              <Plus className="h-4 w-4" />
              <span>{tab === 'communities' ? 'New Community' : 'New Channel'}</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-1">
            <button
              type="button"
              onClick={() => setTab('communities')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
                tab === 'communities'
                  ? 'bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100 shadow-xs'
                  : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>Communities ({communities.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('channels')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
                tab === 'channels'
                  ? 'bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100 shadow-xs'
                  : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'
              }`}
            >
              <Megaphone className="h-3.5 w-3.5" />
              <span>Channels ({channels.length})</span>
            </button>
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-neutral-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${tab}...`}
              className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] pl-9 pr-3 py-2 text-xs text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
            />
          </div>
        </div>

        {loading ? (
          <p className="text-sm text-neutral-500 py-8">Loading...</p>
        ) : tab === 'communities' ? (
          filteredCommunities.length === 0 ? (
            <div className="rounded-xl border border-dashed border-neutral-200 dark:border-neutral-800 py-12 text-center text-sm text-neutral-500">
              No communities yet. Create one to bring related groups together.
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {filteredCommunities.map((c) => (
                <div
                  key={c.id}
                  className="flex flex-col justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-4 space-y-4"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                          {c.name}
                        </h3>
                        <p className="text-xs text-neutral-500 flex items-center gap-1.5 mt-0.5">
                          {c.isPublic ? <Globe className="h-3 w-3" /> : <Lock className="h-3 w-3" />}
                          <span>{c.isPublic ? 'Public Community' : 'Private Community'}</span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">{c.memberCount} members</span>
                        </p>
                      </div>
                    </div>
                    {c.description && (
                      <p className="mt-2.5 text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                        {c.description}
                      </p>
                    )}
                    {c.groups.length > 0 && (
                      <div className="mt-3 space-y-1 border-t border-neutral-100 dark:border-neutral-800 pt-2.5">
                        <p className="text-[11px] font-medium text-neutral-500">Groups in community</p>
                        {c.groups.map((g) => (
                          <p key={g.id} className="text-xs text-neutral-700 dark:text-neutral-300 truncate">
                            • {g.title}
                          </p>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
                    {c.isMember && c.announcementConversationId && (
                      <button
                        type="button"
                        onClick={() => void openConversation(c.announcementConversationId!)}
                        className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#FF6B35] py-2 text-xs font-medium text-white hover:bg-[#e85a26]"
                      >
                        <MessageSquare className="h-3.5 w-3.5" />
                        <span>Announcements</span>
                      </button>
                    )}
                    {c.ownerId !== user?.id && (
                      <button
                        type="button"
                        onClick={() => void toggleCommunityMembership(c)}
                        className={`rounded-lg px-3.5 py-2 text-xs font-medium border ${
                          c.isMember
                            ? 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                            : 'border-[#FF6B35] text-[#FF6B35] hover:bg-[#FF6B35]/10 flex-1'
                        }`}
                      >
                        {c.isMember ? 'Leave' : 'Join Community'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : channels.length === 0 ? (
          <div className="rounded-xl border border-dashed border-neutral-200 dark:border-neutral-800 py-12 text-center text-sm text-neutral-500">
            No public channels found. Create the first broadcast channel.
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {channels.map((ch) => (
              <div
                key={ch.id}
                className="flex flex-col justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-4 space-y-4"
              >
                <div>
                  <div className="flex items-center gap-1.5">
                    <h3 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                      {ch.name}
                    </h3>
                    {ch.isVerified && <BadgeCheck className="h-4 w-4 text-[#FF6B35]" />}
                  </div>
                  <p className="text-xs text-neutral-500 mt-0.5 font-mono">
                    @{ch.handle} · {ch.followerCount} followers
                  </p>
                  {ch.description && (
                    <p className="mt-2.5 text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                      {ch.description}
                    </p>
                  )}
                </div>

                <div className="flex items-center gap-2 pt-2 border-t border-neutral-100 dark:border-neutral-800">
                  {ch.isFollowing && (
                    <button
                      type="button"
                      onClick={() => void openConversation(ch.conversationId)}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#FF6B35] py-2 text-xs font-medium text-white hover:bg-[#e85a26]"
                    >
                      <Megaphone className="h-3.5 w-3.5" />
                      <span>Open Channel</span>
                    </button>
                  )}
                  {ch.ownerId !== user?.id && (
                    <button
                      type="button"
                      onClick={() => void toggleChannelFollow(ch)}
                      className={`rounded-lg px-3.5 py-2 text-xs font-medium border ${
                        ch.isFollowing
                          ? 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800'
                          : 'border-[#FF6B35] text-[#FF6B35] hover:bg-[#FF6B35]/10 flex-1'
                      }`}
                    >
                      {ch.isFollowing ? 'Unfollow' : 'Follow'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Create Community Modal */}
      {showCreateComm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <div className="w-full max-w-md rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-200 dark:border-neutral-800">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                Create Community
              </h2>
              <button type="button" onClick={() => setShowCreateComm(false)} className="text-neutral-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateCommunity} className="mt-4 space-y-3">
              <input
                required
                value={commName}
                onChange={(e) => setCommName(e.target.value)}
                placeholder="Community name"
                className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100"
              />
              <textarea
                value={commDesc}
                onChange={(e) => setCommDesc(e.target.value)}
                placeholder="Description"
                rows={3}
                className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100"
              />
              <label className="flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300">
                <input
                  type="checkbox"
                  checked={commPublic}
                  onChange={(e) => setCommPublic(e.target.checked)}
                  className="accent-[#FF6B35]"
                />
                <span>Publicly discoverable community</span>
              </label>
              <button
                type="submit"
                className="w-full rounded-lg bg-[#FF6B35] py-2.5 text-sm font-medium text-white hover:bg-[#e85a26]"
              >
                Create Community
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Create Channel Modal */}
      {showCreateChan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <div className="w-full max-w-md rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-neutral-200 dark:border-neutral-800">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                Create Broadcast Channel
              </h2>
              <button type="button" onClick={() => setShowCreateChan(false)} className="text-neutral-400">
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={handleCreateChannel} className="mt-4 space-y-3">
              <input
                required
                value={chanName}
                onChange={(e) => setChanName(e.target.value)}
                placeholder="Channel title"
                className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100"
              />
              <input
                required
                value={chanHandle}
                onChange={(e) => setChanHandle(e.target.value)}
                placeholder="Handle (e.g. product_updates)"
                className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-sm font-mono text-neutral-900 dark:text-neutral-100"
              />
              <textarea
                value={chanDesc}
                onChange={(e) => setChanDesc(e.target.value)}
                placeholder="What is this channel about?"
                rows={3}
                className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100"
              />
              <label className="flex items-center gap-2 text-xs text-neutral-700 dark:text-neutral-300">
                <input
                  type="checkbox"
                  checked={chanPublic}
                  onChange={(e) => setChanPublic(e.target.checked)}
                  className="accent-[#FF6B35]"
                />
                <span>Publicly listed in Channels directory</span>
              </label>
              <button
                type="submit"
                className="w-full rounded-lg bg-[#FF6B35] py-2.5 text-sm font-medium text-white hover:bg-[#e85a26]"
              >
                Create Channel
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
