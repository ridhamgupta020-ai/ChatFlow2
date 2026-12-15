import { getSupabaseUrl, initSupabaseClient } from './supabase';

const PENDING_USERNAME_KEY = 'chatflow_pending_oauth_username';
export const AUTH_BROADCAST_CHANNEL = 'chatflow-supabase-auth';

export class SupabaseAuthError extends Error {
  code: string;

  constructor(message: string, code = 'oauth/error') {
    super(message);
    this.name = 'SupabaseAuthError';
    this.code = code;
  }
}

export function isEmbeddedIframe(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

export function isSafeClientRedirectUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof window === 'undefined') return false;
  if (rawUrl.startsWith('/')) {
    return !rawUrl.startsWith('//') && !rawUrl.includes('\\');
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.origin === window.location.origin;
  } catch {
    return false;
  }
}

export function buildValidatedCallbackUrl(): string {
  if (typeof window === 'undefined') return '/auth/supabase-callback';
  const candidate = `${window.location.origin}/auth/supabase-callback`;
  if (!isSafeClientRedirectUrl(candidate)) {
    throw new SupabaseAuthError('Invalid OAuth callback origin', 'oauth/invalid-redirect');
  }
  return candidate;
}

export function validateOAuthAuthorizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') {
      throw new SupabaseAuthError('Insecure OAuth authorization URL', 'oauth/insecure-url');
    }
    const configuredSupa = getSupabaseUrl();
    const supaHost = configuredSupa ? new URL(configuredSupa).host : '';
    const allowedHosts = new Set(['accounts.google.com', ...(supaHost ? [supaHost] : [])]);
    if (!allowedHosts.has(parsed.host)) {
      throw new SupabaseAuthError('Untrusted OAuth authorization host', 'oauth/untrusted-host');
    }
    return parsed.toString();
  } catch (err) {
    if (err instanceof SupabaseAuthError) throw err;
    throw new SupabaseAuthError('Invalid OAuth authorization URL', 'oauth/invalid-url');
  }
}

export function mapSupabaseOAuthError(rawError: string, description?: string | null): SupabaseAuthError {
  const combined = `${rawError} ${description ?? ''}`.toLowerCase();
  if (combined.includes('access_denied') || combined.includes('cancel') || combined.includes('denied')) {
    return new SupabaseAuthError(
      'Google sign-in was cancelled. Click Continue with Google whenever you are ready.',
      'oauth/access_denied',
    );
  }
  if (combined.includes('expired') || combined.includes('invalid flow state') || combined.includes('bad_oauth_state')) {
    return new SupabaseAuthError(
      'Your sign-in session expired before completion. Please try signing in again.',
      'oauth/state_expired',
    );
  }
  if (combined.includes('provider is not enabled')) {
    return new SupabaseAuthError(
      'Google OAuth is not enabled in the Supabase dashboard yet.',
      'oauth/provider_disabled',
    );
  }
  const cleanMsg = (description || rawError || 'Unable to complete Google sign-in').trim();
  return new SupabaseAuthError(cleanMsg, 'oauth/failed');
}

export function setPendingOAuthUsername(username: string): void {
  if (typeof window === 'undefined') return;
  const cleaned = username.trim().toLowerCase();
  if (/^[a-z0-9_]{3,24}$/.test(cleaned)) {
    try {
      window.localStorage.setItem(PENDING_USERNAME_KEY, cleaned);
    } catch {
      // ignore storage failure
    }
  } else {
    clearPendingOAuthUsername();
  }
}

export function consumePendingOAuthUsername(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const val = window.localStorage.getItem(PENDING_USERNAME_KEY) ?? undefined;
    window.localStorage.removeItem(PENDING_USERNAME_KEY);
    return val && /^[a-z0-9_]{3,24}$/.test(val) ? val : undefined;
  } catch {
    return undefined;
  }
}

export function clearPendingOAuthUsername(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(PENDING_USERNAME_KEY);
  } catch {
    // ignore
  }
}

export async function prepareSupabaseGoogleOAuthUrl(options?: {
  preferredUsername?: string;
}): Promise<string> {
  if (options?.preferredUsername !== undefined) {
    setPendingOAuthUsername(options.preferredUsername);
  }

  const supa = await initSupabaseClient();
  if (!supa) {
    throw new SupabaseAuthError(
      'Supabase Authentication is not configured. Check VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.',
      'oauth/not_configured',
    );
  }

  const redirectTo = buildValidatedCallbackUrl();
  const { data, error } = await supa.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo,
      skipBrowserRedirect: true,
      queryParams: {
        access_type: 'offline',
        prompt: 'select_account',
      },
    },
  });

  if (error) {
    throw mapSupabaseOAuthError(error.message);
  }
  if (!data?.url) {
    throw new SupabaseAuthError('Supabase did not return a Google OAuth URL.', 'oauth/missing_url');
  }

  return validateOAuthAuthorizeUrl(data.url);
}

export async function initiateSupabaseGoogleOAuth(options?: {
  preferredUsername?: string;
}): Promise<void> {
  const url = await prepareSupabaseGoogleOAuthUrl(options);
  window.location.assign(url);
}

export async function signOutSupabaseAuth(): Promise<void> {
  clearPendingOAuthUsername();
  const supa = await initSupabaseClient();
  if (supa) {
    try {
      await supa.auth.signOut();
    } catch {
      // ignore sign-out error
    }
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
      ch.postMessage({ type: 'CHATFLOW_SUPABASE_SIGNED_OUT' });
      ch.close();
    } catch {
      // ignore
    }
  }
}
