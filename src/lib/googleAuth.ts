import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { initSupabaseClient } from './supabase';

export const SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);

function createGoogleProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

export class GoogleAuthError extends Error {
  code: string;
  isPopupIssue: boolean;
  canUseRedirect: boolean;

  constructor(
    message: string,
    code = 'auth/unknown',
    options?: { isPopupIssue?: boolean; canUseRedirect?: boolean },
  ) {
    super(message);
    this.name = 'GoogleAuthError';
    this.code = code;
    this.isPopupIssue = options?.isPopupIssue ?? false;
    this.canUseRedirect = options?.canUseRedirect ?? false;
  }
}

export function isEmbeddedIframe(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

export function mapFirebaseAuthError(err: unknown): GoogleAuthError {
  if (err instanceof GoogleAuthError) return err;

  const code =
    typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';

  const hostname = typeof window !== 'undefined' ? window.location.hostname : 'this domain';

  switch (code) {
    case 'auth/popup-blocked':
      return new GoogleAuthError(
        'Pop-up sign-in was blocked by your browser. Allow pop-ups or use full-tab Google Sign-In below.',
        code,
        { isPopupIssue: true, canUseRedirect: true },
      );
    case 'auth/popup-closed-by-user':
      return new GoogleAuthError(
        'Google Sign-In pop-up was closed before completing sign-in. Try again or use full-tab Google Sign-In below.',
        code,
        { isPopupIssue: true, canUseRedirect: true },
      );
    case 'auth/cancelled-popup-request':
      return new GoogleAuthError(
        'Another Google Sign-In pop-up was already open. Please try again.',
        code,
        { isPopupIssue: true, canUseRedirect: true },
      );
    case 'auth/web-storage-unsupported':
    case 'auth/operation-not-supported-in-this-environment':
      return new GoogleAuthError(
        'Browser privacy or storage settings blocked pop-up sign-in here. Use full-tab Google Sign-In below.',
        code,
        { isPopupIssue: true, canUseRedirect: true },
      );
    case 'auth/unauthorized-domain':
      return new GoogleAuthError(
        `Firebase Google Sign-In is not authorized on ${hostname}. Try full-tab Google Sign-In below.`,
        code,
        { isPopupIssue: false, canUseRedirect: true },
      );
    case 'auth/operation-not-allowed':
      return new GoogleAuthError(
        'Google Sign-In provider is not enabled in Firebase Authentication.',
        code,
        { isPopupIssue: false, canUseRedirect: true },
      );
    case 'auth/network-request-failed':
      return new GoogleAuthError(
        'Network error while connecting to Google Sign-In. Check your connection and try again.',
        code,
        { isPopupIssue: false, canUseRedirect: false },
      );
    default: {
      const detail = err instanceof Error && err.message ? err.message : 'Unable to complete Google Sign-In';
      return new GoogleAuthError(
        code ? `Google Sign-In failed (${code}). Try again or use full-tab Google Sign-In below.` : detail,
        code || 'auth/unknown',
        { isPopupIssue: true, canUseRedirect: true },
      );
    }
  }
}

// Cached strictly in JS memory (never localStorage/sessionStorage)
let cachedGoogleAccessToken: string | null = null;

export async function signInWithGooglePopup(): Promise<{
  googleAccessToken: string;
  idToken: string;
}> {
  const provider = createGoogleProvider();
  try {
    // Keep signInWithPopup as the immediate async call inside click handler to preserve browser user activation
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken ?? '';
    const idToken = await result.user.getIdToken();

    if (!accessToken && !idToken) {
      throw new GoogleAuthError('Failed to obtain Google credentials', 'auth/missing-credentials');
    }

    cachedGoogleAccessToken = accessToken || null;
    return { googleAccessToken: accessToken, idToken };
  } catch (err) {
    throw mapFirebaseAuthError(err);
  }
}

export async function consumeGoogleRedirectResult(): Promise<{
  googleAccessToken: string;
  idToken: string;
} | null> {
  try {
    const result = await getRedirectResult(auth);
    if (!result) return null;
    const credential = GoogleAuthProvider.credentialFromResult(result);
    const accessToken = credential?.accessToken ?? '';
    const idToken = await result.user.getIdToken();
    if (!accessToken && !idToken) return null;
    cachedGoogleAccessToken = accessToken || null;
    return { googleAccessToken: accessToken, idToken };
  } catch (err) {
    throw mapFirebaseAuthError(err);
  }
}

export async function signInWithGoogleRedirect(): Promise<void> {
  // Prefer first-party PKCE redirect via Supabase when configured (works reliably even with strict 3P cookie partitioning)
  try {
    const supa = await initSupabaseClient();
    if (supa) {
      const redirectTo = `${window.location.origin}/auth/supabase-callback`;
      const { data, error } = await supa.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          skipBrowserRedirect: true,
          queryParams: { prompt: 'select_account' },
        },
      });
      if (!error && data?.url) {
        window.location.assign(data.url);
        return;
      }
    }
  } catch {
    // Fall back to Firebase redirect below
  }

  const provider = createGoogleProvider();
  await signInWithRedirect(auth, provider);
}

export function getCachedGoogleToken(): string | null {
  return cachedGoogleAccessToken;
}

export async function signOutGoogle(): Promise<void> {
  cachedGoogleAccessToken = null;
  try {
    await signOut(auth);
  } catch {
    // ignore if not signed in via Firebase Auth
  }
}
