import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Eye,
  Heart,
  Image as ImageIcon,
  Plus,
  Trash2,
  Type,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { apiFetch, getInMemoryToken } from '../lib/api';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import type { StatusItem } from '../types/chatflow';
import { Avatar } from './Avatar';

const BG_SWATCHES = ['#181818', '#FF6B35', '#1E3A5F', '#1B4332', '#4A1D45', '#3F2E21'];
const STATUS_REACTIONS = ['👍', '❤️', '😂', '😮', '🔥', '👏'];

function timeAgo(iso: string): string {
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diff < 60) return 'Just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  return `${Math.floor(diff / 3600)}h ago`;
}

export const StatusView: React.FC = () => {
  const { user, pushToast } = useChatStore();
  const [statuses, setStatuses] = useState<StatusItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [showMuted, setShowMuted] = useState(false);

  // Composer modal
  const [showComposer, setShowComposer] = useState(false);
  const [composerMode, setComposerMode] = useState<'text' | 'media'>('text');
  const [textContent, setTextContent] = useState('');
  const [bgColor, setBgColor] = useState(BG_SWATCHES[0]);
  const [mediaFile, setMediaFile] = useState<File | null>(null);
  const [caption, setCaption] = useState('');
  const [privacy, setPrivacy] = useState<'contacts' | 'everyone'>('contacts');
  const [submitting, setSubmitting] = useState(false);

  // Story viewer modal
  const [viewerList, setViewerList] = useState<StatusItem[]>([]);
  const [viewerIndex, setViewerIndex] = useState(0);
  const progressTimerRef = useRef<number | null>(null);

  const loadStatuses = useCallback(async () => {
    try {
      const res = await apiFetch<{ statuses: StatusItem[] }>('/api/v1/status');
      setStatuses(res.statuses);
    } catch (err) {
      pushToast({
        title: 'Failed to load status updates',
        body: err instanceof Error ? err.message : 'Network error',
        tone: 'error',
      });
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    void loadStatuses();
    const unsub = wsClient.subscribeSignals((type) => {
      if (type === 'status.created') {
        void loadStatuses();
      }
    });
    return unsub;
  }, [loadStatuses]);

  const activeStory = viewerList[viewerIndex] ?? null;

  const markViewed = useCallback(async (statusId: string, reaction?: string) => {
    try {
      await apiFetch(`/api/v1/status/${statusId}/view`, {
        method: 'POST',
        body: JSON.stringify(reaction ? { reaction } : {}),
      });
      setStatuses((prev) => prev.map((s) => (s.id === statusId ? { ...s, viewedByMe: true } : s)));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!activeStory) return;
    if (activeStory.userId !== user?.id && !activeStory.viewedByMe) {
      void markViewed(activeStory.id);
    }

    if (activeStory.type !== 'video') {
      progressTimerRef.current = window.setTimeout(() => {
        if (viewerIndex + 1 < viewerList.length) {
          setViewerIndex((i) => i + 1);
        } else {
          setViewerList([]);
        }
      }, 6000);
    }

    return () => {
      if (progressTimerRef.current !== null) {
        window.clearTimeout(progressTimerRef.current);
        progressTimerRef.current = null;
      }
    };
  }, [activeStory?.id, viewerIndex, viewerList.length, user?.id, markViewed]);

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      if (composerMode === 'text') {
        if (!textContent.trim()) {
          pushToast({ title: 'Enter status text', body: 'Status cannot be empty.', tone: 'error' });
          setSubmitting(false);
          return;
        }
        await apiFetch('/api/v1/status', {
          method: 'POST',
          body: JSON.stringify({
            type: 'text',
            content: textContent.trim(),
            backgroundColor: bgColor,
            privacy,
          }),
        });
      } else {
        if (!mediaFile) {
          pushToast({ title: 'Select media', body: 'Choose an image or video file.', tone: 'error' });
          setSubmitting(false);
          return;
        }
        const form = new FormData();
        form.append('type', mediaFile.type.startsWith('video/') ? 'video' : 'image');
        form.append('media', mediaFile);
        form.append('caption', caption.trim());
        form.append('privacy', privacy);
        const token = getInMemoryToken();
        const res = await fetch('/api/v1/status', {
          method: 'POST',
          headers: {
            'X-Requested-With': 'ChatFlow',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          credentials: 'include',
          body: form,
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error || 'Upload failed');
        }
      }

      setTextContent('');
      setMediaFile(null);
      setCaption('');
      setShowComposer(false);
      await loadStatuses();
      pushToast({ title: 'Status published', body: 'Visible for 24 hours.', tone: 'success' });
    } catch (err) {
      pushToast({
        title: 'Publish failed',
        body: err instanceof Error ? err.message : 'Unable to post status',
        tone: 'error',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (statusId: string) => {
    try {
      await apiFetch(`/api/v1/status/${statusId}`, { method: 'DELETE' });
      setViewerList((prev) => prev.filter((s) => s.id !== statusId));
      await loadStatuses();
      pushToast({ title: 'Status deleted', body: 'Removed from your updates.', tone: 'info' });
    } catch (err) {
      pushToast({
        title: 'Delete failed',
        body: err instanceof Error ? err.message : 'Error deleting status',
        tone: 'error',
      });
    }
  };

  const handleMuteToggle = async (targetUserId: string, currentlyMuted: boolean) => {
    try {
      await apiFetch(`/api/v1/status/mute/${targetUserId}`, {
        method: currentlyMuted ? 'DELETE' : 'POST',
      });
      await loadStatuses();
    } catch {
      // ignore
    }
  };

  const myStatuses = statuses.filter((s) => s.userId === user?.id);
  const recentStatuses = statuses.filter((s) => s.userId !== user?.id && !s.isMuted);
  const mutedStatuses = statuses.filter((s) => s.userId !== user?.id && s.isMuted);

  const openAuthorStories = (groupOwnerId: string, list: StatusItem[]) => {
    const items = list.filter((s) => s.userId === groupOwnerId);
    if (items.length > 0) {
      setViewerList(items);
      setViewerIndex(0);
    }
  };

  // Group other users' statuses by author
  const groupByAuthor = (items: StatusItem[]) => {
    const map = new Map<string, StatusItem[]>();
    for (const s of items) {
      const existing = map.get(s.userId) ?? [];
      existing.push(s);
      map.set(s.userId, existing);
    }
    return Array.from(map.values());
  };

  const recentGroups = groupByAuthor(recentStatuses);
  const mutedGroups = groupByAuthor(mutedStatuses);

  return (
    <div className="flex flex-1 flex-col bg-white dark:bg-[#101010] overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-5 py-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-neutral-200 dark:border-neutral-800 pb-4">
          <div>
            <h1 className="font-display text-xl font-semibold text-neutral-900 dark:text-neutral-100">
              Status
            </h1>
            <p className="text-xs text-neutral-500 dark:text-neutral-400 mt-0.5">
              24-hour text, photo, and video updates shared with your contacts
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowComposer(true)}
            className="inline-flex items-center gap-2 rounded-lg bg-[#FF6B35] px-4 py-2 text-xs font-medium text-white hover:bg-[#e85a26] transition-colors"
          >
            <Plus className="h-4 w-4" />
            <span>New Status</span>
          </button>
        </div>

        {/* My Status Section */}
        <section className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/60 dark:bg-[#181818] p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => {
                  if (myStatuses.length > 0) {
                    setViewerList(myStatuses);
                    setViewerIndex(0);
                  } else {
                    setShowComposer(true);
                  }
                }}
                className={`rounded-full p-0.5 ${
                  myStatuses.length > 0 ? 'ring-2 ring-[#FF6B35]' : 'ring-1 ring-neutral-300 dark:ring-neutral-700'
                }`}
              >
                <Avatar src={user?.avatarUrl} name={user?.displayName || 'Me'} size="md" />
              </button>
              <div>
                <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">My Status</p>
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  {myStatuses.length > 0
                    ? `${myStatuses.length} active update${myStatuses.length > 1 ? 's' : ''} · Latest ${timeAgo(myStatuses[0].createdAt)}`
                    : 'Tap New Status to share an update'}
                </p>
              </div>
            </div>
            {myStatuses.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setViewerList(myStatuses);
                  setViewerIndex(0);
                }}
                className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-3 py-1.5 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                View ({myStatuses[0].viewCount} views)
              </button>
            )}
          </div>
        </section>

        {/* Recent Updates */}
        <section className="space-y-3">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">
            Recent Updates
          </h2>
          {loading ? (
            <p className="text-sm text-neutral-500 py-6">Loading status updates...</p>
          ) : recentGroups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-neutral-200 dark:border-neutral-800 py-10 text-center text-sm text-neutral-500 dark:text-neutral-400">
              No recent updates from contacts right now.
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {recentGroups.map((group) => {
                const latest = group[0];
                const hasUnviewed = group.some((g) => !g.viewedByMe);
                return (
                  <div
                    key={latest.userId}
                    className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-3.5 hover:border-neutral-300 dark:hover:border-neutral-700 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => openAuthorStories(latest.userId, recentStatuses)}
                      className="flex items-center gap-3 text-left min-w-0 flex-1"
                    >
                      <div
                        className={`rounded-full p-0.5 ${
                          hasUnviewed ? 'ring-2 ring-[#FF6B35]' : 'ring-2 ring-neutral-300 dark:ring-neutral-700'
                        }`}
                      >
                        <Avatar src={latest.author?.avatarUrl} name={latest.author?.displayName || 'Contact'} size="md" />
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-neutral-900 dark:text-neutral-100">
                          {latest.author?.displayName || latest.author?.username || 'User'}
                        </p>
                        <p className="text-xs text-neutral-500 dark:text-neutral-400">
                          {group.length} update{group.length > 1 ? 's' : ''} · {timeAgo(latest.createdAt)}
                        </p>
                      </div>
                    </button>
                    <button
                      type="button"
                      title="Mute updates"
                      onClick={() => void handleMuteToggle(latest.userId, false)}
                      className="rounded-lg p-2 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:text-neutral-700 dark:hover:text-neutral-200"
                    >
                      <VolumeX className="h-4 w-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Muted Updates */}
        {mutedGroups.length > 0 && (
          <section className="space-y-2">
            <button
              type="button"
              onClick={() => setShowMuted((v) => !v)}
              className="text-xs font-semibold uppercase tracking-wider text-neutral-500 hover:text-neutral-700 dark:hover:text-neutral-300"
            >
              {showMuted ? 'Hide' : 'Show'} Muted Updates ({mutedGroups.length})
            </button>
            {showMuted && (
              <div className="grid gap-3 sm:grid-cols-2 opacity-80">
                {mutedGroups.map((group) => {
                  const latest = group[0];
                  return (
                    <div
                      key={latest.userId}
                      className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-3"
                    >
                      <button
                        type="button"
                        onClick={() => openAuthorStories(latest.userId, mutedStatuses)}
                        className="flex items-center gap-3 text-left min-w-0 flex-1"
                      >
                        <Avatar src={latest.author?.avatarUrl} name={latest.author?.displayName || 'Contact'} size="sm" />
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-neutral-900 dark:text-neutral-100">
                            {latest.author?.displayName || 'User'}
                          </p>
                          <p className="text-xs text-neutral-500">{timeAgo(latest.createdAt)}</p>
                        </div>
                      </button>
                      <button
                        type="button"
                        title="Unmute updates"
                        onClick={() => void handleMuteToggle(latest.userId, true)}
                        className="rounded-lg p-2 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                      >
                        <Volume2 className="h-4 w-4" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Create Status Modal */}
      {showComposer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
          <div className="w-full max-w-md rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 pb-3">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                Create Status Update
              </h2>
              <button
                type="button"
                onClick={() => setShowComposer(false)}
                className="rounded-lg p-1 text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 flex gap-2">
              <button
                type="button"
                onClick={() => setComposerMode('text')}
                className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium border ${
                  composerMode === 'text'
                    ? 'border-[#FF6B35] bg-[#FF6B35]/10 text-[#FF6B35]'
                    : 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300'
                }`}
              >
                <Type className="h-3.5 w-3.5" /> Text Status
              </button>
              <button
                type="button"
                onClick={() => setComposerMode('media')}
                className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium border ${
                  composerMode === 'media'
                    ? 'border-[#FF6B35] bg-[#FF6B35]/10 text-[#FF6B35]'
                    : 'border-neutral-200 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300'
                }`}
              >
                <ImageIcon className="h-3.5 w-3.5" /> Photo / Video
              </button>
            </div>

            <form onSubmit={handlePublish} className="mt-4 space-y-4">
              {composerMode === 'text' ? (
                <>
                  <div
                    className="flex min-h-[160px] items-center justify-center rounded-xl p-5"
                    style={{ backgroundColor: bgColor }}
                  >
                    <textarea
                      value={textContent}
                      onChange={(e) => setTextContent(e.target.value)}
                      maxLength={700}
                      placeholder="Type a status update..."
                      rows={4}
                      className="w-full resize-none bg-transparent text-center text-base font-medium text-white placeholder:text-white/60 focus:outline-none"
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-neutral-500">Background:</span>
                    {BG_SWATCHES.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        onClick={() => setBgColor(swatch)}
                        aria-label={`Select color ${swatch}`}
                        className={`h-6 w-6 rounded-full border-2 ${
                          bgColor === swatch ? 'border-[#FF6B35] scale-110' : 'border-transparent'
                        }`}
                        style={{ backgroundColor: swatch }}
                      />
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <label className="flex flex-col items-center justify-center rounded-xl border border-dashed border-neutral-300 dark:border-neutral-700 py-8 px-4 cursor-pointer hover:border-[#FF6B35]">
                    <ImageIcon className="h-7 w-7 text-neutral-400 mb-2" />
                    <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200">
                      {mediaFile ? mediaFile.name : 'Choose an image or short video'}
                    </span>
                    <input
                      type="file"
                      accept="image/*,video/*"
                      className="hidden"
                      onChange={(e) => setMediaFile(e.target.files?.[0] ?? null)}
                    />
                  </label>
                  <input
                    type="text"
                    value={caption}
                    onChange={(e) => setCaption(e.target.value)}
                    placeholder="Add a caption (optional)"
                    maxLength={300}
                    className="w-full rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                  />
                </>
              )}

              <div className="flex items-center justify-between">
                <label className="text-xs text-neutral-500">Visible to:</label>
                <select
                  value={privacy}
                  onChange={(e) => setPrivacy(e.target.value as 'contacts' | 'everyone')}
                  className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#101010] px-2.5 py-1.5 text-xs text-neutral-800 dark:text-neutral-200"
                >
                  <option value="contacts">My Contacts</option>
                  <option value="everyone">Everyone</option>
                </select>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-lg bg-[#FF6B35] py-2.5 text-sm font-medium text-white hover:bg-[#e85a26] disabled:opacity-50"
              >
                {submitting ? 'Publishing...' : 'Publish Status'}
              </button>
            </form>
          </div>
        </div>
      )}

      {/* Story Viewer Modal */}
      {activeStory && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/95 p-4">
          <div className="relative flex h-full max-h-[680px] w-full max-w-md flex-col justify-between overflow-hidden rounded-2xl border border-neutral-800 bg-[#101010]">
            {/* Progress bars */}
            <div className="relative z-10 p-4 space-y-3 bg-gradient-to-b from-black/75 to-transparent">
              <div className="flex gap-1.5">
                {viewerList.map((s, idx) => (
                  <div key={s.id} className="h-1 flex-1 overflow-hidden rounded-full bg-white/25">
                    <div
                      className={`h-full bg-white transition-all ${
                        idx < viewerIndex ? 'w-full' : idx === viewerIndex ? 'w-full duration-[6000ms] ease-linear' : 'w-0'
                      }`}
                    />
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <Avatar
                    src={activeStory.author?.avatarUrl}
                    name={activeStory.author?.displayName || 'User'}
                    size="sm"
                  />
                  <div>
                    <p className="text-xs font-semibold text-white">
                      {activeStory.userId === user?.id ? 'My Status' : activeStory.author?.displayName}
                    </p>
                    <p className="text-[11px] text-neutral-300">{timeAgo(activeStory.createdAt)}</p>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {activeStory.userId === user?.id && (
                    <button
                      type="button"
                      onClick={() => void handleDelete(activeStory.id)}
                      className="rounded-lg p-1.5 text-neutral-300 hover:bg-white/10 hover:text-red-400"
                      title="Delete status"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setViewerList([])}
                    className="rounded-lg p-1.5 text-neutral-300 hover:bg-white/10"
                    aria-label="Close status viewer"
                  >
                    <X className="h-5 w-5" />
                  </button>
                </div>
              </div>
            </div>

            {/* Content */}
            <div
              className="flex flex-1 items-center justify-center px-6 text-center relative"
              style={activeStory.type === 'text' ? { backgroundColor: activeStory.backgroundColor } : undefined}
            >
              {activeStory.type === 'text' && (
                <p className="text-xl font-medium text-white whitespace-pre-wrap break-words">
                  {activeStory.content}
                </p>
              )}
              {activeStory.type === 'image' && activeStory.mediaUrl && (
                <img
                  src={activeStory.mediaUrl}
                  alt={activeStory.caption || 'Status'}
                  className="max-h-full max-w-full rounded-lg object-contain"
                />
              )}
              {activeStory.type === 'video' && activeStory.mediaUrl && (
                <video
                  src={activeStory.mediaUrl}
                  controls
                  autoPlay
                  className="max-h-full max-w-full rounded-lg"
                />
              )}

              {viewerIndex > 0 && (
                <button
                  type="button"
                  onClick={() => setViewerIndex((i) => Math.max(0, i - 1))}
                  className="absolute left-2 top-1/2 -translate-y-1/2 rounded-full bg-black/50 p-2 text-white hover:bg-black/80"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
              )}
              {viewerIndex + 1 < viewerList.length && (
                <button
                  type="button"
                  onClick={() => setViewerIndex((i) => i + 1)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-black/50 p-2 text-white hover:bg-black/80"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              )}
            </div>

            {/* Footer: caption, views or reactions */}
            <div className="relative z-10 p-4 bg-gradient-to-t from-black/85 to-transparent space-y-3">
              {activeStory.caption && (
                <p className="text-center text-sm text-white">{activeStory.caption}</p>
              )}
              {activeStory.userId === user?.id ? (
                <div className="rounded-xl bg-white/10 p-3 text-xs text-white space-y-2 max-h-32 overflow-y-auto">
                  <div className="flex items-center gap-1.5 font-medium">
                    <Eye className="h-3.5 w-3.5" />
                    <span>Viewed by {activeStory.viewCount}</span>
                  </div>
                  {activeStory.viewers && activeStory.viewers.length > 0 && (
                    <div className="space-y-1">
                      {activeStory.viewers.map((v, i) => (
                        <div key={i} className="flex items-center justify-between text-neutral-200">
                          <span>{v.user?.displayName || 'Contact'}</span>
                          <span>{v.reaction || timeAgo(v.viewedAt)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2">
                  <Heart className="h-4 w-4 text-neutral-400 mr-1" />
                  {STATUS_REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      onClick={() => {
                        void markViewed(activeStory.id, emoji);
                        pushToast({ title: 'Reaction sent', body: `Reacted ${emoji} to status`, tone: 'success' });
                      }}
                      className="rounded-full bg-white/10 px-2.5 py-1 text-base hover:bg-white/20 transition-transform hover:scale-110"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
