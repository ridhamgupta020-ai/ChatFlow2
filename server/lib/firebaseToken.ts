import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface VerifiedFirebaseProfile {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

let cachedCerts: { certs: Record<string, string>; expiresAt: number } | null = null;

export function getFirebaseProjectId(): string | null {
  if (process.env.FIREBASE_PROJECT_ID?.trim()) {
    return process.env.FIREBASE_PROJECT_ID.trim();
  }
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { projectId?: string };
      if (typeof parsed.projectId === 'string' && parsed.projectId.trim()) {
        return parsed.projectId.trim();
      }
    }
  } catch {
    // ignore invalid config file
  }
  return null;
}

export function getFirebaseOAuthClientId(): string | null {
  if (process.env.GOOGLE_OAUTH_CLIENT_ID?.trim()) {
    return process.env.GOOGLE_OAUTH_CLIENT_ID.trim();
  }
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { oAuthClientId?: string };
      if (typeof parsed.oAuthClientId === 'string' && parsed.oAuthClientId.trim()) {
        return parsed.oAuthClientId.trim();
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const raw = Buffer.from(segment, 'base64url').toString('utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function fetchFirebaseCertificates(forceRefresh = false): Promise<Record<string, string>> {
  const now = Date.now();
  if (!forceRefresh && cachedCerts && now < cachedCerts.expiresAt) {
    return cachedCerts.certs;
  }

  const resp = await fetch(FIREBASE_CERTS_URL);
  if (!resp.ok) {
    if (cachedCerts) return cachedCerts.certs;
    throw new Error(`Failed to fetch Firebase certificates (${resp.status})`);
  }

  const certs = (await resp.json()) as Record<string, string>;
  const cacheControl = resp.headers.get('cache-control') ?? '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const ttlMs = maxAgeMatch ? Math.max(60_000, Number(maxAgeMatch[1]) * 1000) : 3600_000;
  cachedCerts = { certs, expiresAt: now + ttlMs };
  return certs;
}

export function verifySignedJwtWithCert(
  token: string,
  certs: Record<string, string>,
  expectedProjectId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): VerifiedFirebaseProfile | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerSeg, payloadSeg, sigSeg] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerSeg);
  const payload = decodeBase64UrlJson<{
    iss?: string;
    aud?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
    user_id?: string;
  }>(payloadSeg);

  if (!header || !payload) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) return null;

  const certPem = certs[header.kid];
  if (!certPem) return null;

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerSeg}.${payloadSeg}`);
  verifier.end();

  let signatureValid = false;
  try {
    const signature = Buffer.from(sigSeg, 'base64url');
    signatureValid = verifier.verify(certPem, signature);
  } catch {
    return null;
  }
  if (!signatureValid) return null;

  const expectedIss = `https://securetoken.google.com/${expectedProjectId}`;
  if (payload.iss !== expectedIss || payload.aud !== expectedProjectId) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) return null;
  if (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300) return null;
  if (typeof payload.auth_time === 'number' && payload.auth_time > nowSeconds + 300) return null;

  return {
    sub: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    email_verified: typeof payload.email_verified === 'boolean' ? payload.email_verified : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    picture: typeof payload.picture === 'string' ? payload.picture : undefined,
  };
}

export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedFirebaseProfile | null> {
  const projectId = getFirebaseProjectId();
  if (!projectId) return null;

  try {
    let certs = await fetchFirebaseCertificates(false);
    let verified = verifySignedJwtWithCert(idToken, certs, projectId);
    if (!verified) {
      const headerPart = idToken.split('.')[0];
      const header = headerPart ? decodeBase64UrlJson<{ kid?: string }>(headerPart) : null;
      if (header?.kid && !certs[header.kid]) {
        certs = await fetchFirebaseCertificates(true);
        verified = verifySignedJwtWithCert(idToken, certs, projectId);
      }
    }
    return verified;
  } catch {
    return null;
  }
}
