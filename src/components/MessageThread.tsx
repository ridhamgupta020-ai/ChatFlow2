import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowLeft,
  BarChart2,
  Bookmark,
  Check,
  CheckCheck,
  Clock,
  Copy,
  Download,
  Edit3,
  Eye,
  FileText,
  Forward,
  Info,
  Lock,
  MapPin,
  Mic,
  Paperclip,
  Phone,
  Pin,
  Play,
  Pause,
  Reply,
  RotateCcw,
  Search,
  Send,
  Smile,
  Sparkles,
  Square,
  Star,
  Trash2,
  UserCheck,
  Video,
  X,
} from 'lucide-react';
import { apiFetch, getInMemoryToken } from '../lib/api';
import { cacheMessages, enqueueOfflineMessage, loadCachedMessages } from '../lib/offlineStore';
import { resolveWallpaperLayers } from '../lib/wallpapers';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import type { ConversationSummary, MessageItem, PublicUser } from '../types/chatflow';
import { Avatar } from './Avatar';

const QUICK_EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉', '👏', '💯', '🚀', '✨'];
const QUICK_STICKERS = [
  { id: 'st_wave', label: 'Wave', symbol: '👋' },
  { id: 'st_party', label: 'Celebrate', symbol: '🥳' },
  { id: 'st_coffee', label: 'Coffee', symbol: '☕' },
  { id: 'st_rocket', label: 'Launch', symbol: '🚀' },
  { id: 'st_heart', label: 'Love', symbol: '🧡' },
  { id: 'st_check', label: 'Done', symbol: '✅' },
];

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateLabel(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / (1000 * 60 * 60 * 24));
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

interface MessageThreadProps {
  conversation: ConversationSummary;
  onBackMobile: () => void;
  onStartCall: (callType: 'voice' | 'video') => void;
}

export const MessageThread: React.FC<MessageThreadProps> = ({
  conversation,
  onBackMobile,
  onStartCall,
}) => {
  const {
    user,
    theme,
    conversations,
    messagesByConv,
    hasOlderByConv,
    typingUsersByConv,
    recordingUsersByConv,
    rightPanelOpen,
    setRightPanelOpen,
    setMessages,
    prependOlderMessages,
    upsertMessage,
    markMessageFailed,
    jumpToMessageId,
    setJumpToMessageId,
    pushToast,
  } = useChatStore();

  const messages = messagesByConv[conversation.id] ?? [];
  const hasOlder = hasOlderByConv[conversation.id] ?? false;

  // Lock gate
  const [unlockedThisSession, setUnlockedThisSession] = useState(false);
  const [unlockPin, setUnlockPin] = useState('');
  const [unlockError, setUnlockError] = useState<string | null>(null);

  // Composer & actions state
  const [draft, setDraft] = useState(conversation.draftText || '');
  const [replyTo, setReplyTo] = useState<MessageItem | null>(null);
  const [editingMsg, setEditingMsg] = useState<MessageItem | null>(null);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [isViewOnce, setIsViewOnce] = useState(false);
  const [scheduleAt, setScheduleAt] = useState('');
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);

  // Poll modal
  const [showPollModal, setShowPollModal] = useState(false);
  const [pollQuestion, setPollQuestion] = useState('');
  const [pollOptions, setPollOptions] = useState(['', '']);
  const [pollMulti, setPollMulti] = useState(false);

  // Forward modal
  const [forwardingMsg, setForwardingMsg] = useState<MessageItem | null>(null);

  // Contact share modal
  const [showContactPicker, setShowContactPicker] = useState(false);
  const [contactsList, setContactsList] = useState<PublicUser[]>([]);

  // In-conversation search
  const [showInChatSearch, setShowInChatSearch] = useState(false);
  const [inChatQuery, setInChatQuery] = useState('');
  const [inChatResults, setInChatResults] = useState<MessageItem[]>([]);

  // Bulk selection
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Upload & Drag-and-drop
  const [isDragging, setIsDragging] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const uploadAbortRef = useRef<XMLHttpRequest | null>(null);

  // Voice recording
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [waveformSamples, setWaveformSamples] = useState<number[]>([]);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<number | null>(null);
  const recordingStartRef = useRef<number>(0);

  // Optional AI assist
  const [aiReplies, setAiReplies] = useState<string[]>([]);
  const [aiSummary, setAiSummary] = useState<string | null>(null);
  const [translatedMap, setTranslatedMap] = useState<Record<string, string>>({});
  const [transcriptMap, setTranscriptMap] = useState<Record<string, string>>({});

  // View-once preview modal
  const [viewOnceOpenMsg, setViewOnceOpenMsg] = useState<MessageItem | null>(null);

  // Audio playback tracker
  const [playingAudioId, setPlayingAudioId] = useState<string | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);

  // Scroll & pagination refs
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const loadingOlderRef = useRef(false);
  const initialUnreadCountRef = useRef<number>(conversation.unreadCount);
  const typingTimeoutRef = useRef<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  const aiEnabled = Boolean(user?.settings?.aiConsentGranted && user?.settings?.aiFeaturesEnabled);

  // Reset per-conversation ephemeral UI on switch
  useEffect(() => {
    setDraft(conversation.draftText || '');
    setReplyTo(null);
    setEditingMsg(null);
    setSelectionMode(false);
    setSelectedIds(new Set());
    setAiReplies([]);
    setAiSummary(null);
    setUnlockedThisSession(!conversation.isLocked);
    initialUnreadCountRef.current = conversation.unreadCount;
  }, [conversation.id]);

  // Initial load of latest 50 messages (or jump-to-message cursor)
  useEffect(() => {
    if (conversation.isLocked && !unlockedThisSession) return;
    let cancelled = false;

    const load = async () => {
      try {
        const query = jumpToMessageId
          ? `aroundId=${encodeURIComponent(jumpToMessageId)}&limit=50`
          : 'limit=50';
        const res = await apiFetch<{ messages: MessageItem[]; hasMoreOlder: boolean }>(
          `/api/v1/conversations/${conversation.id}/messages?${query}`,
        );
        if (cancelled) return;
        setMessages(conversation.id, res.messages, res.hasMoreOlder);
        void cacheMessages(conversation.id, res.messages);

        // Mark conversation read
        if (res.messages.length > 0) {
          const maxSeq = res.messages[res.messages.length - 1].seq;
          wsClient.send('message.read', { conversationId: conversation.id, upToSeq: maxSeq });
          void apiFetch(`/api/v1/conversations/${conversation.id}/read`, {
            method: 'POST',
            body: JSON.stringify({ upToSeq: maxSeq }),
          }).catch(() => {});
        }
      } catch {
        const cached = await loadCachedMessages(conversation.id);
        if (!cancelled && cached.length > 0) {
          setMessages(conversation.id, cached, false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [conversation.id, unlockedThisSession, jumpToMessageId]);

  // Build virtualized rows with date & unread separators
  type DisplayRow =
    | { kind: 'date'; id: string; label: string }
    | { kind: 'unread'; id: string; count: number }
    | { kind: 'msg'; id: string; msg: MessageItem };

  const displayRows = useMemo<DisplayRow[]>(() => {
    const rows: DisplayRow[] = [];
    let lastDateKey = '';
    let unreadInserted = false;
    const unreadCutoffIndex =
      initialUnreadCountRef.current > 0 && messages.length > initialUnreadCountRef.current
        ? messages.length - initialUnreadCountRef.current
        : -1;

    messages.forEach((m, idx) => {
      const d = new Date(m.createdAt);
      const dateKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      if (dateKey !== lastDateKey) {
        rows.push({ kind: 'date', id: `date-${dateKey}-${m.id}`, label: formatDateLabel(m.createdAt) });
        lastDateKey = dateKey;
      }
      if (!unreadInserted && unreadCutoffIndex === idx && m.senderId !== user?.id) {
        rows.push({ kind: 'unread', id: `unread-${m.id}`, count: initialUnreadCountRef.current });
        unreadInserted = true;
      }
      rows.push({ kind: 'msg', id: m.id, msg: m });
    });
    return rows;
  }, [messages, user?.id]);

  const rowVirtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: (index) => (displayRows[index]?.kind === 'msg' ? 84 : 36),
    overscan: 12,
  });

  // Scroll to bottom on initial load or jump to specific searched/replied message
  useEffect(() => {
    if (displayRows.length === 0) return;
    if (jumpToMessageId) {
      const idx = displayRows.findIndex((r) => r.kind === 'msg' && r.msg.id === jumpToMessageId);
      if (idx >= 0) {
        rowVirtualizer.scrollToIndex(idx, { align: 'center' });
        setHighlightedId(jumpToMessageId);
        setJumpToMessageId(null);
        const timer = window.setTimeout(() => setHighlightedId(null), 2200);
        return () => window.clearTimeout(timer);
      }
    } else if (!loadingOlderRef.current) {
      rowVirtualizer.scrollToIndex(displayRows.length - 1, { align: 'end' });
    }
  }, [displayRows.length, jumpToMessageId]);

  // Load older cursor page while preserving scroll position
  const loadOlderMessages = useCallback(async () => {
    if (!hasOlder || loadingOlderRef.current || messages.length === 0) return;
    loadingOlderRef.current = true;
    const container = scrollContainerRef.current;
    const prevScrollHeight = container?.scrollHeight ?? 0;
    const prevScrollTop = container?.scrollTop ?? 0;

    try {
      const oldestSeq = messages[0].seq;
      const res = await apiFetch<{ messages: MessageItem[]; hasMoreOlder: boolean }>(
        `/api/v1/conversations/${conversation.id}/messages?beforeSeq=${oldestSeq}&limit=50`,
      );
      prependOlderMessages(conversation.id, res.messages, res.hasMoreOlder);

      requestAnimationFrame(() => {
        if (container) {
          const delta = container.scrollHeight - prevScrollHeight;
          container.scrollTop = prevScrollTop + delta;
        }
        loadingOlderRef.current = false;
      });
    } catch {
      loadingOlderRef.current = false;
    }
  }, [hasOlder, messages, conversation.id]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (el.scrollTop < 120 && hasOlder && !loadingOlderRef.current) {
      void loadOlderMessages();
    }
  };

  // Debounced draft persistence
  useEffect(() => {
    const t = window.setTimeout(() => {
      if (draft !== conversation.draftText) {
        void apiFetch(`/api/v1/conversations/${conversation.id}/preferences`, {
          method: 'PATCH',
          body: JSON.stringify({ draftText: draft }),
        }).catch(() => {});
      }
    }, 1200);
    return () => window.clearTimeout(t);
  }, [draft, conversation.id]);

  const emitTyping = (text: string) => {
    setDraft(text);
    wsClient.send('typing.started', { conversationId: conversation.id });
    if (typingTimeoutRef.current !== null) window.clearTimeout(typingTimeoutRef.current);
    typingTimeoutRef.current = window.setTimeout(() => {
      wsClient.send('typing.stopped', { conversationId: conversation.id });
    }, 2000);
  };

  // Send text / edit / scheduled message with optimistic reconciliation
  const handleSendText = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) return;

    if (editingMsg) {
      try {
        const res = await apiFetch<{ message: MessageItem }>(`/api/v1/messages/${editingMsg.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ content: trimmed }),
        });
        upsertMessage(res.message);
        setEditingMsg(null);
        setDraft('');
      } catch (err) {
        pushToast({ title: 'Edit failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
      }
      return;
    }

    const clientMessageId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const optimistic: MessageItem = {
      id: clientMessageId,
      seq: (messages[messages.length - 1]?.seq ?? 0) + 0.001,
      conversationId: conversation.id,
      senderId: user?.id ?? null,
      senderUsername: user?.username,
      senderDisplayName: user?.displayName,
      senderAvatarUrl: user?.avatarUrl,
      clientMessageId,
      type: 'text',
      content: trimmed,
      metadata: {},
      replyToId: replyTo?.id ?? null,
      replyPreview: replyTo
        ? {
            id: replyTo.id,
            content: replyTo.content,
            senderDisplayName: replyTo.senderDisplayName ?? null,
            type: replyTo.type,
          }
        : null,
      forwardedFromId: null,
      status: 'pending',
      isEdited: false,
      deletedForEveryone: false,
      isViewOnce: isViewOnce,
      viewedBy: [],
      scheduledAt: scheduleAt ? new Date(scheduleAt).toISOString() : null,
      dispatchedAt: null,
      expiresAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      attachments: [],
      reactions: [],
      receipts: [],
      isStarred: false,
      isPinned: false,
    };

    upsertMessage(optimistic);
    setDraft('');
    setReplyTo(null);
    setIsViewOnce(false);
    const scheduledIso = scheduleAt ? new Date(scheduleAt).toISOString() : null;
    setScheduleAt('');
    setShowSchedulePicker(false);
    wsClient.send('typing.stopped', { conversationId: conversation.id });

    if (!navigator.onLine) {
      await enqueueOfflineMessage({
        clientMessageId,
        conversationId: conversation.id,
        type: 'text',
        content: trimmed,
        replyToId: optimistic.replyToId,
        createdAt: nowIso,
      });
      return;
    }

    try {
      const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: conversation.id,
          clientMessageId,
          type: 'text',
          content: trimmed,
          replyToId: optimistic.replyToId,
          isViewOnce: optimistic.isViewOnce,
          scheduledAt: scheduledIso,
        }),
      });
      upsertMessage(res.message);
      if (scheduledIso) {
        pushToast({
          title: 'Message scheduled',
          body: `Will be delivered at ${new Date(scheduledIso).toLocaleString()}`,
          tone: 'success',
        });
      }
    } catch (err) {
      markMessageFailed(conversation.id, clientMessageId);
      pushToast({
        title: 'Failed to send',
        body: err instanceof Error ? err.message : 'Network error',
        tone: 'error',
      });
    }
  };

  const retryFailedMessage = async (msg: MessageItem) => {
    try {
      const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: msg.conversationId,
          clientMessageId: msg.clientMessageId,
          type: msg.type,
          content: msg.content,
          replyToId: msg.replyToId,
        }),
      });
      upsertMessage(res.message);
    } catch {
      markMessageFailed(msg.conversationId, msg.clientMessageId);
    }
  };

  // File upload with XHR progress & cancellation
  const handleUploadFiles = async (files: FileList | File[]) => {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    for (const file of fileArray) {
      setUploadProgress(5);
      try {
        const attachmentId = await new Promise<string>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          uploadAbortRef.current = xhr;
          xhr.open('POST', '/api/v1/attachments/upload');
          xhr.withCredentials = true;
          xhr.setRequestHeader('X-Requested-With', 'ChatFlow');
          const token = getInMemoryToken();
          if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

          xhr.upload.onprogress = (ev) => {
            if (ev.lengthComputable) {
              setUploadProgress(Math.round((ev.loaded / ev.total) * 100));
            }
          };
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              const parsed = JSON.parse(xhr.responseText);
              resolve(parsed.attachment.id);
            } else {
              let errMsg = 'Upload failed';
              try {
                errMsg = JSON.parse(xhr.responseText).error || errMsg;
              } catch {}
              reject(new Error(errMsg));
            }
          };
          xhr.onerror = () => reject(new Error('Network error during upload'));
          xhr.onabort = () => reject(new Error('Upload cancelled'));

          const form = new FormData();
          form.append('conversationId', conversation.id);
          form.append('file', file);
          xhr.send(form);
        });

        const msgType = file.type.startsWith('image/')
          ? 'image'
          : file.type.startsWith('video/')
            ? 'video'
            : file.type.startsWith('audio/')
              ? 'audio'
              : 'document';

        const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages/with-attachments', {
          method: 'POST',
          body: JSON.stringify({
            conversationId: conversation.id,
            clientMessageId: crypto.randomUUID(),
            type: msgType,
            content: file.name,
            replyToId: replyTo?.id ?? null,
            isViewOnce,
            attachmentIds: [attachmentId],
          }),
        });
        upsertMessage(res.message);
        setIsViewOnce(false);
        setReplyTo(null);
      } catch (err) {
        pushToast({
          title: 'Attachment error',
          body: err instanceof Error ? err.message : 'Upload failed',
          tone: 'error',
        });
      } finally {
        setUploadProgress(null);
        uploadAbortRef.current = null;
      }
    }
  };

  // Voice Note Recording
  const startVoiceRecording = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      audioChunksRef.current = [];
      recordingStartRef.current = Date.now();
      setWaveformSamples([]);
      setRecordingSeconds(0);
      setIsRecording(true);
      wsClient.send('recording.started', { conversationId: conversation.id });

      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 32;
      source.connect(analyser);
      const dataArr = new Uint8Array(analyser.frequencyBinCount);

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        void audioCtx.close();
        wsClient.send('recording.stopped', { conversationId: conversation.id });
        const durationMs = Date.now() - recordingStartRef.current;
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size < 200) return;

        const form = new FormData();
        form.append('conversationId', conversation.id);
        form.append('durationMs', String(durationMs));
        form.append('waveform', JSON.stringify(waveformSamples.slice(-36)));
        form.append('file', blob, `voice-note-${Date.now()}.webm`);

        try {
          const token = getInMemoryToken();
          const upRes = await fetch('/api/v1/attachments/upload', {
            method: 'POST',
            credentials: 'include',
            headers: {
              'X-Requested-With': 'ChatFlow',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: form,
          });
          if (!upRes.ok) throw new Error('Voice upload failed');
          const upData = await upRes.json();

          const msgRes = await apiFetch<{ message: MessageItem }>('/api/v1/messages/with-attachments', {
            method: 'POST',
            body: JSON.stringify({
              conversationId: conversation.id,
              clientMessageId: crypto.randomUUID(),
              type: 'voice',
              content: `Voice message (${Math.max(1, Math.round(durationMs / 1000))}s)`,
              attachmentIds: [upData.attachment.id],
            }),
          });
          upsertMessage(msgRes.message);
        } catch (err) {
          pushToast({
            title: 'Voice note failed',
            body: err instanceof Error ? err.message : 'Upload failed',
            tone: 'error',
          });
        }
      };

      recorder.start(250);
      recordingTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((s) => s + 1);
        analyser.getByteFrequencyData(dataArr);
        const avg = Math.round(dataArr.reduce((a, b) => a + b, 0) / dataArr.length);
        setWaveformSamples((prev) => [...prev.slice(-35), Math.max(12, Math.min(100, Math.round((avg / 255) * 100)))]);
      }, 250);
    } catch {
      pushToast({
        title: 'Microphone access required',
        body: 'Grant microphone permission to record voice notes.',
        tone: 'error',
      });
    }
  };

  const stopVoiceRecording = (cancel = false) => {
    if (recordingTimerRef.current !== null) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    if (cancel && mediaRecorderRef.current) {
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.stream.getTracks().forEach((t) => t.stop());
      mediaRecorderRef.current.stop();
      wsClient.send('recording.stopped', { conversationId: conversation.id });
    } else {
      mediaRecorderRef.current?.stop();
    }
    setIsRecording(false);
  };

  // Share location with explicit permission
  const handleShareLocation = () => {
    setShowAttachMenu(false);
    if (!navigator.geolocation) {
      pushToast({ title: 'Unavailable', body: 'Geolocation is not supported in this browser.', tone: 'error' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = pos.coords.latitude.toFixed(5);
        const lng = pos.coords.longitude.toFixed(5);
        const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
          method: 'POST',
          body: JSON.stringify({
            conversationId: conversation.id,
            clientMessageId: crypto.randomUUID(),
            type: 'location',
            content: `Shared location (${lat}, ${lng})`,
            metadata: { lat: pos.coords.latitude, lng: pos.coords.longitude },
          }),
        });
        upsertMessage(res.message);
      },
      () => {
        pushToast({
          title: 'Location permission denied',
          body: 'Allow location access when prompted to share your coordinates.',
          tone: 'error',
        });
      },
    );
  };

  // Create Poll
  const handleCreatePoll = async (e: React.FormEvent) => {
    e.preventDefault();
    const validOpts = pollOptions.map((o) => o.trim()).filter(Boolean);
    if (!pollQuestion.trim() || validOpts.length < 2) return;
    try {
      const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: conversation.id,
          clientMessageId: crypto.randomUUID(),
          type: 'poll',
          content: pollQuestion.trim(),
          metadata: {
            question: pollQuestion.trim(),
            allowMultiple: pollMulti,
            options: validOpts.map((text, idx) => ({ id: `opt_${idx}`, text, votes: [] })),
          },
        }),
      });
      upsertMessage(res.message);
      setShowPollModal(false);
      setPollQuestion('');
      setPollOptions(['', '']);
    } catch (err) {
      pushToast({ title: 'Poll failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  const handleSendSticker = async (symbol: string, label: string) => {
    setShowEmojiPicker(false);
    try {
      const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: conversation.id,
          clientMessageId: crypto.randomUUID(),
          type: 'sticker',
          content: symbol,
          metadata: { label },
        }),
      });
      upsertMessage(res.message);
    } catch (err) {
      pushToast({ title: 'Sticker failed', body: err instanceof Error ? err.message : 'Unable to send sticker', tone: 'error' });
    }
  };

  const handleVotePoll = async (messageId: string, optionId: string) => {
    try {
      const res = await apiFetch<{ message: MessageItem }>(`/api/v1/messages/${messageId}/poll-vote`, {
        method: 'POST',
        body: JSON.stringify({ optionId }),
      });
      upsertMessage(res.message);
    } catch (err) {
      pushToast({ title: 'Vote failed', body: err instanceof Error ? err.message : 'Unable to record vote', tone: 'error' });
    }
  };

  const handleForwardTo = async (targetConvId: string) => {
    if (!forwardingMsg) return;
    try {
      await apiFetch('/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: targetConvId,
          clientMessageId: crypto.randomUUID(),
          type: forwardingMsg.type,
          content: forwardingMsg.content,
          metadata: forwardingMsg.metadata,
          forwardedFromId: forwardingMsg.id,
        }),
      });
      setForwardingMsg(null);
      pushToast({ title: 'Forwarded', body: 'Message sent to selected conversation.', tone: 'success' });
    } catch (err) {
      pushToast({ title: 'Forward failed', body: err instanceof Error ? err.message : 'Error', tone: 'error' });
    }
  };

  const handleBulkDelete = async (scope: 'me' | 'everyone') => {
    if (selectedIds.size === 0) return;
    try {
      await apiFetch('/api/v1/messages/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ messageIds: Array.from(selectedIds), scope }),
      });
      setSelectionMode(false);
      setSelectedIds(new Set());
    } catch (err) {
      pushToast({ title: 'Delete failed', body: err instanceof Error ? err.message : 'Unable to delete messages', tone: 'error' });
    }
  };

  // Optional AI helper calls
  const runAiAssist = async (mode: 'smart_replies' | 'summarize' | 'grammar' | 'translate', msg?: MessageItem) => {
    try {
      if (mode === 'smart_replies') {
        const res = await apiFetch<{ replies: string[] }>('/api/v1/ai/assist', {
          method: 'POST',
          body: JSON.stringify({
            mode: 'smart_replies',
            conversationMessages: messages.slice(-6).map((m) => ({
              sender: m.senderDisplayName || m.senderUsername || 'User',
              content: m.content,
            })),
          }),
        });
        setAiReplies(res.replies ?? []);
      } else if (mode === 'summarize') {
        const res = await apiFetch<{ result: string }>('/api/v1/ai/assist', {
          method: 'POST',
          body: JSON.stringify({
            mode: 'summarize',
            conversationMessages: messages.slice(-30).map((m) => ({
              sender: m.senderDisplayName || m.senderUsername || 'User',
              content: m.content,
            })),
          }),
        });
        setAiSummary(res.result);
      } else if (mode === 'grammar' && draft.trim()) {
        const res = await apiFetch<{ result: string }>('/api/v1/ai/assist', {
          method: 'POST',
          body: JSON.stringify({ mode: 'grammar', text: draft }),
        });
        if (res.result) setDraft(res.result);
      } else if (mode === 'translate' && msg) {
        const res = await apiFetch<{ result: string }>('/api/v1/ai/assist', {
          method: 'POST',
          body: JSON.stringify({ mode: 'translate', text: msg.content, targetLanguage: 'English' }),
        });
        setTranslatedMap((prev) => ({ ...prev, [msg.id]: res.result }));
      }
    } catch (err) {
      pushToast({ title: 'AI Assist', body: err instanceof Error ? err.message : 'Unavailable', tone: 'error' });
    }
  };

  const transcribeVoiceMessage = async (msg: MessageItem) => {
    const att = msg.attachments[0];
    if (!att) return;
    try {
      const resp = await fetch(att.url, { credentials: 'include' });
      const blob = await resp.blob();
      const form = new FormData();
      form.append('audio', blob, att.originalName || 'voice.webm');
      const token = getInMemoryToken();
      const res = await fetch('/api/v1/ai/transcribe', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'X-Requested-With': 'ChatFlow',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: form,
      });
      const data = await res.json();
      if (data.transcript) {
        setTranscriptMap((prev) => ({ ...prev, [msg.id]: data.transcript }));
      }
    } catch {
      pushToast({ title: 'Transcription failed', body: 'Could not transcribe audio.', tone: 'error' });
    }
  };

  // Wallpaper resolution
  const resolvedTheme: 'light' | 'dark' =
    theme === 'light' || theme === 'dark'
      ? theme
      : typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';

  const wallpaperLayers = useMemo(
    () => resolveWallpaperLayers(user?.settings?.chatWallpaper, resolvedTheme),
    [user?.settings?.chatWallpaper, resolvedTheme],
  );

  // Locked conversation screen
  if (conversation.isLocked && !unlockedThisSession) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center bg-neutral-50 dark:bg-[#101010] p-6">
        <div className="w-full max-w-xs rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-[#FF6B35]/15 text-[#FF6B35]">
            <Lock className="h-5 w-5" />
          </div>
          <h3 className="mt-4 font-display text-base font-semibold">{conversation.title} is Locked</h3>
          <p className="mt-1 text-xs text-neutral-500">Enter your conversation lock PIN to read messages.</p>
          {unlockError && <p className="mt-2 text-xs text-red-500">{unlockError}</p>}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setUnlockError(null);
              try {
                await apiFetch(`/api/v1/conversations/${conversation.id}/unlock`, {
                  method: 'POST',
                  body: JSON.stringify({ pin: unlockPin }),
                });
                setUnlockedThisSession(true);
                setUnlockPin('');
              } catch {
                setUnlockError('Incorrect PIN');
              }
            }}
            className="mt-4 space-y-3"
          >
            <input
              type="password"
              inputMode="numeric"
              value={unlockPin}
              onChange={(e) => setUnlockPin(e.target.value)}
              placeholder="PIN"
              className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-center font-mono text-sm tracking-widest focus:border-[#FF6B35] focus:outline-none"
            />
            <button
              type="submit"
              className="w-full rounded-lg bg-[#FF6B35] py-2 text-xs font-semibold text-white hover:bg-[#e85a26]"
            >
              Unlock Conversation
            </button>
          </form>
        </div>
      </div>
    );
  }

  const typingList = Object.values(typingUsersByConv[conversation.id] ?? {});
  const recordingList = Object.values(recordingUsersByConv[conversation.id] ?? {});
  let statusSubtitle = '';
  if (recordingList.length > 0) statusSubtitle = `${recordingList[0]} is recording audio...`;
  else if (typingList.length > 0) statusSubtitle = `${typingList[0]} is typing...`;
  else if (conversation.type === 'self') statusSubtitle = 'Personal notes and saved items';
  else if (conversation.type === 'group') statusSubtitle = `${conversation.groupMeta?.memberCount ?? 1} participants`;
  else if (conversation.type === 'channel') statusSubtitle = `${conversation.channelMeta?.followerCount ?? 0} followers`;
  else if (conversation.peer?.isOnline) statusSubtitle = 'Online';
  else if (conversation.peer?.lastSeenAt) statusSubtitle = `Last seen ${formatTime(conversation.peer.lastSeenAt)}`;
  else statusSubtitle = 'Offline';

  return (
    <section
      aria-label={`Conversation with ${conversation.title}`}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (e.dataTransfer.files.length > 0) {
          void handleUploadFiles(e.dataTransfer.files);
        }
      }}
      className="relative flex flex-1 flex-col h-full min-w-0 bg-neutral-50 dark:bg-[#0B0B0B]"
    >
      {/* Drag overlay */}
      {isDragging && (
        <div className="absolute inset-0 z-40 flex items-center justify-center bg-[#FF6B35]/15 backdrop-blur-xs border-2 border-dashed border-[#FF6B35]">
          <div className="rounded-xl bg-white dark:bg-[#181818] px-6 py-4 shadow-lg text-sm font-semibold">
            Drop files here to upload to {conversation.title}
          </div>
        </div>
      )}

      {/* Main Conversation Header */}
      <header className="flex h-16 shrink-0 items-center justify-between border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#101010] px-4">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackMobile}
            aria-label="Back to conversations"
            className="md:hidden flex h-9 w-9 items-center justify-center rounded-lg hover:bg-neutral-100 dark:hover:bg-[#181818]"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          {conversation.type === 'self' ? (
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#FF6B35]/15 text-[#FF6B35]">
              <Bookmark className="h-5 w-5" />
            </div>
          ) : (
            <Avatar
              src={conversation.avatarUrl}
              name={conversation.title}
              size="sm"
              isOnline={Boolean(conversation.peer?.isOnline)}
            />
          )}
          <div className="min-w-0">
            <h2 className="truncate font-display text-sm font-semibold text-neutral-900 dark:text-neutral-100">
              {conversation.title}
            </h2>
            <p
              className={`truncate text-xs ${
                typingList.length > 0 || recordingList.length > 0
                  ? 'text-[#FF6B35] font-medium'
                  : 'text-neutral-500 dark:text-neutral-400'
              }`}
            >
              {statusSubtitle}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          {selectionMode ? (
            <div className="flex items-center gap-2 mr-2">
              <span className="text-xs font-mono tabular-nums text-neutral-500">{selectedIds.size} selected</span>
              <button
                type="button"
                onClick={() => void handleBulkDelete('me')}
                className="rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700"
              >
                Delete for Me
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectionMode(false);
                  setSelectedIds(new Set());
                }}
                className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-2.5 py-1.5 text-xs"
              >
                Cancel
              </button>
            </div>
          ) : (
            <>
              {conversation.type !== 'self' && conversation.type !== 'channel' && (
                <>
                  <button
                    type="button"
                    title="Voice Call"
                    aria-label="Start voice call"
                    onClick={() => onStartCall('voice')}
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818]"
                  >
                    <Phone className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    title="Video Call"
                    aria-label="Start video call"
                    onClick={() => onStartCall('video')}
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818]"
                  >
                    <Video className="h-4 w-4" />
                  </button>
                </>
              )}
              {aiEnabled && (
                <button
                  type="button"
                  title="Summarize conversation (AI)"
                  aria-label="Summarize conversation"
                  onClick={() => void runAiAssist('summarize')}
                  className="flex h-9 w-9 items-center justify-center rounded-lg text-[#FF6B35] hover:bg-[#FF6B35]/10"
                >
                  <Sparkles className="h-4 w-4" />
                </button>
              )}
              <button
                type="button"
                title="Search messages"
                aria-label="Search in conversation"
                onClick={() => setShowInChatSearch((v) => !v)}
                className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818]"
              >
                <Search className="h-4 w-4" />
              </button>
              <button
                type="button"
                title="Select messages"
                aria-label="Select messages"
                onClick={() => setSelectionMode(true)}
                className="flex h-9 w-9 items-center justify-center rounded-lg text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818]"
              >
                <Trash2 className="h-4 w-4" />
              </button>
              <button
                type="button"
                title="Conversation details & settings"
                aria-label="Conversation info"
                onClick={() => setRightPanelOpen(!rightPanelOpen)}
                className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                  rightPanelOpen
                    ? 'bg-[#FF6B35]/15 text-[#FF6B35]'
                    : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-[#181818]'
                }`}
              >
                <Info className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
      </header>

      {/* In-Chat Search Bar */}
      {showInChatSearch && (
        <div className="border-b border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={inChatQuery}
              onChange={async (e) => {
                const q = e.target.value;
                setInChatQuery(q);
                if (!q.trim()) {
                  setInChatResults([]);
                  return;
                }
                try {
                  const res = await apiFetch<{ results: MessageItem[] }>(
                    `/api/v1/search?conversationId=${conversation.id}&q=${encodeURIComponent(q)}`,
                  );
                  setInChatResults(res.results);
                } catch {
                  setInChatResults([]);
                }
              }}
              placeholder="Search messages in this conversation..."
              className="flex-1 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-1.5 text-xs focus:border-[#FF6B35] focus:outline-none"
            />
            <button type="button" onClick={() => setShowInChatSearch(false)} className="text-neutral-400">
              <X className="h-4 w-4" />
            </button>
          </div>
          {inChatResults.length > 0 && (
            <div className="mt-2 max-h-36 overflow-y-auto space-y-1">
              {inChatResults.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setJumpToMessageId(r.id)}
                  className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-xs hover:bg-neutral-100 dark:hover:bg-[#101010]"
                >
                  <span className="truncate">{r.content}</span>
                  <span className="ml-2 shrink-0 font-mono text-[10px] text-neutral-500">
                    {formatDateLabel(r.createdAt)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Pinned Message Banner */}
      {conversation.pinnedMessages.length > 0 && (
        <button
          type="button"
          onClick={() => setJumpToMessageId(conversation.pinnedMessages[0].id)}
          className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-[#181818]/90 px-4 py-2 text-left hover:bg-neutral-50 dark:hover:bg-[#202020]"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Pin className="h-3.5 w-3.5 text-[#FF6B35] shrink-0" />
            <span className="text-xs font-medium text-neutral-700 dark:text-neutral-200 truncate">
              Pinned: {conversation.pinnedMessages[0].content || '[Attachment]'}
            </span>
          </div>
          <span className="text-[11px] text-[#FF6B35] shrink-0 ml-2">Jump</span>
        </button>
      )}

      {/* Optional AI Summary Banner */}
      {aiSummary && (
        <div className="border-b border-neutral-200 dark:border-neutral-800 bg-amber-50 dark:bg-[#1C1612] px-4 py-3 text-xs">
          <div className="flex items-center justify-between font-semibold text-[#FF6B35]">
            <span className="flex items-center gap-1.5">
              <Sparkles className="h-3.5 w-3.5" /> Conversation Summary
            </span>
            <button type="button" onClick={() => setAiSummary(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <p className="mt-1 whitespace-pre-line text-neutral-700 dark:text-neutral-200">{aiSummary}</p>
        </div>
      )}

      {/* Virtualized Message Canvas */}
      <div className="relative flex flex-1 min-h-0 flex-col overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={wallpaperLayers.baseStyle}
        />
        {wallpaperLayers.patternStyle && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={wallpaperLayers.patternStyle}
          />
        )}
        {wallpaperLayers.dimOpacity > 0 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-black"
            style={{ opacity: wallpaperLayers.dimOpacity }}
          />
        )}
        <div
          ref={scrollContainerRef}
          onScroll={handleScroll}
          className="relative z-10 flex-1 overflow-y-auto px-3 sm:px-6 py-4"
        >
        {hasOlder && (
          <div className="mb-3 flex justify-center">
            <button
              type="button"
              onClick={() => void loadOlderMessages()}
              className="rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-[#181818]/90 px-3 py-1 text-xs font-medium text-neutral-600 dark:text-neutral-300 hover:border-[#FF6B35]"
            >
              Load older messages
            </button>
          </div>
        )}

        {displayRows.length === 0 ? (
          <div className="flex h-full items-center justify-center text-center">
            <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white/90 dark:bg-[#181818]/90 px-6 py-5 max-w-sm">
              <p className="text-sm font-medium text-neutral-800 dark:text-neutral-200">
                Start of conversation with {conversation.title}
              </p>
              <p className="mt-1 text-xs text-neutral-500">
                Messages are persisted with real-time delivery and read receipts.
              </p>
            </div>
          </div>
        ) : (
          <div style={{ height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative', width: '100%' }}>
            {rowVirtualizer.getVirtualItems().map((vRow) => {
              const row = displayRows[vRow.index];
              return (
                <div
                  key={row.id}
                  data-index={vRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${vRow.start}px)`,
                  }}
                >
                  {row.kind === 'date' && (
                    <div className="my-3 flex justify-center">
                      <span className="rounded-md bg-white/90 dark:bg-[#181818]/95 border border-neutral-200 dark:border-neutral-800 px-3 py-1 text-[11px] font-medium text-neutral-600 dark:text-neutral-400">
                        {row.label}
                      </span>
                    </div>
                  )}

                  {row.kind === 'unread' && (
                    <div className="my-3 flex items-center gap-3">
                      <div className="h-px flex-1 bg-[#FF6B35]/40" />
                      <span className="text-[11px] font-semibold text-[#FF6B35]">
                        {row.count} unread message{row.count > 1 ? 's' : ''}
                      </span>
                      <div className="h-px flex-1 bg-[#FF6B35]/40" />
                    </div>
                  )}

                  {row.kind === 'msg' && (() => {
                    const m = row.msg;
                    const isMine = m.senderId === user?.id;
                    const isHighlighted = highlightedId === m.id;
                    const isSelected = selectedIds.has(m.id);

                    return (
                      <div
                        className={`group flex items-end gap-2 py-1 ${isMine ? 'justify-end' : 'justify-start'} ${
                          isHighlighted ? 'bg-[#FF6B35]/15 rounded-lg px-2 transition-colors' : ''
                        }`}
                      >
                        {selectionMode && (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() =>
                              setSelectedIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(m.id)) next.delete(m.id);
                                else next.add(m.id);
                                return next;
                              })
                            }
                            className="mb-2 accent-[#FF6B35]"
                          />
                        )}

                        {!isMine && conversation.type === 'group' && (
                          <Avatar src={m.senderAvatarUrl} name={m.senderDisplayName || 'U'} size="xs" />
                        )}

                        <div
                          className={`relative max-w-[82%] sm:max-w-[68%] rounded-xl px-3.5 py-2 text-sm border ${
                            isMine
                              ? 'bg-[#FF6B35] text-white border-[#FF6B35]'
                              : 'bg-white dark:bg-[#181818] text-neutral-900 dark:text-neutral-100 border-neutral-200 dark:border-neutral-800'
                          }`}
                        >
                          {/* Sender name in groups */}
                          {!isMine && conversation.type === 'group' && (
                            <div className="mb-0.5 text-[11px] font-semibold text-[#FF6B35]">
                              {m.senderDisplayName || m.senderUsername}
                            </div>
                          )}

                          {/* Forwarded tag */}
                          {m.forwardedFromId && (
                            <div className={`mb-1 flex items-center gap-1 text-[10px] italic ${isMine ? 'text-white/80' : 'text-neutral-400'}`}>
                              <Forward className="h-3 w-3" /> Forwarded
                            </div>
                          )}

                          {/* Reply preview */}
                          {m.replyPreview && (
                            <button
                              type="button"
                              onClick={() => setJumpToMessageId(m.replyPreview!.id)}
                              className={`mb-1.5 block w-full rounded-md px-2.5 py-1.5 text-left text-xs ${
                                isMine ? 'bg-black/15 text-white' : 'bg-neutral-100 dark:bg-[#101010] text-neutral-700 dark:text-neutral-300'
                              }`}
                            >
                              <div className="font-semibold text-[11px] truncate">
                                {m.replyPreview.senderDisplayName || 'Message'}
                              </div>
                              <div className="truncate opacity-85">{m.replyPreview.content}</div>
                            </button>
                          )}

                          {/* View-once locked gate */}
                          {m.isViewOnce && !m.deletedForEveryone ? (
                            <div className="flex items-center gap-2 py-1">
                              <Eye className="h-4 w-4" />
                              {m.viewedBy.includes(user?.id ?? '') && !isMine ? (
                                <span className="text-xs italic opacity-80">Opened</span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={async () => {
                                    setViewOnceOpenMsg(m);
                                    if (!isMine) {
                                      try {
                                        await apiFetch(`/api/v1/messages/${m.id}/view-once`, { method: 'POST' });
                                      } catch {
                                        // ignore transient receipt error
                                      }
                                    }
                                  }}
                                  className="text-xs font-semibold underline"
                                >
                                  Open View-Once Media
                                </button>
                              )}
                            </div>
                          ) : (
                            <>
                              {/* Attachments */}
                              {m.attachments.map((att) => {
                                if (att.mimeType.startsWith('image/')) {
                                  return (
                                    <a key={att.id} href={att.url} target="_blank" rel="noreferrer" className="block mb-1.5">
                                      <img
                                        src={att.url}
                                        alt={att.originalName}
                                        className="max-h-64 rounded-lg object-cover border border-black/10"
                                      />
                                    </a>
                                  );
                                }
                                if (att.mimeType.startsWith('video/')) {
                                  return (
                                    <video key={att.id} src={att.url} controls className="mb-1.5 max-h-64 rounded-lg" />
                                  );
                                }
                                if (att.mimeType.startsWith('audio/') || m.type === 'voice') {
                                  const isPlaying = playingAudioId === att.id;
                                  const bars = att.waveform ?? [25, 48, 70, 40, 85, 60, 35, 75, 50, 30, 65, 45];
                                  return (
                                    <div key={att.id} className="mb-1.5 flex items-center gap-2.5 py-1 min-w-[210px]">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (isPlaying) {
                                            audioElRef.current?.pause();
                                            setPlayingAudioId(null);
                                          } else {
                                            if (audioElRef.current) audioElRef.current.pause();
                                            const el = new Audio(att.url);
                                            audioElRef.current = el;
                                            el.onended = () => setPlayingAudioId(null);
                                            void el.play();
                                            setPlayingAudioId(att.id);
                                          }
                                        }}
                                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                                          isMine ? 'bg-white/20 text-white' : 'bg-[#FF6B35] text-white'
                                        }`}
                                      >
                                        {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                                      </button>
                                      <div className="flex flex-1 items-center gap-0.5 h-6">
                                        {bars.slice(0, 20).map((h, i) => (
                                          <span
                                            key={i}
                                            style={{ height: `${Math.max(20, h)}%` }}
                                            className={`w-1 rounded-full ${isMine ? 'bg-white/80' : 'bg-[#FF6B35]/80'}`}
                                          />
                                        ))}
                                      </div>
                                      {aiEnabled && (
                                        <button
                                          type="button"
                                          title="Transcribe voice note"
                                          onClick={() => void transcribeVoiceMessage(m)}
                                          className="text-[10px] underline shrink-0"
                                        >
                                          Text
                                        </button>
                                      )}
                                    </div>
                                  );
                                }
                                return (
                                  <a
                                    key={att.id}
                                    href={att.url}
                                    download={att.originalName}
                                    className={`mb-1.5 flex items-center gap-2 rounded-lg p-2 text-xs ${
                                      isMine ? 'bg-black/15 text-white' : 'bg-neutral-100 dark:bg-[#101010]'
                                    }`}
                                  >
                                    <FileText className="h-4 w-4 shrink-0" />
                                    <span className="truncate flex-1">{att.originalName}</span>
                                    <Download className="h-3.5 w-3.5 shrink-0" />
                                  </a>
                                );
                              })}

                              {/* Special message types */}
                              {m.type === 'sticker' ? (
                                <div className="text-4xl py-1 select-none">{m.content}</div>
                              ) : m.type === 'location' ? (
                                <a
                                  href={`https://maps.google.com/?q=${String(m.metadata.lat)},${String(m.metadata.lng)}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="flex items-center gap-2 underline text-xs"
                                >
                                  <MapPin className="h-4 w-4 shrink-0" />
                                  <span>{m.content}</span>
                                </a>
                              ) : m.type === 'contact' ? (
                                <div className="flex items-center gap-2 rounded-lg bg-black/10 p-2 text-xs">
                                  <UserCheck className="h-4 w-4 shrink-0" />
                                  <span>{m.content}</span>
                                </div>
                              ) : m.type === 'poll' ? (
                                <div className="min-w-[220px] space-y-1.5">
                                  <div className="font-semibold text-sm">{String(m.metadata.question ?? m.content)}</div>
                                  {((m.metadata.options as Array<{ id: string; text: string; votes: string[] }>) ?? []).map(
                                    (opt) => {
                                      const voted = opt.votes?.includes(user?.id ?? '');
                                      return (
                                        <button
                                          key={opt.id}
                                          type="button"
                                          onClick={() => void handleVotePoll(m.id, opt.id)}
                                          className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs ${
                                            voted
                                              ? 'border-white/70 bg-black/20 font-semibold'
                                              : isMine
                                                ? 'border-white/30 bg-black/10'
                                                : 'border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010]'
                                          }`}
                                        >
                                          <span className="truncate">{opt.text}</span>
                                          <span className="ml-2 font-mono tabular-nums">{opt.votes?.length ?? 0}</span>
                                        </button>
                                      );
                                    },
                                  )}
                                </div>
                              ) : (
                                <p className={`whitespace-pre-wrap break-words leading-relaxed ${m.deletedForEveryone ? 'italic opacity-75' : ''}`}>
                                  {m.content}
                                </p>
                              )}
                            </>
                          )}

                          {translatedMap[m.id] && (
                            <div className="mt-1.5 border-t border-black/10 dark:border-white/10 pt-1 text-xs opacity-90">
                              Translation: {translatedMap[m.id]}
                            </div>
                          )}
                          {transcriptMap[m.id] && (
                            <div className="mt-1.5 border-t border-black/10 dark:border-white/10 pt-1 text-xs opacity-90">
                              Transcript: {transcriptMap[m.id]}
                            </div>
                          )}

                          {/* Reactions */}
                          {m.reactions.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {m.reactions.map((r) => (
                                <button
                                  key={r.emoji}
                                  type="button"
                                  onClick={() =>
                                    void apiFetch(`/api/v1/messages/${m.id}/reactions`, {
                                      method: 'POST',
                                      body: JSON.stringify({ emoji: r.emoji }),
                                    }).catch(() => {})
                                  }
                                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] ${
                                    isMine
                                      ? 'bg-black/20 text-white'
                                      : 'bg-neutral-100 dark:bg-[#101010] text-neutral-700 dark:text-neutral-200'
                                  }`}
                                >
                                  <span>{r.emoji}</span>
                                  <span className="font-mono tabular-nums">{r.count}</span>
                                </button>
                              ))}
                            </div>
                          )}

                          {/* Footer timestamp & delivery state */}
                          <div
                            className={`mt-1 flex items-center justify-end gap-1.5 text-[10px] font-mono tabular-nums ${
                              isMine ? 'text-white/80' : 'text-neutral-400'
                            }`}
                          >
                            {m.scheduledAt && !m.dispatchedAt && <span>Scheduled</span>}
                            {m.isStarred && <Star className="h-2.5 w-2.5 fill-current" />}
                            {m.isEdited && <span>edited</span>}
                            <span>{formatTime(m.createdAt)}</span>
                            {isMine && (
                              <span title={m.status}>
                                {m.status === 'pending' && <Clock className="h-3 w-3" />}
                                {m.status === 'sent' && <Check className="h-3 w-3" />}
                                {m.status === 'delivered' && <CheckCheck className="h-3 w-3" />}
                                {m.status === 'read' && <CheckCheck className="h-3 w-3 text-white font-bold" />}
                                {m.status === 'failed' && (
                                  <button
                                    type="button"
                                    onClick={() => void retryFailedMessage(m)}
                                    className="inline-flex items-center gap-0.5 text-amber-200 underline"
                                  >
                                    <RotateCcw className="h-3 w-3" /> Retry
                                  </button>
                                )}
                              </span>
                            )}
                          </div>

                          {/* Hover Action Bar */}
                          {!m.deletedForEveryone && !selectionMode && (
                            <div
                              className={`opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity absolute -top-7 ${
                                isMine ? 'right-0' : 'left-0'
                              } z-10 flex items-center gap-0.5 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#181818] px-1.5 py-0.5 shadow-md text-neutral-600 dark:text-neutral-300`}
                            >
                              {['👍', '❤️', '😂'].map((em) => (
                                <button
                                  key={em}
                                  type="button"
                                  onClick={() =>
                                    void apiFetch(`/api/v1/messages/${m.id}/reactions`, {
                                      method: 'POST',
                                      body: JSON.stringify({ emoji: em }),
                                    }).catch(() => {})
                                  }
                                  className="px-1 text-xs hover:scale-110 transition-transform"
                                >
                                  {em}
                                </button>
                              ))}
                              <button
                                type="button"
                                title="Reply"
                                onClick={() => setReplyTo(m)}
                                className="p-1 hover:text-[#FF6B35]"
                              >
                                <Reply className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Forward"
                                onClick={() => setForwardingMsg(m)}
                                className="p-1 hover:text-[#FF6B35]"
                              >
                                <Forward className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Copy"
                                onClick={() => {
                                  void navigator.clipboard?.writeText(m.content);
                                  pushToast({ title: 'Copied', body: 'Message copied to clipboard', tone: 'info' });
                                }}
                                className="p-1 hover:text-[#FF6B35]"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                title="Star"
                                onClick={async () => {
                                  try {
                                    const res = await apiFetch<{ starred: boolean }>(`/api/v1/messages/${m.id}/star`, {
                                      method: 'POST',
                                    });
                                    upsertMessage({ ...m, isStarred: res.starred });
                                  } catch (err) {
                                    pushToast({ title: 'Star failed', body: err instanceof Error ? err.message : 'Unable to star message', tone: 'error' });
                                  }
                                }}
                                className="p-1 hover:text-[#FF6B35]"
                              >
                                <Star className={`h-3.5 w-3.5 ${m.isStarred ? 'fill-[#FF6B35] text-[#FF6B35]' : ''}`} />
                              </button>
                              <button
                                type="button"
                                title="Pin"
                                onClick={() =>
                                  void apiFetch(`/api/v1/messages/${m.id}/pin`, { method: 'POST' }).catch((err) => {
                                    pushToast({ title: 'Pin failed', body: err instanceof Error ? err.message : 'Unable to pin message', tone: 'error' });
                                  })
                                }
                                className="p-1 hover:text-[#FF6B35]"
                              >
                                <Pin className="h-3.5 w-3.5" />
                              </button>
                              {isMine && m.type === 'text' && (
                                <button
                                  type="button"
                                  title="Edit"
                                  onClick={() => {
                                    setEditingMsg(m);
                                    setDraft(m.content);
                                  }}
                                  className="p-1 hover:text-[#FF6B35]"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {aiEnabled && m.type === 'text' && (
                                <button
                                  type="button"
                                  title="Translate to English"
                                  onClick={() => void runAiAssist('translate', m)}
                                  className="p-1 text-[#FF6B35]"
                                >
                                  <Sparkles className="h-3.5 w-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                title="Delete"
                                onClick={() =>
                                  void apiFetch(`/api/v1/messages/${m.id}?scope=${isMine ? 'everyone' : 'me'}`, {
                                    method: 'DELETE',
                                  }).catch((err) => {
                                    pushToast({ title: 'Delete failed', body: err instanceof Error ? err.message : 'Unable to delete message', tone: 'error' });
                                  })
                                }
                                className="p-1 hover:text-red-500"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        )}
        </div>
      </div>

      {/* Upload Progress */}
      {uploadProgress !== null && (
        <div className="flex items-center justify-between border-t border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] px-4 py-2 text-xs">
          <span>Uploading media... {uploadProgress}%</span>
          <button
            type="button"
            onClick={() => uploadAbortRef.current?.abort()}
            className="text-red-500 font-medium hover:underline"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Optional AI Smart Reply Chips */}
      {aiEnabled && aiReplies.length > 0 && (
        <div className="flex items-center gap-2 border-t border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] px-4 py-2 overflow-x-auto">
          <Sparkles className="h-3.5 w-3.5 text-[#FF6B35] shrink-0" />
          {aiReplies.map((r, i) => (
            <button
              key={i}
              type="button"
              onClick={() => {
                setDraft(r);
                setAiReplies([]);
              }}
              className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1 text-xs hover:border-[#FF6B35] whitespace-nowrap"
            >
              {r}
            </button>
          ))}
        </div>
      )}

      {/* Reply / Edit Banner */}
      {(replyTo || editingMsg) && (
        <div className="flex items-center justify-between border-t border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-[#181818] px-4 py-2 text-xs">
          <div className="min-w-0">
            <span className="font-semibold text-[#FF6B35]">
              {editingMsg ? 'Editing message' : `Replying to ${replyTo?.senderDisplayName || 'message'}`}
            </span>
            <p className="truncate text-neutral-500">{(editingMsg ?? replyTo)?.content}</p>
          </div>
          <button
            type="button"
            onClick={() => {
              setReplyTo(null);
              setEditingMsg(null);
              if (editingMsg) setDraft('');
            }}
            className="text-neutral-400 hover:text-neutral-600"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Composer */}
      <footer className="relative border-t border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#101010] px-3 sm:px-4 py-3">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) void handleUploadFiles(e.target.files);
            e.target.value = '';
          }}
        />

        {/* Attachment Menu */}
        {showAttachMenu && (
          <div className="absolute bottom-16 left-4 z-30 w-56 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-2 shadow-xl space-y-1 text-xs">
            <button
              type="button"
              onClick={() => {
                setShowAttachMenu(false);
                fileInputRef.current?.click();
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-neutral-100 dark:hover:bg-[#101010]"
            >
              <Paperclip className="h-4 w-4 text-[#FF6B35]" />
              <span>Photo, Video, or Document</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setShowAttachMenu(false);
                setShowPollModal(true);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-neutral-100 dark:hover:bg-[#101010]"
            >
              <BarChart2 className="h-4 w-4 text-[#FF6B35]" />
              <span>Create Poll</span>
            </button>
            <button
              type="button"
              onClick={handleShareLocation}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-neutral-100 dark:hover:bg-[#101010]"
            >
              <MapPin className="h-4 w-4 text-[#FF6B35]" />
              <span>Share Current Location</span>
            </button>
            <button
              type="button"
              onClick={async () => {
                setShowAttachMenu(false);
                try {
                  const res = await apiFetch<{ users: PublicUser[] }>('/api/v1/users/search?q=');
                  setContactsList(res.users);
                  setShowContactPicker(true);
                } catch (err) {
                  pushToast({ title: 'Load failed', body: err instanceof Error ? err.message : 'Unable to load contacts', tone: 'error' });
                }
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-neutral-100 dark:hover:bg-[#101010]"
            >
              <UserCheck className="h-4 w-4 text-[#FF6B35]" />
              <span>Share Contact Card</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setShowAttachMenu(false);
                setShowSchedulePicker((v) => !v);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-neutral-100 dark:hover:bg-[#101010]"
            >
              <Clock className="h-4 w-4 text-[#FF6B35]" />
              <span>Schedule Message</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setIsViewOnce((v) => !v);
                setShowAttachMenu(false);
              }}
              className="flex w-full items-center justify-between rounded-lg px-3 py-2 hover:bg-neutral-100 dark:hover:bg-[#101010]"
            >
              <span className="flex items-center gap-2.5">
                <Eye className="h-4 w-4 text-[#FF6B35]" />
                <span>View-Once Mode</span>
              </span>
              <span className="font-mono text-[10px]">{isViewOnce ? 'ON' : 'OFF'}</span>
            </button>
          </div>
        )}

        {/* Emoji & Sticker Picker */}
        {showEmojiPicker && (
          <div className="absolute bottom-16 left-12 z-30 w-64 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-3 shadow-xl">
            <div className="text-[11px] font-semibold text-neutral-500 mb-1.5">Emojis</div>
            <div className="grid grid-cols-6 gap-1">
              {QUICK_EMOJIS.map((em) => (
                <button
                  key={em}
                  type="button"
                  onClick={() => setDraft((d) => d + em)}
                  className="rounded p-1.5 text-lg hover:bg-neutral-100 dark:hover:bg-[#101010]"
                >
                  {em}
                </button>
              ))}
            </div>
            <div className="mt-3 text-[11px] font-semibold text-neutral-500 mb-1.5">Stickers</div>
            <div className="grid grid-cols-3 gap-1.5">
              {QUICK_STICKERS.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => void handleSendSticker(st.symbol, st.label)}
                  className="rounded-lg border border-neutral-200 dark:border-neutral-800 p-2 text-center hover:border-[#FF6B35]"
                >
                  <div className="text-xl">{st.symbol}</div>
                  <div className="text-[10px] text-neutral-500">{st.label}</div>
                </button>
              ))}
            </div>
          </div>
        )}

        {showSchedulePicker && (
          <div className="mb-2 flex items-center gap-2 text-xs">
            <Clock className="h-3.5 w-3.5 text-[#FF6B35]" />
            <span>Schedule send:</span>
            <input
              type="datetime-local"
              value={scheduleAt}
              onChange={(e) => setScheduleAt(e.target.value)}
              className="rounded border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-[#181818] px-2 py-1"
            />
            <button type="button" onClick={() => { setScheduleAt(''); setShowSchedulePicker(false); }} className="text-neutral-500">
              Clear
            </button>
          </div>
        )}

        {isRecording ? (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[#FF6B35] bg-[#FF6B35]/10 px-4 py-2">
            <div className="flex items-center gap-2 text-xs font-medium text-[#FF6B35]">
              <span className="h-2.5 w-2.5 rounded-full bg-red-500 animate-pulse" />
              <span className="font-mono tabular-nums">
                Recording {Math.floor(recordingSeconds / 60)}:{String(recordingSeconds % 60).padStart(2, '0')}
              </span>
            </div>
            <div className="flex items-center gap-0.5 h-5 flex-1 max-w-xs overflow-hidden">
              {waveformSamples.slice(-24).map((val, i) => (
                <span key={i} style={{ height: `${val}%` }} className="w-1 rounded-full bg-[#FF6B35]" />
              ))}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => stopVoiceRecording(true)}
                className="rounded-lg px-2.5 py-1 text-xs text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200 dark:hover:bg-neutral-800"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => stopVoiceRecording(false)}
                className="flex items-center gap-1 rounded-lg bg-[#FF6B35] px-3 py-1.5 text-xs font-semibold text-white"
              >
                <Square className="h-3 w-3 fill-current" /> Send
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSendText} className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Attachments"
              onClick={() => setShowAttachMenu((v) => !v)}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-100 dark:hover:bg-[#181818] hover:text-[#FF6B35]"
            >
              <Paperclip className="h-5 w-5" />
            </button>
            <button
              type="button"
              aria-label="Emojis and stickers"
              onClick={() => setShowEmojiPicker((v) => !v)}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-100 dark:hover:bg-[#181818] hover:text-[#FF6B35]"
            >
              <Smile className="h-5 w-5" />
            </button>

            <div className="relative flex-1">
              <input
                type="text"
                value={draft}
                onChange={(e) => emitTyping(e.target.value)}
                placeholder={
                  isViewOnce
                    ? 'Type a view-once message...'
                    : `Message ${conversation.title}...`
                }
                className="w-full rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] px-4 py-2.5 text-sm text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-500 focus:border-[#FF6B35] focus:outline-none"
              />
              {isViewOnce && (
                <span className="absolute right-3 top-2.5 text-[11px] font-semibold text-[#FF6B35]">
                  View-Once
                </span>
              )}
            </div>

            {aiEnabled && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  title="Smart reply suggestions"
                  onClick={() => void runAiAssist('smart_replies')}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[#FF6B35] hover:bg-[#FF6B35]/10"
                >
                  <Sparkles className="h-4 w-4" />
                </button>
                {draft.trim() && (
                  <button
                    type="button"
                    title="Fix grammar (AI)"
                    onClick={() => void runAiAssist('grammar')}
                    className="rounded-lg border border-[#FF6B35]/40 px-2 py-1 text-[11px] font-medium text-[#FF6B35]"
                  >
                    Fix
                  </button>
                )}
              </div>
            )}

            {draft.trim() ? (
              <button
                type="submit"
                aria-label="Send message"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#FF6B35] text-white hover:bg-[#e85a26] transition-colors"
              >
                <Send className="h-4 w-4" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="Record voice note"
                onClick={() => void startVoiceRecording()}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-neutral-100 dark:bg-[#181818] text-neutral-700 dark:text-neutral-200 hover:bg-[#FF6B35] hover:text-white transition-colors"
              >
                <Mic className="h-4 w-4" />
              </button>
            )}
          </form>
        )}
      </footer>

      {/* Poll Modal */}
      {showPollModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <form
            onSubmit={handleCreatePoll}
            className="w-full max-w-md rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5 space-y-3"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-base font-semibold">Create Poll</h3>
              <button type="button" onClick={() => setShowPollModal(false)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <input
              type="text"
              required
              value={pollQuestion}
              onChange={(e) => setPollQuestion(e.target.value)}
              placeholder="Ask a question..."
              className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm"
            />
            {pollOptions.map((opt, idx) => (
              <input
                key={idx}
                type="text"
                value={opt}
                onChange={(e) =>
                  setPollOptions((prev) => prev.map((v, i) => (i === idx ? e.target.value : v)))
                }
                placeholder={`Option ${idx + 1}`}
                className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-50 dark:bg-[#101010] px-3 py-2 text-sm"
              />
            ))}
            <div className="flex items-center justify-between text-xs">
              <button
                type="button"
                onClick={() => setPollOptions((prev) => [...prev, ''])}
                className="text-[#FF6B35] font-medium"
              >
                + Add Option
              </button>
              <label className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={pollMulti}
                  onChange={(e) => setPollMulti(e.target.checked)}
                  className="accent-[#FF6B35]"
                />
                Allow multiple answers
              </label>
            </div>
            <button type="submit" className="w-full rounded-lg bg-[#FF6B35] py-2 text-sm font-semibold text-white">
              Send Poll
            </button>
          </form>
        </div>
      )}

      {/* Forward Modal */}
      {forwardingMsg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-sm rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-display text-sm font-semibold">Forward Message To</h3>
              <button type="button" onClick={() => setForwardingMsg(null)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto divide-y divide-neutral-100 dark:divide-neutral-800">
              {conversations.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => void handleForwardTo(c.id)}
                  className="flex w-full items-center justify-between py-2.5 text-left text-sm hover:text-[#FF6B35]"
                >
                  <span className="truncate">{c.title}</span>
                  <span className="text-xs text-[#FF6B35]">Send</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Share Contact Modal */}
      {showContactPicker && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-sm rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#181818] p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-display text-sm font-semibold">Share Contact Card</h3>
              <button type="button" onClick={() => setShowContactPicker(false)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="max-h-64 overflow-y-auto space-y-1">
              {contactsList.map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await apiFetch<{ message: MessageItem }>('/api/v1/messages', {
                        method: 'POST',
                        body: JSON.stringify({
                          conversationId: conversation.id,
                          clientMessageId: crypto.randomUUID(),
                          type: 'contact',
                          content: `${u.displayName} (@${u.username})`,
                          metadata: { userId: u.id, username: u.username, displayName: u.displayName },
                        }),
                      });
                      upsertMessage(res.message);
                      setShowContactPicker(false);
                    } catch (err) {
                      pushToast({ title: 'Share failed', body: err instanceof Error ? err.message : 'Unable to share contact', tone: 'error' });
                    }
                  }}
                  className="flex w-full items-center gap-2.5 rounded-lg p-2 text-left hover:bg-neutral-100 dark:hover:bg-[#101010]"
                >
                  <Avatar src={u.avatarUrl} name={u.displayName} size="xs" />
                  <div>
                    <div className="text-xs font-semibold">{u.displayName}</div>
                    <div className="text-[11px] text-neutral-500">@{u.username}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* View-Once Viewer Modal */}
      {viewOnceOpenMsg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-[#181818] p-5 border border-neutral-200 dark:border-neutral-800">
            <div className="flex items-center justify-between pb-2 border-b border-neutral-200 dark:border-neutral-800">
              <span className="text-sm font-semibold">View-Once Message</span>
              <button type="button" onClick={() => setViewOnceOpenMsg(null)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">
              Note: While ChatFlow hides this message after opening, browsers cannot prevent recipients from taking screenshots.
            </p>
            <div className="mt-4">
              {viewOnceOpenMsg.attachments.map((att) =>
                att.mimeType.startsWith('image/') ? (
                  <img key={att.id} src={att.url} alt={att.originalName} className="max-h-80 w-full rounded-lg object-contain" />
                ) : (
                  <a key={att.id} href={att.url} className="text-sm text-[#FF6B35] underline">
                    {att.originalName}
                  </a>
                ),
              )}
              {viewOnceOpenMsg.content && <p className="mt-2 text-sm">{viewOnceOpenMsg.content}</p>}
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
