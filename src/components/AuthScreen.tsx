import React, { useEffect, useState } from 'react';
import { ExternalLink, Loader2, MessageSquare, QrCode, ShieldCheck, Sparkles, UserPlus } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { ApiError, apiFetch, setInMemoryToken } from '../lib/api';
import {
  AUTH_BROADCAST_CHANNEL,
  initiateSupabaseGoogleOAuth,
  isEmbeddedIframe,
  prepareSupabaseGoogleOAuthUrl,
  setPendingOAuthUsername,
  SupabaseAuthError,
} from '../lib/supabaseAuth';
import { initSupabaseClient } from '../lib/supabase';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import type { AuthUser } from '../types/chatflow';

type AuthMode = 'login' | 'register';

export const AuthScreen: React.FC = () => {
  const setUser = useChatStore((s) => s.setUser);
  const [mode, setMode] = useState<AuthMode>('login');
  const [preferredUsername, setPreferredUsername] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showQrLink, setShowQrLink] = useState(false);
  const [iframeOAuthUrl, setIframeOAuthUrl] = useState<string | null>(null);
  const [awaitingTabAuth, setAwaitingTabAuth] = useState(false);

  const [qrSession, setQrSession] = useState<{
    linkId: string;
    linkSecret: string;
    qrPayload: string;
  } | null>(null);

  const inIframe = isEmbeddedIframe();
  const fullTabFallbackUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/?google_redirect=1` : '/?google_redirect=1';

  const completeAuth = (token: string, user: AuthUser) => {
    setInMemoryToken(token);
    setUser(user);
    wsClient.connect();
  };

  // Handle ?auth_error=..., ?google_redirect=1 auto-start, and iframe OAuth URL preloading
  useEffect(() => {
    let cancelled = false;

    const init = async () => {
      const params = new URLSearchParams(window.location.search);
      const authErrorParam = params.get('auth_error');
      const wantsAutoRedirect = params.get('google_redirect') === '1';

      if (authErrorParam || wantsAutoRedirect) {
        window.history.replaceState({}, '', '/');
      }

      if (authErrorParam && !cancelled) {
        setError(authErrorParam);
      }

      if (wantsAutoRedirect && !isEmbeddedIframe() && !cancelled) {
        setLoading(true);
        try {
          await initiateSupabaseGoogleOAuth();
          return;
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Unable to start Google Sign-In');
            setLoading(false);
          }
        }
      }

      if (isEmbeddedIframe() && !cancelled) {
        try {
          const url = await prepareSupabaseGoogleOAuthUrl();
          if (!cancelled) {
            setIframeOAuthUrl(url);
          }
        } catch {
          // Will fall back to fullTabFallbackUrl or button click handler
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
    };
  }, []);

  // Listen for completed Supabase Google OAuth from a newly opened tab
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let cancelled = false;

    const channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
    channel.onmessage = async (event: MessageEvent<{ type?: string; error?: string }>) => {
      if (cancelled) return;
      if (event.data?.type === 'CHATFLOW_SUPABASE_OAUTH_ERROR' && event.data.error) {
        setError(event.data.error);
        setAwaitingTabAuth(false);
        setLoading(false);
        return;
      }
      if (event.data?.type === 'CHATFLOW_SUPABASE_OAUTH_COMPLETE') {
        setLoading(true);
        try {
          const supa = await initSupabaseClient();
          const { data } = (await supa?.auth.getSession()) ?? { data: { session: null } };
          if (data.session?.access_token) {
            const ex = await apiFetch<{ accessToken: string; user: AuthUser }>(
              '/api/v1/auth/supabase-exchange',
              {
                method: 'POST',
                body: JSON.stringify({
                  supabaseAccessToken: data.session.access_token,
                  deviceName: navigator.platform || 'Web Browser',
                }),
              },
            );
            if (!cancelled) {
              completeAuth(ex.accessToken, ex.user);
            }
          }
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : 'Failed to complete Google sign-in');
          }
        } finally {
          if (!cancelled) {
            setAwaitingTabAuth(false);
            setLoading(false);
          }
        }
      }
    };

    return () => {
      cancelled = true;
      channel.close();
    };
  }, []);

  const handleUsernameChange = (value: string) => {
    const cleaned = value.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24);
    setPreferredUsername(cleaned);
    setPendingOAuthUsername(cleaned);
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    if (mode === 'register' && preferredUsername && !/^[a-z0-9_]{3,24}$/.test(preferredUsername)) {
      setError('Username must be 3–24 characters using letters, numbers, or underscores.');
      return;
    }

    setLoading(true);
    try {
      await initiateSupabaseGoogleOAuth({
        preferredUsername: mode === 'register' ? preferredUsername : undefined,
      });
    } catch (err) {
      setLoading(false);
      if (err instanceof ApiError || err instanceof SupabaseAuthError) {
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to start Google Sign-In');
      }
    }
  };

  // Optional QR pairing for already-signed-in account
  useEffect(() => {
    if (!showQrLink) return;
    let cancelled = false;
    let pollTimer: number | null = null;

    const startQr = async () => {
      try {
        const created = await apiFetch<{ linkId: string; linkSecret: string; qrPayload: string }>(
          '/api/v1/auth/qr-link/create',
          {
            method: 'POST',
            body: JSON.stringify({ deviceName: navigator.platform || 'Linked Browser' }),
          },
        );
        if (cancelled) return;
        setQrSession(created);

        pollTimer = window.setInterval(async () => {
          try {
            const st = await apiFetch<{ status: string; accessToken?: string; user?: AuthUser }>(
              `/api/v1/auth/qr-link/${created.linkId}/status?secret=${encodeURIComponent(created.linkSecret)}`,
            );
            if (st.status === 'approved' && st.accessToken && st.user) {
              if (pollTimer) window.clearInterval(pollTimer);
              completeAuth(st.accessToken, st.user);
            }
          } catch {
            // keep polling until expired
          }
        }, 2500);
      } catch {
        if (!cancelled) setError('Could not generate QR link challenge');
      }
    };

    void startQr();
    return () => {
      cancelled = true;
      if (pollTimer !== null) window.clearInterval(pollTimer);
    };
  }, [showQrLink]);

  const googleButtonContent = (
    <>
      {loading ? (
        <Loader2 className="h-5 w-5 animate-spin text-[#FF6B35]" />
      ) : (
        <svg aria-hidden="true" className="h-5 w-5 shrink-0" viewBox="0 0 48 48">
          <path
            fill="#EA4335"
            d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
          />
          <path
            fill="#4285F4"
            d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
          />
          <path
            fill="#FBBC05"
            d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
          />
          <path
            fill="#34A853"
            d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
          />
        </svg>
      )}
      <span>
        {loading
          ? 'Redirecting to Google...'
          : awaitingTabAuth
            ? 'Continue with Google (Waiting for tab...)'
            : 'Continue with Google'}
      </span>
    </>
  );

  return (
    <div className="min-h-screen w-full bg-white dark:bg-[#101010] text-neutral-900 dark:text-neutral-100 flex flex-col lg:flex-row">
      {/* Left Brand Column */}
      <div className="lg:w-5/12 bg-neutral-50 dark:bg-[#181818] border-b lg:border-b-0 lg:border-r border-neutral-200 dark:border-neutral-800 p-8 lg:p-14 flex flex-col justify-between">
        <div>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#FF6B35] text-white">
              <MessageSquare className="h-5 w-5" />
            </div>
            <span className="font-display text-xl font-bold tracking-tight">ChatFlow</span>
          </div>

          <h1 className="mt-10 font-display text-3xl lg:text-4xl font-bold tracking-tight text-balance">
            Connect. Communicate. Stay Close.
          </h1>
          <p className="mt-4 text-sm lg:text-base text-neutral-600 dark:text-neutral-400 leading-relaxed max-w-md">
            Fast, reliable messaging with live delivery receipts, encrypted transport, WebRTC voice and video calling,
            communities, and 24-hour status updates.
          </p>

          <dl className="mt-10 space-y-5 border-t border-neutral-200 dark:border-neutral-800 pt-8 text-sm">
            <div className="flex items-start gap-3">
              <ShieldCheck className="h-5 w-5 text-[#FF6B35] shrink-0 mt-0.5" />
              <div>
                <dt className="font-semibold text-neutral-900 dark:text-neutral-100">Supabase Google OAuth</dt>
                <dd className="text-neutral-600 dark:text-neutral-400">
                  Sign in or create your ChatFlow profile securely with Google—automatic profile creation and persistent
                  sessions included.
                </dd>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <QrCode className="h-5 w-5 text-[#FF6B35] shrink-0 mt-0.5" />
              <div>
                <dt className="font-semibold text-neutral-900 dark:text-neutral-100">Multi-device synchronization</dt>
                <dd className="text-neutral-600 dark:text-neutral-400">
                  Review active sessions, sync missed messages automatically, and stay connected across desktop and
                  mobile.
                </dd>
              </div>
            </div>
          </dl>
        </div>

        <p className="mt-10 text-xs text-neutral-500 dark:text-neutral-500">
          ChatFlow Messaging Platform · Powered by Supabase Auth &amp; WebRTC
        </p>
      </div>

      {/* Right Auth Column — Login & Registration powered by Supabase Google OAuth */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-12">
        <div className="w-full max-w-md space-y-6">
          {/* Login / Register Mode Switcher */}
          {!showQrLink && (
            <div
              role="tablist"
              aria-label="Authentication mode"
              className="grid grid-cols-2 rounded-xl bg-neutral-100 dark:bg-[#181818] p-1 border border-neutral-200 dark:border-neutral-800"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={`rounded-lg py-2 text-xs font-semibold transition-colors ${
                  mode === 'login'
                    ? 'bg-[#FF6B35] text-white shadow-xs'
                    : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-colors ${
                  mode === 'register'
                    ? 'bg-[#FF6B35] text-white shadow-xs'
                    : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100'
                }`}
              >
                <UserPlus className="h-3.5 w-3.5" />
                <span>Create Account</span>
              </button>
            </div>
          )}

          <div>
            <h2 className="font-display text-2xl font-bold tracking-tight text-neutral-900 dark:text-neutral-100">
              {showQrLink
                ? 'Link Signed-In Device'
                : mode === 'register'
                  ? 'Create your ChatFlow account'
                  : 'Sign in to ChatFlow'}
            </h2>
            <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
              {showQrLink
                ? 'Approve this browser from your already-signed-in device.'
                : mode === 'register'
                  ? 'Your profile, @username, and avatar are created automatically with Google.'
                  : 'Continue with your Google account to start messaging.'}
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-xs text-red-700 dark:text-red-300 space-y-2"
            >
              <p>{error}</p>
            </div>
          )}

          {awaitingTabAuth && !error && (
            <div className="rounded-xl border border-[#FF6B35]/30 bg-[#FF6B35]/10 px-4 py-3 text-xs text-neutral-800 dark:text-neutral-200">
              Complete Google Sign-In in the opened browser tab—this view will sign you in automatically once finished.
            </div>
          )}

          {!showQrLink ? (
            <div className="space-y-4">
              {mode === 'register' && (
                <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-3.5 space-y-1.5">
                  <label
                    htmlFor="register-username"
                    className="flex items-center gap-1.5 text-xs font-semibold text-neutral-700 dark:text-neutral-300"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-[#FF6B35]" />
                    <span>Preferred @username (optional)</span>
                  </label>
                  <div className="flex items-center rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#101010] px-3 py-2">
                    <span className="text-xs font-mono text-neutral-400 mr-1">@</span>
                    <input
                      id="register-username"
                      type="text"
                      value={preferredUsername}
                      onChange={(e) => handleUsernameChange(e.target.value)}
                      placeholder="auto_generated_from_google"
                      maxLength={24}
                      className="w-full bg-transparent text-xs text-neutral-900 dark:text-neutral-100 placeholder:text-neutral-400 focus:outline-hidden"
                    />
                  </div>
                  <p className="text-[11px] text-neutral-500">
                    Leave blank to auto-generate a unique handle, or customize anytime in Settings.
                  </p>
                </div>
              )}

              {inIframe && iframeOAuthUrl ? (
                <a
                  href={iframeOAuthUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    setError(null);
                    setPendingOAuthUsername(mode === 'register' ? preferredUsername : '');
                    setAwaitingTabAuth(true);
                  }}
                  className="w-full flex items-center justify-center gap-3 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] hover:bg-neutral-50 dark:hover:bg-[#222222] py-3.5 px-5 text-sm font-semibold text-neutral-900 dark:text-neutral-100 shadow-xs transition-colors"
                >
                  {googleButtonContent}
                </a>
              ) : (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void handleGoogleSignIn()}
                  className="w-full flex items-center justify-center gap-3 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] hover:bg-neutral-50 dark:hover:bg-[#222222] disabled:opacity-60 py-3.5 px-5 text-sm font-semibold text-neutral-900 dark:text-neutral-100 shadow-xs transition-colors"
                >
                  {googleButtonContent}
                </button>
              )}

              {inIframe && (
                <div className="text-center">
                  <a
                    href={fullTabFallbackUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => setAwaitingTabAuth(true)}
                    className="inline-flex items-center gap-1.5 text-xs text-neutral-500 hover:text-[#FF6B35] transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>Open ChatFlow in a full tab</span>
                  </a>
                </div>
              )}

              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setShowQrLink(true);
                    setError(null);
                  }}
                  className="inline-flex items-center gap-1.5 text-xs text-neutral-500 hover:text-[#FF6B35] transition-colors"
                >
                  <QrCode className="h-3.5 w-3.5" />
                  <span>Link a signed-in device with QR</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-6 text-center space-y-4">
              <p className="text-xs text-neutral-600 dark:text-neutral-300">
                On a device already signed into ChatFlow with Google, open Settings → Devices &amp; Security and paste
                the QR pair payload below.
              </p>
              <div className="inline-flex rounded-xl bg-white p-4 border border-neutral-200">
                {qrSession ? (
                  <QRCodeSVG value={qrSession.qrPayload} size={172} />
                ) : (
                  <div className="h-[172px] w-[172px] flex items-center justify-center text-xs text-neutral-400">
                    Generating QR...
                  </div>
                )}
              </div>
              {qrSession && (
                <div className="text-left rounded-lg bg-white dark:bg-[#101010] border border-neutral-200 dark:border-neutral-800 p-3 text-xs font-mono">
                  <div className="text-neutral-500">Manual Pair ID:</div>
                  <div className="truncate text-neutral-900 dark:text-neutral-100">{qrSession.linkId}</div>
                  <div className="mt-1 text-neutral-500">Secret:</div>
                  <div className="truncate text-neutral-900 dark:text-neutral-100">{qrSession.linkSecret}</div>
                </div>
              )}
              <button
                type="button"
                onClick={() => setShowQrLink(false)}
                className="text-xs font-medium text-[#FF6B35] hover:underline"
              >
                Back to Google Sign-In
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
