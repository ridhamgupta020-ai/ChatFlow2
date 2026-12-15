import React, { useEffect, useState } from 'react';
import { ExternalLink, MessageSquare, QrCode, RefreshCw, ShieldCheck } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { ApiError, apiFetch, setInMemoryToken } from '../lib/api';
import {
  consumeGoogleRedirectResult,
  GoogleAuthError,
  isEmbeddedIframe,
  mapFirebaseAuthError,
  signInWithGooglePopup,
  signInWithGoogleRedirect,
} from '../lib/googleAuth';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import type { AuthUser } from '../types/chatflow';

export const AuthScreen: React.FC = () => {
  const setUser = useChatStore((s) => s.setUser);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRedirectRecovery, setShowRedirectRecovery] = useState(false);
  const [showQrLink, setShowQrLink] = useState(false);

  const [qrSession, setQrSession] = useState<{
    linkId: string;
    linkSecret: string;
    qrPayload: string;
  } | null>(null);

  const inIframe = isEmbeddedIframe();
  const fullTabSignInUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/?google_redirect=1` : '/?google_redirect=1';

  const completeAuth = (token: string, user: AuthUser) => {
    setInMemoryToken(token);
    setUser(user);
    wsClient.connect();
  };

  const exchangeGoogleCredentials = async (googleAccessToken: string, idToken: string) => {
    const res = await apiFetch<{ accessToken: string; user: AuthUser }>('/api/v1/auth/google-exchange', {
      method: 'POST',
      body: JSON.stringify({
        googleAccessToken,
        idToken,
        deviceName: navigator.platform || 'Web Browser',
      }),
    });
    completeAuth(res.accessToken, res.user);
  };

  // Handle redirect return results, OAuth callback errors, or ?google_redirect=1 auto-redirect in full tab
  useEffect(() => {
    let cancelled = false;

    const checkRedirectAndParams = async () => {
      const params = new URLSearchParams(window.location.search);
      const authErrorParam = params.get('auth_error');
      if (authErrorParam) {
        setError(authErrorParam);
        setShowRedirectRecovery(true);
        window.history.replaceState({}, '', '/');
      }

      const wantsAutoRedirect = params.get('google_redirect') === '1';
      if (wantsAutoRedirect) {
        window.history.replaceState({}, '', '/');
      }

      try {
        const redirectCreds = await consumeGoogleRedirectResult();
        if (redirectCreds && !cancelled) {
          setLoading(true);
          await exchangeGoogleCredentials(redirectCreds.googleAccessToken, redirectCreds.idToken);
          return;
        }
      } catch (err) {
        if (!cancelled) {
          const mapped = err instanceof ApiError ? err : mapFirebaseAuthError(err);
          setError(mapped.message);
          setShowRedirectRecovery(true);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }

      if (wantsAutoRedirect && !isEmbeddedIframe() && !cancelled) {
        setLoading(true);
        try {
          await signInWithGoogleRedirect();
        } catch (err) {
          if (!cancelled) {
            const mapped = mapFirebaseAuthError(err);
            setError(mapped.message);
            setShowRedirectRecovery(true);
            setLoading(false);
          }
        }
      }
    };

    void checkRedirectAndParams();
    return () => {
      cancelled = true;
    };
  }, []);

  const handleGoogleSignIn = async () => {
    setError(null);
    setShowRedirectRecovery(false);
    setLoading(true);
    try {
      const { googleAccessToken, idToken } = await signInWithGooglePopup();
      await exchangeGoogleCredentials(googleAccessToken, idToken);
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
        setShowRedirectRecovery(false);
        return;
      }

      const authErr = err instanceof GoogleAuthError ? err : mapFirebaseAuthError(err);
      const autoFallbackCodes = new Set([
        'auth/popup-blocked',
        'auth/web-storage-unsupported',
        'auth/operation-not-supported-in-this-environment',
        'auth/unauthorized-domain',
      ]);

      // In a top-level browser/incognito tab, seamlessly fall back to a popup-free OAuth redirect
      if (!isEmbeddedIframe() && autoFallbackCodes.has(authErr.code)) {
        try {
          await signInWithGoogleRedirect();
          return;
        } catch (redirectErr) {
          const mappedRedirect = mapFirebaseAuthError(redirectErr);
          setError(mappedRedirect.message);
          setShowRedirectRecovery(true);
          return;
        }
      }

      setError(authErr.message);
      setShowRedirectRecovery(authErr.canUseRedirect || authErr.isPopupIssue);
    } finally {
      setLoading(false);
    }
  };

  const handleRedirectFallback = async () => {
    setError(null);
    setLoading(true);
    try {
      await signInWithGoogleRedirect();
    } catch (err) {
      const mapped = mapFirebaseAuthError(err);
      setError(mapped.message);
      setLoading(false);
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
                <dt className="font-semibold text-neutral-900 dark:text-neutral-100">Google Account Sign-In</dt>
                <dd className="text-neutral-600 dark:text-neutral-400">
                  Sign in exclusively with your verified Google account—no passwords or manual account setup required.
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
          ChatFlow Messaging Platform · Powered by Supabase &amp; WebRTC
        </p>
      </div>

      {/* Right Auth Form Column — Google Sign-In Only */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-12">
        <div className="w-full max-w-md space-y-6">
          <div>
            <h2 className="font-display text-2xl font-bold tracking-tight text-neutral-900 dark:text-neutral-100">
              Sign in to ChatFlow
            </h2>
            <p className="mt-1.5 text-sm text-neutral-600 dark:text-neutral-400">
              Continue with your Google account to start messaging.
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-xl border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-4 py-3 text-xs text-red-700 dark:text-red-300 space-y-2.5"
            >
              <p>{error}</p>
              {showRedirectRecovery && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {inIframe ? (
                    <a
                      href={fullTabSignInUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#FF6B35] hover:bg-[#e55a27] px-3 py-1.5 text-xs font-semibold text-white transition-colors"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>Open in full tab to sign in (no pop-ups)</span>
                    </a>
                  ) : (
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() => void handleRedirectFallback()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#FF6B35] hover:bg-[#e55a27] disabled:opacity-60 px-3 py-1.5 text-xs font-semibold text-white transition-colors"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Continue without pop-ups (Redirect)</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {!showQrLink ? (
            <div className="space-y-4">
              <button
                type="button"
                disabled={loading}
                onClick={() => void handleGoogleSignIn()}
                className="w-full flex items-center justify-center gap-3 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] hover:bg-neutral-50 dark:hover:bg-[#222222] disabled:opacity-60 py-3.5 px-5 text-sm font-semibold text-neutral-900 dark:text-neutral-100 shadow-xs transition-colors"
              >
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
                <span>{loading ? 'Signing in with Google...' : 'Continue with Google'}</span>
              </button>

              {inIframe && !error && (
                <div className="text-center">
                  <a
                    href={fullTabSignInUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs text-neutral-500 hover:text-[#FF6B35] transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>Pop-ups blocked? Open in full tab to sign in</span>
                  </a>
                </div>
              )}

              <div className="pt-1 text-center">
                <button
                  type="button"
                  onClick={() => {
                    setShowQrLink(true);
                    setError(null);
                    setShowRedirectRecovery(false);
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
