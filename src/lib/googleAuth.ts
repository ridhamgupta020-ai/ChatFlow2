import { initializeApp, getApps } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({ prompt: 'select_account' });

// Cached strictly in JS memory (never localStorage/sessionStorage)
let cachedGoogleAccessToken: string | null = null;

export async function signInWithGooglePopup(): Promise<{
  googleAccessToken: string;
  idToken: string;
}> {
  const result = await signInWithPopup(auth, provider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const accessToken = credential?.accessToken ?? '';
  const idToken = await result.user.getIdToken();

  if (!accessToken && !idToken) {
    throw new Error('Failed to obtain Google credentials');
  }

  cachedGoogleAccessToken = accessToken || null;
  return { googleAccessToken: accessToken, idToken };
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
