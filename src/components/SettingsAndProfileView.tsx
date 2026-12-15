import React, { useCallback, useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Bell,
  Camera,
  HardDrive,
  Laptop,
  Lock,
  Monitor,
  Moon,
  Palette,
  QrCode,
  Shield,
  Sparkles,
  Sun,
  Trash2,
  User as UserIcon,
  UserX,
} from 'lucide-react';
import { apiFetch, getInMemoryToken, setInMemoryToken } from '../lib/api';
import { clearAllOfflinePrivateData } from '../lib/offlineStore';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import type { AuthUser, ConversationSummary, PublicUser, UserSettings, VisibilityRule } from '../types/chatflow';
import { Avatar } from './Avatar';
import { ChatWallpaperPanel } from './ChatWallpaperPanel';
import { PWAInstallButton } from './PWAWidgets';

type SettingsTab = 'profile' | 'appearance' | 'privacy' | 'notifications' | 'security' | 'storage' | 'ai';

interface SessionRow {
  id: string;
  deviceId: string | null;
  deviceName: string;
  deviceType: string;
  ipAddress: string | null;
  lastActiveAt: string;
  isCurrent: boolean;
}

interface StorageSummary {
  totalBytes: number;
  conversations: Array<{
    conversationId: string;
    title: string;
    type: string;
    fileCount: number;
    totalBytes: number;
  }>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const SettingsAndProfileView: React.FC<{ initialTab?: SettingsTab }> = ({ initialTab = 'profile' }) => {
  const { user, setUser, setTheme, upsertConversation, setSelectedConversationId, setActiveNav, resetOnLogout, pushToast } =
    useChatStore();
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Profile form state
  const [displayName, setDisplayName] = useState(user?.displayName || '');
  const [username, setUsername] = useState(user?.username || '');
  const [about, setAbout] = useState(user?.about || '');
  const [qrLookupToken, setQrLookupToken] = useState('');
  const [savingProfile, setSavingProfile] = useState(false);

  useEffect(() => {
    if (!user) return;
    setDisplayName(user.displayName || '');
    setUsername(user.username || '');
    setAbout(user.about || '');
  }, [user?.id, user?.displayName, user?.username, user?.about]);

  // Blocked users
  const [blockedUsers, setBlockedUsers] = useState<Array<{ user: PublicUser | null; blockedAt: string }>>([]);

  // Sessions & Devices
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [qrLinkInput, setQrLinkInput] = useState('');
  const [twoStepPin, setTwoStepPin] = useState('');
  const [deletedRecoveryCode, setDeletedRecoveryCode] = useState<string | null>(null);
  const [confirmDeleteText, setConfirmDeleteText] = useState('');

  // Storage
  const [storage, setStorage] = useState<StorageSummary | null>(null);

  // Browser notification permission
  const [browserNotifPerm, setBrowserNotifPerm] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported',
  );

  // AI Consent Confirmation
  const [showAiConsentConfirm, setShowAiConsentConfirm] = useState(false);

  const settings = user?.settings;

  const loadAuxData = useCallback(async () => {
    try {
      const [sessRes, blockRes, storRes] = await Promise.all([
        apiFetch<{ sessions: SessionRow[] }>('/api/v1/auth/sessions'),
        apiFetch<{ blocked: Array<{ user: PublicUser | null; blockedAt: string }> }>('/api/v1/users/me/blocked'),
        apiFetch<StorageSummary>('/api/v1/settings/storage'),
      ]);
      setSessions(sessRes.sessions);
      setBlockedUsers(blockRes.blocked);
      setStorage(storRes);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadAuxData();
  }, [loadAuxData]);

  const updateSettings = async (patch: Partial<UserSettings>) => {
    if (!user) return;
    try {
      const res = await apiFetch<{ settings: UserSettings }>('/api/v1/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      setUser({ ...user, settings: res.settings });
      if (patch.theme) {
        setTheme(patch.theme);
      }
      pushToast({ title: 'Preferences saved', body: 'Your settings are updated.', tone: 'success' });
    } catch (err) {
      pushToast({
        title: 'Save failed',
        body: err instanceof Error ? err.message : 'Unable to save settings',
        tone: 'error',
      });
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSavingProfile(true);
    try {
      await apiFetch('/api/v1/users/me/profile', {
        method: 'PATCH',
        body: JSON.stringify({ displayName, username, about }),
      });
      const me = await apiFetch<{ user: AuthUser }>('/api/v1/auth/me');
      setUser(me.user);
      pushToast({ title: 'Profile updated', body: 'Changes are visible immediately.', tone: 'success' });
    } catch (err) {
      pushToast({
        title: 'Profile update failed',
        body: err instanceof Error ? err.message : 'Error saving profile',
        tone: 'error',
      });
    } finally {
      setSavingProfile(false);
    }
  };

  const handleAvatarUpload = async (file: File | undefined) => {
    if (!file || !user) return;
    try {
      const form = new FormData();
      form.append('avatar', file);
      const token = getInMemoryToken();
      const res = await fetch('/api/v1/users/me/avatar', {
        method: 'POST',
        headers: {
          'X-Requested-With': 'ChatFlow',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        credentials: 'include',
        body: form,
      });
      const data = (await res.json()) as { avatarUrl?: string; error?: string };
      if (!res.ok || !data.avatarUrl) throw new Error(data.error || 'Upload failed');
      setUser({ ...user, avatarUrl: data.avatarUrl });
      pushToast({ title: 'Avatar updated', body: 'New profile photo uploaded.', tone: 'success' });
    } catch (err) {
      pushToast({
        title: 'Avatar upload failed',
        body: err instanceof Error ? err.message : 'Invalid image file',
        tone: 'error',
      });
    }
  };

  const handleQrLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = qrLookupToken.replace(/^chatflow-user:/, '').trim();
    if (!cleaned) return;
    try {
      const res = await apiFetch<{ user: PublicUser }>(`/api/v1/users/qr/${encodeURIComponent(cleaned)}`);
      const convRes = await apiFetch<{ conversation: ConversationSummary }>('/api/v1/conversations/direct', {
        method: 'POST',
        body: JSON.stringify({ targetUserId: res.user.id }),
      });
      upsertConversation(convRes.conversation);
      setSelectedConversationId(convRes.conversation.id);
      setActiveNav('chats');
    } catch (err) {
      pushToast({
        title: 'QR lookup failed',
        body: err instanceof Error ? err.message : 'No user matched this code',
        tone: 'error',
      });
    }
  };

  const handleApproveQrLink = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsed = JSON.parse(qrLinkInput) as { linkId: string; linkSecret: string };
      await apiFetch(`/api/v1/qr-link/${encodeURIComponent(parsed.linkId)}/approve`, {
        method: 'POST',
        body: JSON.stringify({ linkSecret: parsed.linkSecret }),
      });
      setQrLinkInput('');
      await loadAuxData();
      pushToast({ title: 'Device linked', body: 'Secondary device session authorized.', tone: 'success' });
    } catch (err) {
      pushToast({
        title: 'QR link failed',
        body: err instanceof Error ? err.message : 'Paste the full QR JSON payload from the other device',
        tone: 'error',
      });
    }
  };

  const handleTwoStepToggle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    try {
      if (user.twoStepEnabled) {
        await apiFetch('/api/v1/two-step/disable', { method: 'POST' });
        setUser({ ...user, twoStepEnabled: false });
        pushToast({ title: 'Two-step disabled', body: 'PIN requirement removed.', tone: 'info' });
      } else {
        await apiFetch('/api/v1/two-step/enable', {
          method: 'POST',
          body: JSON.stringify({ pin: twoStepPin }),
        });
        setUser({ ...user, twoStepEnabled: true });
        setTwoStepPin('');
        pushToast({ title: 'Two-step enabled', body: '6-digit PIN active on sign-in.', tone: 'success' });
      }
    } catch (err) {
      pushToast({ title: 'Error', body: err instanceof Error ? err.message : 'Failed', tone: 'error' });
    }
  };

  const handleDeleteAccount = async () => {
    if (confirmDeleteText !== 'DELETE') return;
    try {
      const res = await apiFetch<{ deleted: boolean; recoveryCode: string }>('/api/v1/auth/account/delete', {
        method: 'POST',
      });
      setDeletedRecoveryCode(res.recoveryCode);
    } catch (err) {
      pushToast({
        title: 'Deletion failed',
        body: err instanceof Error ? err.message : 'Unable to delete account',
        tone: 'error',
      });
    }
  };

  const finishDeletedSignOut = async () => {
    wsClient.disconnect();
    setInMemoryToken(null);
    await clearAllOfflinePrivateData();
    resetOnLogout();
  };

  const NAV_ITEMS: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
    { id: 'profile', label: 'Profile & QR', icon: <UserIcon className="h-4 w-4" /> },
    { id: 'appearance', label: 'Appearance', icon: <Palette className="h-4 w-4" /> },
    { id: 'privacy', label: 'Privacy & Blocked', icon: <Shield className="h-4 w-4" /> },
    { id: 'notifications', label: 'Notifications', icon: <Bell className="h-4 w-4" /> },
    { id: 'security', label: 'Devices & Security', icon: <Lock className="h-4 w-4" /> },
    { id: 'storage', label: 'Storage', icon: <HardDrive className="h-4 w-4" /> },
    { id: 'ai', label: 'Optional AI Tools', icon: <Sparkles className="h-4 w-4" /> },
  ];

  return (
    <div className="flex flex-1 flex-col md:flex-row bg-white dark:bg-[#101010] overflow-hidden">
      {/* Section sidebar */}
      <aside className="w-full md:w-64 shrink-0 border-b md:border-b-0 md:border-r border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#141414] p-4 overflow-x-auto md:overflow-y-auto">
        <h1 className="font-display text-lg font-semibold text-neutral-900 dark:text-neutral-100 px-2 mb-3 hidden md:block">
          Settings
        </h1>
        <div className="flex md:flex-col gap-1">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors ${
                tab === item.id
                  ? 'bg-[#FF6B35]/12 text-[#FF6B35]'
                  : 'text-neutral-600 dark:text-neutral-300 hover:bg-neutral-200/60 dark:hover:bg-neutral-800/70'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-6">
        <div className="mx-auto max-w-3xl space-y-6">
          {tab === 'profile' && (
            <>
              <div className="flex items-center gap-5 border-b border-neutral-200 dark:border-neutral-800 pb-6">
                <div className="relative">
                  <Avatar src={user?.avatarUrl} name={user?.displayName || 'User'} size="xl" />
                  <label
                    title="Upload profile photo"
                    className="absolute bottom-0 right-0 flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#FF6B35] text-white shadow hover:bg-[#e85a26]"
                  >
                    <Camera className="h-4 w-4" />
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      className="hidden"
                      onChange={(e) => void handleAvatarUpload(e.target.files?.[0])}
                    />
                  </label>
                </div>
                <div>
                  <h2 className="font-display text-lg font-semibold text-neutral-900 dark:text-neutral-100">
                    {user?.displayName}
                  </h2>
                  <p className="text-xs font-mono text-neutral-500">@{user?.username}</p>
                  <p className="text-xs text-neutral-500 mt-1">{user?.email || user?.phone}</p>
                </div>
              </div>

              <form onSubmit={handleSaveProfile} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                    Display Name
                  </label>
                  <input
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    maxLength={60}
                    className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                    Unique Username
                  </label>
                  <input
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    maxLength={24}
                    className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-transparent px-3 py-2 text-sm font-mono text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-neutral-600 dark:text-neutral-400 mb-1">
                    About
                  </label>
                  <textarea
                    value={about}
                    onChange={(e) => setAbout(e.target.value)}
                    maxLength={240}
                    rows={2}
                    className="w-full rounded-lg border border-neutral-200 dark:border-neutral-800 bg-transparent px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={savingProfile}
                  className="rounded-lg bg-[#FF6B35] px-4 py-2 text-xs font-medium text-white hover:bg-[#e85a26] disabled:opacity-50"
                >
                  {savingProfile ? 'Saving...' : 'Save Profile'}
                </button>
              </form>

              <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#181818] p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <QrCode className="h-4 w-4 text-[#FF6B35]" />
                  <h3 className="font-display text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                    Contact QR Code
                  </h3>
                </div>
                <div className="flex flex-col sm:flex-row items-center gap-5">
                  <div className="rounded-xl bg-white p-3 border border-neutral-200">
                    <QRCodeSVG value={`chatflow-user:${user?.qrCodeToken || ''}`} size={120} />
                  </div>
                  <div className="flex-1 space-y-2 text-xs text-neutral-600 dark:text-neutral-300">
                    <p>Share your personal QR token so others can message you directly.</p>
                    <p className="font-mono break-all text-[11px] bg-white dark:bg-[#101010] border border-neutral-200 dark:border-neutral-800 rounded-md px-2.5 py-1.5">
                      {user?.qrCodeToken}
                    </p>
                    <form onSubmit={handleQrLookup} className="flex gap-2 pt-1">
                      <input
                        value={qrLookupToken}
                        onChange={(e) => setQrLookupToken(e.target.value)}
                        placeholder="Paste someone's QR token..."
                        className="flex-1 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#101010] px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="submit"
                        className="rounded-lg bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-900"
                      >
                        Start Chat
                      </button>
                    </form>
                  </div>
                </div>
              </div>
            </>
          )}

          {tab === 'appearance' && settings && (
            <div className="space-y-6">
              <div>
                <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                  Theme
                </h2>
                <div className="mt-3 grid grid-cols-3 gap-3">
                  {(
                    [
                      { id: 'light', label: 'Light', icon: <Sun className="h-4 w-4" /> },
                      { id: 'dark', label: 'Dark', icon: <Moon className="h-4 w-4" /> },
                      { id: 'system', label: 'System', icon: <Monitor className="h-4 w-4" /> },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => void updateSettings({ theme: opt.id })}
                      className={`flex items-center justify-center gap-2 rounded-xl border py-3 text-xs font-medium ${
                        settings.theme === opt.id
                          ? 'border-[#FF6B35] bg-[#FF6B35]/10 text-[#FF6B35]'
                          : 'border-neutral-200 dark:border-neutral-800 text-neutral-700 dark:text-neutral-300'
                      }`}
                    >
                      {opt.icon}
                      <span>{opt.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                  Font Size
                </h2>
                <div className="mt-3 grid grid-cols-3 gap-3">
                  {(['small', 'medium', 'large'] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => void updateSettings({ fontSize: sz })}
                      className={`rounded-xl border py-2.5 text-xs font-medium capitalize ${
                        settings.fontSize === sz
                          ? 'border-[#FF6B35] bg-[#FF6B35]/10 text-[#FF6B35]'
                          : 'border-neutral-200 dark:border-neutral-800 text-neutral-700 dark:text-neutral-300'
                      }`}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>

              <div className="border-t border-neutral-200 dark:border-neutral-800 pt-6">
                <ChatWallpaperPanel
                  value={settings.chatWallpaper}
                  theme={settings.theme}
                  onSelectWallpaper={(chatWallpaper) => updateSettings({ chatWallpaper })}
                  onWallpaperUploaded={(chatWallpaper) => {
                    if (user) {
                      setUser({ ...user, settings: { ...settings, chatWallpaper } });
                    }
                  }}
                  onNotify={pushToast}
                />
              </div>
            </div>
          )}

          {tab === 'privacy' && settings && (
            <div className="space-y-6">
              <div className="space-y-3">
                <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                  Visibility &amp; Permissions
                </h2>
                {(
                  [
                    { key: 'profilePhotoVisibility', label: 'Profile Photo' },
                    { key: 'lastSeenVisibility', label: 'Last Seen' },
                    { key: 'onlineVisibility', label: 'Online Status' },
                    { key: 'aboutVisibility', label: 'About Bio' },
                    { key: 'statusVisibility', label: 'Status Updates' },
                    { key: 'groupAddPermission', label: 'Who Can Add Me to Groups' },
                  ] as const
                ).map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 px-4 py-3"
                  >
                    <span className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
                      {item.label}
                    </span>
                    <select
                      value={settings[item.key]}
                      onChange={(e) => void updateSettings({ [item.key]: e.target.value as VisibilityRule })}
                      className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#181818] px-2.5 py-1.5 text-xs"
                    >
                      <option value="everyone">Everyone</option>
                      <option value="contacts">My Contacts</option>
                      <option value="nobody">Nobody</option>
                    </select>
                  </div>
                ))}

                <label className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 px-4 py-3 cursor-pointer">
                  <div>
                    <p className="text-xs font-medium text-neutral-800 dark:text-neutral-200">Read Receipts</p>
                    <p className="text-[11px] text-neutral-500">
                      If turned off, you also won&apos;t send read acknowledgments in 1:1 chats
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.readReceiptsEnabled}
                    onChange={(e) => void updateSettings({ readReceiptsEnabled: e.target.checked })}
                    className="h-4 w-4 accent-[#FF6B35]"
                  />
                </label>

                <div className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 px-4 py-3">
                  <div>
                    <p className="text-xs font-medium text-neutral-800 dark:text-neutral-200">
                      Default Disappearing Message Timer
                    </p>
                    <p className="text-[11px] text-neutral-500">Applied when creating new direct chats</p>
                  </div>
                  <select
                    value={settings.disappearingDefaultSeconds}
                    onChange={(e) => void updateSettings({ disappearingDefaultSeconds: Number(e.target.value) })}
                    className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-[#181818] px-2.5 py-1.5 text-xs"
                  >
                    <option value={0}>Off</option>
                    <option value={86400}>24 Hours</option>
                    <option value={604800}>7 Days</option>
                    <option value={7776000}>90 Days</option>
                  </select>
                </div>
              </div>

              <div className="space-y-3 border-t border-neutral-200 dark:border-neutral-800 pt-5">
                <h3 className="font-display text-sm font-semibold text-neutral-900 dark:text-neutral-100 flex items-center gap-2">
                  <UserX className="h-4 w-4 text-red-500" />
                  <span>Blocked Contacts ({blockedUsers.length})</span>
                </h3>
                {blockedUsers.length === 0 ? (
                  <p className="text-xs text-neutral-500">No blocked users.</p>
                ) : (
                  <div className="space-y-2">
                    {blockedUsers.map((b, i) =>
                      b.user ? (
                        <div
                          key={b.user.id || i}
                          className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 px-3.5 py-2.5"
                        >
                          <div className="flex items-center gap-2.5">
                            <Avatar src={b.user.avatarUrl} name={b.user.displayName} size="sm" />
                            <div>
                              <p className="text-xs font-medium text-neutral-900 dark:text-neutral-100">
                                {b.user.displayName}
                              </p>
                              <p className="text-[11px] text-neutral-500">@{b.user.username}</p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await apiFetch(`/api/v1/users/${b.user!.id}/block`, { method: 'DELETE' });
                                await loadAuxData();
                              } catch (err) {
                                pushToast({
                                  title: 'Action failed',
                                  body: err instanceof Error ? err.message : 'Unable to unblock user',
                                  tone: 'error',
                                });
                              }
                            }}
                            className="rounded-lg border border-neutral-200 dark:border-neutral-700 px-2.5 py-1 text-xs font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                          >
                            Unblock
                          </button>
                        </div>
                      ) : null,
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'notifications' && settings && (
            <div className="space-y-4">
              <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                Notifications &amp; App Install
              </h2>

              <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50/70 dark:bg-[#181818] p-4 space-y-3">
                <p className="text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                  Enable desktop/mobile browser notifications to be alerted about incoming messages and calls when
                  ChatFlow is in the background.
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  {browserNotifPerm !== 'granted' && browserNotifPerm !== 'unsupported' && (
                    <button
                      type="button"
                      onClick={async () => {
                        const perm = await Notification.requestPermission();
                        setBrowserNotifPerm(perm);
                      }}
                      className="rounded-lg bg-[#FF6B35] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#e85a26]"
                    >
                      Enable Browser Notifications
                    </button>
                  )}
                  <PWAInstallButton />
                </div>
              </div>

              {(
                [
                  {
                    key: 'notificationPreview',
                    title: 'Message Previews',
                    desc: 'Show sender and message snippet inside notifications',
                  },
                  {
                    key: 'notificationSound',
                    title: 'Notification Sounds',
                    desc: 'Play subtle chime for incoming alerts',
                  },
                  {
                    key: 'doNotDisturb',
                    title: 'Do Not Disturb',
                    desc: 'Silence all incoming message alerts and toasts',
                  },
                ] as const
              ).map((item) => (
                <label
                  key={item.key}
                  className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 px-4 py-3 cursor-pointer"
                >
                  <div>
                    <p className="text-xs font-medium text-neutral-800 dark:text-neutral-200">{item.title}</p>
                    <p className="text-[11px] text-neutral-500">{item.desc}</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings[item.key]}
                    onChange={(e) => void updateSettings({ [item.key]: e.target.checked })}
                    className="h-4 w-4 accent-[#FF6B35]"
                  />
                </label>
              ))}
            </div>
          )}

          {tab === 'security' && (
            <div className="space-y-6">
              {/* Two-Step Verification */}
              <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-3">
                <h2 className="font-display text-sm font-semibold text-neutral-900 dark:text-neutral-100">
                  Two-Step Verification
                </h2>
                <p className="text-xs text-neutral-500">
                  Require a 6-digit numeric PIN whenever logging into your account.
                </p>
                <form onSubmit={handleTwoStepToggle} className="flex flex-wrap items-center gap-2">
                  {!user?.twoStepEnabled && (
                    <input
                      type="password"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      required
                      value={twoStepPin}
                      onChange={(e) => setTwoStepPin(e.target.value)}
                      placeholder="Enter 6-digit PIN"
                      className="rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-2 text-xs font-mono"
                    />
                  )}
                  <button
                    type="submit"
                    className={`rounded-lg px-4 py-2 text-xs font-medium ${
                      user?.twoStepEnabled
                        ? 'border border-red-300 text-red-600 dark:border-red-800 dark:text-red-400'
                        : 'bg-[#FF6B35] text-white hover:bg-[#e85a26]'
                    }`}
                  >
                    {user?.twoStepEnabled ? 'Disable Two-Step PIN' : 'Enable Two-Step PIN'}
                  </button>
                </form>
              </div>

              {/* Linked Devices */}
              <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="font-display text-sm font-semibold text-neutral-900 dark:text-neutral-100 flex items-center gap-2">
                    <Laptop className="h-4 w-4 text-[#FF6B35]" />
                    <span>Linked Devices &amp; Active Sessions ({sessions.length})</span>
                  </h2>
                  {sessions.length > 1 && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch('/api/v1/auth/sessions/revoke-all', { method: 'POST' });
                          await loadAuxData();
                        } catch (err) {
                          pushToast({
                            title: 'Action failed',
                            body: err instanceof Error ? err.message : 'Unable to revoke sessions',
                            tone: 'error',
                          });
                        }
                      }}
                      className="text-xs font-medium text-red-500 hover:underline"
                    >
                      Sign out all others
                    </button>
                  )}
                </div>

                <div className="space-y-2">
                  {sessions.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between rounded-lg border border-neutral-100 dark:border-neutral-800 px-3 py-2 text-xs"
                    >
                      <div>
                        <p className="font-medium text-neutral-900 dark:text-neutral-100">
                          {s.deviceName}{' '}
                          {s.isCurrent && <span className="text-[#FF6B35] font-semibold">(Current)</span>}
                        </p>
                        <p className="text-[11px] text-neutral-500">
                          Last active {new Date(s.lastActiveAt).toLocaleString()}
                        </p>
                      </div>
                      {!s.isCurrent && (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await apiFetch(`/api/v1/auth/sessions/${s.id}`, { method: 'DELETE' });
                              await loadAuxData();
                            } catch (err) {
                              pushToast({
                                title: 'Action failed',
                                body: err instanceof Error ? err.message : 'Unable to revoke session',
                                tone: 'error',
                              });
                            }
                          }}
                          className="text-xs text-red-500 hover:underline"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <form onSubmit={handleApproveQrLink} className="pt-2 border-t border-neutral-200 dark:border-neutral-800 space-y-2">
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300">
                    Link another browser (paste QR JSON payload)
                  </label>
                  <div className="flex gap-2">
                    <input
                      value={qrLinkInput}
                      onChange={(e) => setQrLinkInput(e.target.value)}
                      placeholder='{"type":"chatflow-link","linkId":...}'
                      className="flex-1 rounded-lg border border-neutral-200 dark:border-neutral-700 bg-transparent px-3 py-1.5 text-xs font-mono"
                    />
                    <button
                      type="submit"
                      className="rounded-lg bg-neutral-900 dark:bg-white px-3 py-1.5 text-xs font-medium text-white dark:text-neutral-900"
                    >
                      Approve Link
                    </button>
                  </div>
                </form>
              </div>

              {/* Account Deletion & Recovery Code */}
              <div className="rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/40 dark:bg-red-950/15 p-4 space-y-3">
                <h2 className="font-display text-sm font-semibold text-red-600 dark:text-red-400 flex items-center gap-2">
                  <Trash2 className="h-4 w-4" />
                  <span>Delete Account</span>
                </h2>
                {deletedRecoveryCode ? (
                  <div className="space-y-3 text-xs">
                    <p className="text-neutral-700 dark:text-neutral-200">
                      Your account has been scheduled for deletion and all active sessions were revoked. Save your
                      6-digit recovery code if you want to restore your account later:
                    </p>
                    <p className="font-mono text-lg font-bold tracking-widest text-[#FF6B35]">
                      {deletedRecoveryCode}
                    </p>
                    <button
                      type="button"
                      onClick={() => void finishDeletedSignOut()}
                      className="rounded-lg bg-red-600 px-4 py-2 text-xs font-medium text-white"
                    >
                      Complete Sign Out
                    </button>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <p className="text-xs text-neutral-600 dark:text-neutral-400">
                      Type <span className="font-mono font-semibold">DELETE</span> below to deactivate your account
                      and receive a one-time recovery code.
                    </p>
                    <div className="flex gap-2">
                      <input
                        value={confirmDeleteText}
                        onChange={(e) => setConfirmDeleteText(e.target.value)}
                        placeholder="Type DELETE"
                        className="rounded-lg border border-red-200 dark:border-red-900 bg-white dark:bg-[#101010] px-3 py-1.5 text-xs font-mono"
                      />
                      <button
                        type="button"
                        disabled={confirmDeleteText !== 'DELETE'}
                        onClick={() => void handleDeleteAccount()}
                        className="rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-medium text-white disabled:opacity-40"
                      >
                        Delete Account
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'storage' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between border-b border-neutral-200 dark:border-neutral-800 pb-3">
                <div>
                  <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                    Storage &amp; Media Usage
                  </h2>
                  <p className="text-xs text-neutral-500">Attachments stored across your conversations</p>
                </div>
                <span className="font-mono text-sm font-semibold text-[#FF6B35] tabular-nums">
                  {formatBytes(storage?.totalBytes ?? 0)}
                </span>
              </div>

              <div className="space-y-2">
                {(storage?.conversations ?? []).map((c) => (
                  <div
                    key={c.conversationId}
                    className="flex items-center justify-between rounded-xl border border-neutral-200 dark:border-neutral-800 px-4 py-3 text-xs"
                  >
                    <div>
                      <p className="font-medium text-neutral-900 dark:text-neutral-100">{c.title}</p>
                      <p className="text-neutral-500">{c.fileCount} files</p>
                    </div>
                    <span className="font-mono tabular-nums text-neutral-700 dark:text-neutral-300">
                      {formatBytes(c.totalBytes)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'ai' && settings && (
            <div className="space-y-4">
              <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 p-5 space-y-3">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-5 w-5 text-[#FF6B35]" />
                  <h2 className="font-display text-base font-semibold text-neutral-900 dark:text-neutral-100">
                    Optional AI Assistance
                  </h2>
                </div>
                <p className="text-xs text-neutral-600 dark:text-neutral-300 leading-relaxed">
                  ChatFlow disables AI processing by default. When explicitly enabled, you can manually invoke Smart
                  Replies, Message Translation, Grammar Check, Conversation Summary, Voice Transcription, or Spam
                  Screening. Message text is sent to the server-side model only when you click an AI action.
                </p>

                <div className="flex items-center justify-between pt-2 border-t border-neutral-100 dark:border-neutral-800">
                  <span className="text-xs font-medium text-neutral-900 dark:text-neutral-100">
                    Status:{' '}
                    <span className={settings.aiFeaturesEnabled ? 'text-emerald-500' : 'text-neutral-500'}>
                      {settings.aiFeaturesEnabled ? 'Enabled (Consent Granted)' : 'Disabled'}
                    </span>
                  </span>
                  {settings.aiFeaturesEnabled ? (
                    <button
                      type="button"
                      onClick={() => void updateSettings({ aiFeaturesEnabled: false, aiConsentGranted: false })}
                      className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-3.5 py-1.5 text-xs font-medium"
                    >
                      Disable AI Features
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowAiConsentConfirm(true)}
                      className="rounded-lg bg-[#FF6B35] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#e85a26]"
                    >
                      Review Consent &amp; Enable
                    </button>
                  )}
                </div>

                {showAiConsentConfirm && !settings.aiFeaturesEnabled && (
                  <div className="mt-3 rounded-xl bg-neutral-100 dark:bg-[#101010] border border-neutral-200 dark:border-neutral-700 p-4 space-y-3">
                    <p className="text-xs text-neutral-700 dark:text-neutral-200">
                      Confirm that you consent to sending selected chat snippets or audio to the AI assistant only
                      when manually requested by you. You can revoke this anytime.
                    </p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={async () => {
                          await updateSettings({ aiConsentGranted: true, aiFeaturesEnabled: true });
                          setShowAiConsentConfirm(false);
                        }}
                        className="rounded-lg bg-[#FF6B35] px-3.5 py-1.5 text-xs font-medium text-white"
                      >
                        I Consent — Enable
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowAiConsentConfirm(false)}
                        className="rounded-lg border border-neutral-300 dark:border-neutral-700 px-3 py-1.5 text-xs"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
