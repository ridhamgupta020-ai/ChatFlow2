import React, { useEffect, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import {
  Archive,
  CircleDashed,
  LogOut,
  MessageSquare,
  Moon,
  Phone,
  Settings,
  Shield,
  Star,
  Sun,
  Users,
  X,
} from 'lucide-react';
import { AdminDashboard } from './components/AdminDashboard';
import { AuthScreen } from './components/AuthScreen';
import { Avatar } from './components/Avatar';
import { CallOverlay } from './components/CallOverlay';
import { CallsView } from './components/CallsView';
import { CommunitiesView } from './components/CommunitiesView';
import { ConversationList } from './components/ConversationList';
import { MessageThread } from './components/MessageThread';
import { OfflineIndicator, PWAInstallButton } from './components/PWAWidgets';
import { RightInfoPanel } from './components/RightInfoPanel';
import { SettingsAndProfileView } from './components/SettingsAndProfileView';
import { StarredView } from './components/StarredView';
import { StatusView } from './components/StatusView';
import { ApiError, apiFetch, setInMemoryToken } from './lib/api';
import {
  cacheConversations,
  clearAllOfflinePrivateData,
  loadCachedConversations,
} from './lib/offlineStore';
import {
  AUTH_BROADCAST_CHANNEL,
  consumePendingOAuthUsername,
  mapSupabaseOAuthError,
  signOutSupabaseAuth,
} from './lib/supabaseAuth';
import { initSupabaseClient } from './lib/supabase';
import { wsClient } from './lib/wsClient';
import { useChatStore, type NavSection } from './store/useChatStore';
import type { AuthUser, ConversationSummary } from './types/chatflow';

const inFlightPkceExchanges = new Map<string, Promise<string | null>>();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function ChatFlowShell() {
  const {
    user,
    authChecked,
    theme,
    activeNav,
    conversations,
    selectedConversationId,
    rightPanelOpen,
    toasts,
    setUser,
    setAuthChecked,
    setTheme,
    setActiveNav,
    setConversations,
    upsertConversation,
    setSelectedConversationId,
    setRightPanelOpen,
    setActiveCall,
    dismissToast,
    pushToast,
    resetOnLogout,
  } = useChatStore();

  const [loadingConvs, setLoadingConvs] = useState(false);
  const exchangeInFlightRef = useRef<string | null>(null);
  const isOAuthCallback =
    typeof window !== 'undefined' && window.location.pathname === '/auth/supabase-callback';

  // Sync dark mode class with user/system preference
  useEffect(() => {
    const root = document.documentElement;
    const applyTheme = () => {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      const shouldBeDark = theme === 'dark' || (theme === 'system' && prefersDark);
      root.classList.toggle('dark', shouldBeDark);
    };
    applyTheme();
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', applyTheme);
    return () => mq.removeEventListener('change', applyTheme);
  }, [theme]);

  // Sync font size scale
  useEffect(() => {
    const size = user?.settings?.fontSize;
    document.documentElement.style.fontSize =
      size === 'small' ? '14px' : size === 'large' ? '17px' : '15.5px';
  }, [user?.settings?.fontSize]);

  // Handle Supabase OAuth callback page (/auth/supabase-callback)
  useEffect(() => {
    if (!isOAuthCallback) return;
    let cancelled = false;

    const broadcastAuthEvent = (payload: Record<string, unknown>) => {
      if (typeof BroadcastChannel !== 'undefined') {
        try {
          const ch = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
          ch.postMessage(payload);
          ch.close();
        } catch {
          // ignore
        }
      }
    };

    const finishCallback = async () => {
      try {
        const supa = await initSupabaseClient();
        if (!supa) throw new Error('Supabase client unavailable');

        const params = new URLSearchParams(window.location.search);
        const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
        const oauthError =
          params.get('error') ||
          hashParams.get('error') ||
          params.get('error_description') ||
          hashParams.get('error_description');
        const oauthDesc = params.get('error_description') || hashParams.get('error_description');

        if (oauthError) {
          const mapped = mapSupabaseOAuthError(oauthError, oauthDesc);
          broadcastAuthEvent({ type: 'CHATFLOW_SUPABASE_OAUTH_ERROR', error: mapped.message });
          if (window.opener) {
            window.opener.postMessage(
              { type: 'CHATFLOW_SUPABASE_OAUTH', error: mapped.message },
              window.location.origin,
            );
            window.close();
          } else if (!cancelled) {
            window.history.replaceState({}, '', `/?auth_error=${encodeURIComponent(mapped.message)}`);
          }
          return;
        }

        const code = params.get('code');
        let accessToken: string | null = null;
        if (code) {
          // Deduplicate PKCE exchange across React StrictMode double-mounts
          let pending = inFlightPkceExchanges.get(code);
          if (!pending) {
            pending = (async () => {
              const { data, error } = await supa.auth.exchangeCodeForSession(code);
              if (error) throw mapSupabaseOAuthError(error.message);
              return data.session?.access_token ?? null;
            })();
            inFlightPkceExchanges.set(code, pending);
          }
          accessToken = await pending;
        } else {
          const { data } = await supa.auth.getSession();
          accessToken = data.session?.access_token ?? null;
        }

        if (window.opener) {
          window.opener.postMessage(
            { type: 'CHATFLOW_SUPABASE_OAUTH', accessToken },
            window.location.origin,
          );
          window.close();
          return;
        }

        if (accessToken && !cancelled) {
          const preferredUsername = consumePendingOAuthUsername();
          const ex = await apiFetch<{ accessToken: string; user: AuthUser }>(
            '/api/v1/auth/supabase-exchange',
            {
              method: 'POST',
              body: JSON.stringify({
                supabaseAccessToken: accessToken,
                username: preferredUsername,
                redirectTo: '/auth/supabase-callback',
                deviceName: navigator.platform || 'Web Browser',
              }),
            },
          );
          setInMemoryToken(ex.accessToken);
          setUser(ex.user);
          wsClient.connect();
          broadcastAuthEvent({ type: 'CHATFLOW_SUPABASE_OAUTH_COMPLETE' });
          window.history.replaceState({}, '', '/');
        } else if (!cancelled) {
          const msg = 'Google Sign-In did not return an active session. Please try again.';
          broadcastAuthEvent({ type: 'CHATFLOW_SUPABASE_OAUTH_ERROR', error: msg });
          window.history.replaceState({}, '', `/?auth_error=${encodeURIComponent(msg)}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Google Sign-In callback failed';
        broadcastAuthEvent({ type: 'CHATFLOW_SUPABASE_OAUTH_ERROR', error: message });
        if (window.opener) {
          window.opener.postMessage(
            {
              type: 'CHATFLOW_SUPABASE_OAUTH',
              error: message,
            },
            window.location.origin,
          );
          window.close();
        } else if (!cancelled) {
          window.history.replaceState({}, '', `/?auth_error=${encodeURIComponent(message)}`);
        }
      } finally {
        if (!cancelled) setAuthChecked(true);
      }
    };

    void finishCallback();
    return () => {
      cancelled = true;
    };
  }, [isOAuthCallback, setAuthChecked, setUser]);

  // Bootstrap authenticated session via HttpOnly cookie or Supabase OAuth session,
  // and keep Supabase token refresh + sign-out synchronized.
  useEffect(() => {
    if (isOAuthCallback) return;
    let cancelled = false;
    let unsubscribeAuth: (() => void) | null = null;

    const exchangeSupabaseSession = async (accessToken: string) => {
      if (exchangeInFlightRef.current === accessToken) return;
      exchangeInFlightRef.current = accessToken;
      try {
        const preferredUsername = consumePendingOAuthUsername();
        const ex = await apiFetch<{ accessToken: string; user: AuthUser }>(
          '/api/v1/auth/supabase-exchange',
          {
            method: 'POST',
            body: JSON.stringify({
              supabaseAccessToken: accessToken,
              username: preferredUsername,
              deviceName: navigator.platform || 'Web Browser',
            }),
          },
        );
        if (!cancelled) {
          setInMemoryToken(ex.accessToken);
          setUser(ex.user);
          wsClient.connect();
        }
      } finally {
        if (exchangeInFlightRef.current === accessToken) {
          exchangeInFlightRef.current = null;
        }
      }
    };

    const bootstrap = async () => {
      try {
        const me = await apiFetch<{ user: AuthUser }>('/api/v1/auth/me');
        if (!cancelled) {
          setUser(me.user);
          wsClient.connect();
        }
      } catch {
        const supa = await initSupabaseClient();
        if (supa) {
          try {
            const { data } = await supa.auth.getSession();
            if (data.session?.access_token) {
              await exchangeSupabaseSession(data.session.access_token);
            }
          } catch {
            // stay on AuthScreen
          }
        }
      } finally {
        if (!cancelled) setAuthChecked(true);
      }

      const supa = await initSupabaseClient();
      if (supa && !cancelled) {
        const { data } = supa.auth.onAuthStateChange((event, session) => {
          if (cancelled) return;
          if (event === 'SIGNED_OUT') {
            wsClient.disconnect();
            setInMemoryToken(null);
            resetOnLogout();
            return;
          }
          if (
            (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') &&
            session?.access_token &&
            !useChatStore.getState().user
          ) {
            void exchangeSupabaseSession(session.access_token).catch(() => {});
          }
        });
        unsubscribeAuth = () => data.subscription.unsubscribe();
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
      unsubscribeAuth?.();
    };
  }, [isOAuthCallback, resetOnLogout, setAuthChecked, setUser]);

  // Load conversations once authenticated
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    setLoadingConvs(true);

    const load = async () => {
      try {
        const res = await apiFetch<{ conversations: ConversationSummary[] }>('/api/v1/conversations');
        if (!cancelled) {
          setConversations(res.conversations);
          void cacheConversations(res.conversations);
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 404)) {
          if (!cancelled) {
            wsClient.disconnect();
            setInMemoryToken(null);
            void clearAllOfflinePrivateData();
            resetOnLogout();
          }
          return;
        }
        const cached = await loadCachedConversations();
        if (!cancelled && cached.length > 0) {
          setConversations(cached);
        }
      } finally {
        if (!cancelled) setLoadingConvs(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [user?.id, setConversations, resetOnLogout]);

  // Auto-dismiss toasts
  useEffect(() => {
    if (toasts.length === 0) return;
    const timer = window.setTimeout(() => {
      dismissToast(toasts[0].id);
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [toasts, dismissToast]);

  const selectedConversation = conversations.find((c) => c.id === selectedConversationId) ?? null;

  const startCall = async (conv: ConversationSummary, callType: 'voice' | 'video') => {
    try {
      const res = await apiFetch<{ callId: string }>('/api/v1/calls', {
        method: 'POST',
        body: JSON.stringify({
          conversationId: conv.id,
          callType,
        }),
      });
      setActiveCall({
        callId: res.callId,
        conversationId: conv.id,
        peer: conv.peer,
        callType,
        direction: 'outgoing',
        status: 'ringing',
        startedAt: Date.now(),
      });
    } catch (err) {
      pushToast({
        title: 'Call could not start',
        body: err instanceof Error ? err.message : 'Unable to reach recipient',
        tone: 'error',
      });
    }
  };

  const startDirectCall = async (targetUserId: string, callType: 'voice' | 'video') => {
    try {
      const convRes = await apiFetch<{ conversation: ConversationSummary }>('/api/v1/conversations/direct', {
        method: 'POST',
        body: JSON.stringify({ targetUserId }),
      });
      upsertConversation(convRes.conversation);
      await startCall(convRes.conversation, callType);
    } catch (err) {
      pushToast({
        title: 'Call failed',
        body: err instanceof Error ? err.message : 'Unable to start direct call',
        tone: 'error',
      });
    }
  };

  const handleLogout = async () => {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST' });
    } catch {
      // continue local cleanup
    }
    await signOutSupabaseAuth();
    wsClient.disconnect();
    setInMemoryToken(null);
    await clearAllOfflinePrivateData();
    resetOnLogout();
  };

  const handleThemeToggle = async () => {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    if (user) {
      try {
        const res = await apiFetch<{ settings: AuthUser['settings'] }>('/api/v1/settings', {
          method: 'PATCH',
          body: JSON.stringify({ theme: next }),
        });
        setUser({ ...user, settings: res.settings });
      } catch {
        // ignore network failure
      }
    }
  };

  if (!authChecked) {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-white dark:bg-[#101010] text-neutral-500">
        <div className="flex items-center gap-3 text-sm font-medium">
          <span className="h-3 w-3 rounded-full bg-[#FF6B35] animate-pulse" />
          <span>Starting ChatFlow...</span>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <AuthScreen />
        <OfflineIndicator />
      </>
    );
  }

  const totalUnread = conversations.filter((c) => !c.isArchived).reduce((acc, c) => acc + c.unreadCount, 0);
  const archivedCount = conversations.filter((c) => c.isArchived).length;

  const navItems: Array<{
    id: NavSection;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  }> = [
    { id: 'chats', label: 'Chats', icon: <MessageSquare className="h-5 w-5" />, badge: totalUnread },
    { id: 'calls', label: 'Calls', icon: <Phone className="h-5 w-5" /> },
    { id: 'status', label: 'Status', icon: <CircleDashed className="h-5 w-5" /> },
    { id: 'communities', label: 'Communities', icon: <Users className="h-5 w-5" /> },
    { id: 'archived', label: 'Archived', icon: <Archive className="h-5 w-5" />, badge: archivedCount },
    { id: 'starred', label: 'Starred', icon: <Star className="h-5 w-5" /> },
  ];

  if (user.role === 'admin' || user.role === 'moderator') {
    navItems.push({ id: 'admin', label: 'Admin', icon: <Shield className="h-5 w-5" /> });
  }

  const isChatArea = activeNav === 'chats' || activeNav === 'archived';
  const showMobileThread = isChatArea && Boolean(selectedConversation);

  return (
    <div className="flex h-dvh w-full flex-col md:flex-row overflow-hidden bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100">
      {/* Desktop Left Navigation Rail */}
      <nav
        aria-label="Primary navigation"
        className="hidden md:flex w-[68px] shrink-0 flex-col items-center justify-between border-r border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#141414] py-4"
      >
        <div className="flex flex-col items-center gap-2">
          <div
            title="ChatFlow"
            className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[#FF6B35] text-white font-display font-bold text-base shadow-sm"
          >
            CF
          </div>

          {navItems.map((item) => {
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                title={item.label}
                aria-label={item.label}
                onClick={() => setActiveNav(item.id)}
                className={`relative flex h-11 w-11 items-center justify-center rounded-xl transition-colors ${
                  active
                    ? 'bg-[#FF6B35]/15 text-[#FF6B35]'
                    : 'text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 dark:text-neutral-400'
                }`}
              >
                {item.icon}
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="absolute -right-0.5 -top-0.5 min-w-[18px] rounded-full bg-[#FF6B35] px-1 py-0.2 text-center font-mono text-[10px] font-bold text-white">
                    {item.badge > 99 ? '99+' : item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-col items-center gap-2.5">
          <PWAInstallButton compact />

          <button
            type="button"
            title="Toggle theme"
            aria-label="Toggle theme"
            onClick={() => void handleThemeToggle()}
            className="flex h-10 w-10 items-center justify-center rounded-xl text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 dark:text-neutral-400"
          >
            {theme === 'dark' ? <Sun className="h-4.5 w-4.5" /> : <Moon className="h-4.5 w-4.5" />}
          </button>

          <button
            type="button"
            title="Settings"
            aria-label="Settings"
            onClick={() => setActiveNav('settings')}
            className={`flex h-10 w-10 items-center justify-center rounded-xl transition-colors ${
              activeNav === 'settings'
                ? 'bg-[#FF6B35]/15 text-[#FF6B35]'
                : 'text-neutral-500 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 dark:text-neutral-400'
            }`}
          >
            <Settings className="h-4.5 w-4.5" />
          </button>

          <button
            type="button"
            title="Profile"
            aria-label="Profile"
            onClick={() => setActiveNav('profile')}
            className={`rounded-full p-0.5 transition-all ${
              activeNav === 'profile' ? 'ring-2 ring-[#FF6B35]' : 'hover:opacity-90'
            }`}
          >
            <Avatar src={user.avatarUrl} name={user.displayName} size="sm" isOnline />
          </button>

          <button
            type="button"
            title="Sign out"
            aria-label="Sign out"
            onClick={() => void handleLogout()}
            className="flex h-10 w-10 items-center justify-center rounded-xl text-neutral-500 hover:bg-red-50 dark:hover:bg-red-950/30 hover:text-red-500"
          >
            <LogOut className="h-4.5 w-4.5" />
          </button>
        </div>
      </nav>

      {/* Main Workspace Area */}
      <main className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
        {isChatArea && (
          <>
            <div
              className={`${
                showMobileThread ? 'hidden md:flex' : 'flex'
              } w-full md:w-[330px] lg:w-[360px] shrink-0 flex-col border-r border-neutral-200 dark:border-neutral-800 bg-white dark:bg-[#101010]`}
            >
              {loadingConvs && conversations.length === 0 ? (
                <div className="flex flex-1 items-center justify-center text-xs text-neutral-500">
                  Loading conversations...
                </div>
              ) : (
                <ConversationList
                  archivedOnly={activeNav === 'archived'}
                  onSelectConversation={(id) => {
                    setSelectedConversationId(id);
                    setRightPanelOpen(false);
                  }}
                />
              )}
            </div>

            <div className={`${showMobileThread ? 'flex' : 'hidden md:flex'} flex-1 min-w-0 flex-col`}>
              {selectedConversation ? (
                <MessageThread
                  conversation={selectedConversation}
                  onBackMobile={() => setSelectedConversationId(null)}
                  onStartCall={(type) => void startCall(selectedConversation, type)}
                />
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center bg-neutral-50/50 dark:bg-[#101010] px-6 text-center">
                  <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#FF6B35]/12 text-[#FF6B35] font-display text-xl font-bold mb-4">
                    CF
                  </div>
                  <h2 className="font-display text-lg font-semibold text-neutral-900 dark:text-neutral-100">
                    Connect. Communicate. Stay Close.
                  </h2>
                  <p className="mt-1.5 max-w-sm text-xs text-neutral-500 dark:text-neutral-400 leading-relaxed">
                    Select a conversation on the left or start a new direct message or group chat to begin.
                  </p>
                </div>
              )}
            </div>

            {selectedConversation && rightPanelOpen && (
              <RightInfoPanel
                conversation={selectedConversation}
                onClose={() => setRightPanelOpen(false)}
              />
            )}
          </>
        )}

        {activeNav === 'calls' && <CallsView onStartDirectCall={(uid, type) => void startDirectCall(uid, type)} />}
        {activeNav === 'status' && <StatusView />}
        {activeNav === 'communities' && <CommunitiesView />}
        {activeNav === 'starred' && <StarredView />}
        {activeNav === 'settings' && <SettingsAndProfileView initialTab="appearance" />}
        {activeNav === 'profile' && <SettingsAndProfileView initialTab="profile" />}
        {activeNav === 'admin' && <AdminDashboard />}
      </main>

      {/* Mobile Bottom Navigation Bar */}
      {!showMobileThread && (
        <nav
          aria-label="Mobile navigation"
          className="flex md:hidden items-center justify-around border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#141414] px-2 py-1.5 shrink-0"
        >
          {(
            [
              { id: 'chats', label: 'Chats', icon: <MessageSquare className="h-5 w-5" /> },
              { id: 'calls', label: 'Calls', icon: <Phone className="h-5 w-5" /> },
              { id: 'status', label: 'Status', icon: <CircleDashed className="h-5 w-5" /> },
              { id: 'communities', label: 'Spaces', icon: <Users className="h-5 w-5" /> },
              { id: 'settings', label: 'Settings', icon: <Settings className="h-5 w-5" /> },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveNav(item.id)}
              className={`flex flex-col items-center gap-0.5 rounded-lg px-2.5 py-1 text-[10px] font-medium ${
                activeNav === item.id ? 'text-[#FF6B35]' : 'text-neutral-500 dark:text-neutral-400'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
      )}

      {/* Global Calling Overlay, Offline Banner, and Toasts */}
      <CallOverlay />
      <OfflineIndicator />

      {toasts.length > 0 && (
        <div className="fixed bottom-16 md:bottom-4 right-4 z-50 flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)]">
          {toasts.map((t) => (
            <div
              key={t.id}
              role="status"
              className={`flex items-start justify-between gap-3 rounded-xl border px-3.5 py-3 shadow-lg bg-white dark:bg-[#181818] ${
                t.tone === 'error'
                  ? 'border-red-300 dark:border-red-800'
                  : t.tone === 'success'
                    ? 'border-emerald-300 dark:border-emerald-800'
                    : 'border-neutral-200 dark:border-neutral-800'
              }`}
            >
              <div className="min-w-0">
                <p className="text-xs font-semibold text-neutral-900 dark:text-neutral-100">{t.title}</p>
                {t.body && <p className="text-[11px] text-neutral-500 dark:text-neutral-400 mt-0.5 truncate">{t.body}</p>}
              </div>
              <button
                type="button"
                onClick={() => dismissToast(t.id)}
                className="text-neutral-400 hover:text-neutral-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ChatFlowShell />
      </BrowserRouter>
    </QueryClientProvider>
  );
}
