import React, { useEffect, useState } from 'react';
import { ArrowRight, KeyRound, Mail, MessageSquare, Phone, QrCode, RotateCcw, ShieldCheck } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { ApiError, apiFetch, setInMemoryToken } from '../lib/api';
import { getSupabaseClient, isSupabaseClientConfigured } from '../lib/supabase';
import { wsClient } from '../lib/wsClient';
import { useChatStore } from '../store/useChatStore';
import type { AuthUser } from '../types/chatflow';

type AuthTab = 'login' | 'register' | 'phone' | 'qr' | 'recover';

export const AuthScreen: React.FC = () => {
  const setUser = useChatStore((s) => s.setUser);
  const [tab, setTab] = useState<AuthTab>('login');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Login state
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [requiresTwoStep, setRequiresTwoStep] = useState(false);
  const [twoStepPin, setTwoStepPin] = useState('');

  // Register state
  const [regEmail, setRegEmail] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regDisplayName, setRegDisplayName] = useState('');
  const [regPassword, setRegPassword] = useState('');

  // Phone OTP state
  const [otpPhone, setOtpPhone] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [previewOtp, setPreviewOtp] = useState<string | null>(null);

  // QR Linking state
  const [qrSession, setQrSession] = useState<{
    linkId: string;
    linkSecret: string;
    qrPayload: string;
  } | null>(null);

  // Recover state
  const [recoverIdentifier, setRecoverIdentifier] = useState('');
  const [recoverCode, setRecoverCode] = useState('');

  const completeAuth = (token: string, user: AuthUser) => {
    setInMemoryToken(token);
    setUser(user);
    wsClient.connect();
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{
        requiresTwoStep?: boolean;
        accessToken?: string;
        user?: AuthUser;
      }>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          identifier,
          password,
          twoStepPin: requiresTwoStep ? twoStepPin : undefined,
          deviceName: navigator.platform || 'Web Browser',
        }),
      });
      if (res.requiresTwoStep) {
        setRequiresTwoStep(true);
        setNotice('Enter your 6-digit two-step verification PIN to finish signing in.');
      } else if (res.accessToken && res.user) {
        completeAuth(res.accessToken, res.user);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed');
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ accessToken: string; user: AuthUser }>('/api/v1/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          email: regEmail || undefined,
          phone: regPhone || undefined,
          username: regUsername,
          displayName: regDisplayName,
          password: regPassword,
          deviceName: navigator.platform || 'Web Browser',
        }),
      });
      completeAuth(res.accessToken, res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Registration failed');
    } finally {
      setLoading(false);
    }
  };

  const handleRequestOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ sent: boolean; deliveryMode: string; previewCode?: string }>(
        '/api/v1/auth/phone/request-otp',
        {
          method: 'POST',
          body: JSON.stringify({ phone: otpPhone }),
        },
      );
      setOtpSent(true);
      if (res.previewCode) {
        setPreviewOtp(res.previewCode);
        setNotice(`SMS gateway is not configured in preview. Verification code: ${res.previewCode}`);
      } else {
        setNotice('Verification code sent via SMS.');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not send OTP');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ accessToken: string; user: AuthUser }>('/api/v1/auth/phone/verify-otp', {
        method: 'POST',
        body: JSON.stringify({
          phone: otpPhone,
          code: otpCode,
          deviceName: navigator.platform || 'Web Browser',
        }),
      });
      completeAuth(res.accessToken, res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'OTP verification failed');
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleSignIn = async () => {
    const supa = getSupabaseClient();
    if (!supa) {
      setError('Google Sign-In requires Supabase client credentials in environment configuration.');
      return;
    }
    setError(null);
    const { error: oauthErr } = await supa.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin },
    });
    if (oauthErr) {
      setError(oauthErr.message);
    }
  };

  // QR Device Link creation and polling
  useEffect(() => {
    if (tab !== 'qr') return;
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
  }, [tab]);

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ accessToken: string; user: AuthUser }>('/api/v1/auth/account/recover', {
        method: 'POST',
        body: JSON.stringify({ identifier: recoverIdentifier, recoveryCode: recoverCode }),
      });
      completeAuth(res.accessToken, res.user);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Account recovery failed');
    } finally {
      setLoading(false);
    }
  };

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
            Fast, reliable messaging with live delivery receipts, encrypted transport, WebRTC voice and video calling, communities, and 24-hour status updates.
          </p>

          <dl className="mt-10 space-y-5 border-t border-neutral-200 dark:border-neutral-800 pt-8 text-sm">
            <div className="flex items-start gap-3">
              <ShieldCheck className="h-5 w-5 text-[#FF6B35] shrink-0 mt-0.5" />
              <div>
                <dt className="font-semibold text-neutral-900 dark:text-neutral-100">Privacy-first controls</dt>
                <dd className="text-neutral-600 dark:text-neutral-400">
                  Granular visibility for last seen, profile photo, read receipts, and disappearing threads enforced on the server.
                </dd>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <QrCode className="h-5 w-5 text-[#FF6B35] shrink-0 mt-0.5" />
              <div>
                <dt className="font-semibold text-neutral-900 dark:text-neutral-100">Multi-device synchronization</dt>
                <dd className="text-neutral-600 dark:text-neutral-400">
                  Link additional browsers via QR verification, review active sessions, and sync missed messages automatically.
                </dd>
              </div>
            </div>
          </dl>
        </div>

        <p className="mt-10 text-xs text-neutral-500 dark:text-neutral-500">
          ChatFlow Messaging Platform · Real-time WebSockets & WebRTC
        </p>
      </div>

      {/* Right Auth Form Column */}
      <div className="flex-1 flex items-center justify-center p-6 sm:p-12">
        <div className="w-full max-w-md">
          <div
            role="tablist"
            aria-label="Authentication methods"
            className="grid grid-cols-4 gap-1 rounded-lg bg-neutral-100 dark:bg-[#181818] p-1 border border-neutral-200 dark:border-neutral-800"
          >
            {[
              { id: 'login', label: 'Sign In' },
              { id: 'register', label: 'Create' },
              { id: 'phone', label: 'Phone OTP' },
              { id: 'qr', label: 'Link QR' },
            ].map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => {
                  setTab(item.id as AuthTab);
                  setError(null);
                  setNotice(null);
                }}
                className={`rounded-md py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                  tab === item.id
                    ? 'bg-white dark:bg-[#242424] text-neutral-900 dark:text-white shadow-sm'
                    : 'text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-200'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          {error && (
            <div role="alert" className="mt-4 rounded-lg border border-red-300 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          {notice && (
            <div role="status" className="mt-4 rounded-lg border border-amber-300 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
              {notice}
            </div>
          )}

          {tab === 'login' && (
            <form onSubmit={handleLogin} className="mt-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Email, Username, or Phone
                </label>
                <input
                  type="text"
                  required
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="you@domain.com or @username"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2.5 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Password
                </label>
                <input
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2.5 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
              </div>

              {requiresTwoStep && (
                <div>
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                    Two-Step Verification PIN
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={twoStepPin}
                    onChange={(e) => setTwoStepPin(e.target.value)}
                    placeholder="6-digit PIN"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2.5 text-sm font-mono tracking-widest focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full flex items-center justify-center gap-2 rounded-lg bg-[#FF6B35] hover:bg-[#e85a26] disabled:opacity-60 py-2.5 px-4 text-sm font-semibold text-white transition-colors"
              >
                <span>{loading ? 'Signing in...' : 'Sign In to ChatFlow'}</span>
                <ArrowRight className="h-4 w-4" />
              </button>

              {isSupabaseClientConfigured() && (
                <button
                  type="button"
                  onClick={() => void handleGoogleSignIn()}
                  className="w-full flex items-center justify-center gap-2 rounded-lg border border-neutral-300 dark:border-neutral-700 hover:bg-neutral-50 dark:hover:bg-[#181818] py-2.5 px-4 text-sm font-medium transition-colors"
                >
                  <Mail className="h-4 w-4 text-[#FF6B35]" />
                  <span>Continue with Google</span>
                </button>
              )}

              <div className="pt-2 flex items-center justify-between text-xs text-neutral-500">
                <button
                  type="button"
                  onClick={() => setTab('recover')}
                  className="inline-flex items-center gap-1 hover:text-[#FF6B35]"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Recover deleted account</span>
                </button>
              </div>
            </form>
          )}

          {tab === 'register' && (
            <form onSubmit={handleRegister} className="mt-6 space-y-3.5">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                    Display Name
                  </label>
                  <input
                    type="text"
                    required
                    value={regDisplayName}
                    onChange={(e) => setRegDisplayName(e.target.value)}
                    placeholder="Alex Rivera"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                    Username
                  </label>
                  <input
                    type="text"
                    required
                    pattern="[a-zA-Z0-9_]{3,24}"
                    value={regUsername}
                    onChange={(e) => setRegUsername(e.target.value)}
                    placeholder="alex_r"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                  Email Address
                </label>
                <input
                  type="email"
                  value={regEmail}
                  onChange={(e) => setRegEmail(e.target.value)}
                  placeholder="alex@example.com"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                  Phone Number (optional if email provided)
                </label>
                <input
                  type="tel"
                  value={regPhone}
                  onChange={(e) => setRegPhone(e.target.value)}
                  placeholder="+14155550199"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">
                  Password (min 8 characters)
                </label>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={regPassword}
                  onChange={(e) => setRegPassword(e.target.value)}
                  placeholder="Create a strong password"
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full flex items-center justify-center gap-2 rounded-lg bg-[#FF6B35] hover:bg-[#e85a26] disabled:opacity-60 py-2.5 px-4 text-sm font-semibold text-white transition-colors"
              >
                <span>{loading ? 'Creating Account...' : 'Create ChatFlow Account'}</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            </form>
          )}

          {tab === 'phone' && (
            <form onSubmit={otpSent ? handleVerifyOtp : handleRequestOtp} className="mt-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Phone Number
                </label>
                <div className="relative">
                  <Phone className="absolute left-3 top-3 h-4 w-4 text-neutral-400" />
                  <input
                    type="tel"
                    required
                    disabled={otpSent}
                    value={otpPhone}
                    onChange={(e) => setOtpPhone(e.target.value)}
                    placeholder="+14155550199"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] pl-9 pr-3.5 py-2.5 text-sm focus:border-[#FF6B35] focus:outline-none disabled:opacity-60"
                  />
                </div>
              </div>

              {otpSent && (
                <div>
                  <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                    6-Digit OTP Code {previewOtp ? `(Preview: ${previewOtp})` : ''}
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    placeholder="000000"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2.5 text-sm font-mono tracking-widest focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full rounded-lg bg-[#FF6B35] hover:bg-[#e85a26] disabled:opacity-60 py-2.5 px-4 text-sm font-semibold text-white transition-colors"
              >
                {loading ? 'Processing...' : otpSent ? 'Verify Code & Sign In' : 'Send One-Time Code'}
              </button>

              {otpSent && (
                <button
                  type="button"
                  onClick={() => {
                    setOtpSent(false);
                    setOtpCode('');
                    setPreviewOtp(null);
                  }}
                  className="w-full text-xs text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200"
                >
                  Use a different phone number
                </button>
              )}
            </form>
          )}

          {tab === 'qr' && (
            <div className="mt-6 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-[#181818] p-6 text-center">
              <p className="text-sm font-medium text-neutral-900 dark:text-neutral-100">
                Link this browser to an active ChatFlow session
              </p>
              <p className="mt-1 text-xs text-neutral-500 dark:text-neutral-400">
                Open Settings &gt; Linked Devices on your signed-in device and enter or scan this pairing code.
              </p>
              <div className="mt-5 inline-flex rounded-xl bg-white p-4 border border-neutral-200">
                {qrSession ? (
                  <QRCodeSVG value={qrSession.qrPayload} size={172} />
                ) : (
                  <div className="h-[172px] w-[172px] flex items-center justify-center text-xs text-neutral-400">
                    Generating QR...
                  </div>
                )}
              </div>
              {qrSession && (
                <div className="mt-4 text-left rounded-lg bg-white dark:bg-[#101010] border border-neutral-200 dark:border-neutral-800 p-3 text-xs font-mono">
                  <div className="text-neutral-500">Manual Pair ID:</div>
                  <div className="truncate text-neutral-900 dark:text-neutral-100">{qrSession.linkId}</div>
                  <div className="mt-1 text-neutral-500">Secret:</div>
                  <div className="truncate text-neutral-900 dark:text-neutral-100">{qrSession.linkSecret}</div>
                </div>
              )}
            </div>
          )}

          {tab === 'recover' && (
            <form onSubmit={handleRecover} className="mt-6 space-y-4">
              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Email, Username, or Phone
                </label>
                <input
                  type="text"
                  required
                  value={recoverIdentifier}
                  onChange={(e) => setRecoverIdentifier(e.target.value)}
                  className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] px-3.5 py-2.5 text-sm focus:border-[#FF6B35] focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">
                  Account Recovery Code
                </label>
                <div className="relative">
                  <KeyRound className="absolute left-3 top-3 h-4 w-4 text-neutral-400" />
                  <input
                    type="text"
                    required
                    value={recoverCode}
                    onChange={(e) => setRecoverCode(e.target.value)}
                    placeholder="6-digit recovery code"
                    className="w-full rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-[#181818] pl-9 pr-3.5 py-2.5 text-sm font-mono focus:border-[#FF6B35] focus:outline-none"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={loading}
                className="w-full rounded-lg bg-[#FF6B35] hover:bg-[#e85a26] py-2.5 px-4 text-sm font-semibold text-white"
              >
                Restore Account
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
