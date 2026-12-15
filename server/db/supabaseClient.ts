import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface VerifiedSupabaseUser {
  id: string;
  email?: string | null;
  phone?: string | null;
  email_confirmed_at?: string | null;
  app_metadata?: Record<string, unknown>;
  user_metadata?: Record<string, unknown>;
}

let cachedAdminClient: SupabaseClient | null = null;
let testVerifier: ((accessToken: string) => Promise<VerifiedSupabaseUser | null>) | null = null;

export function setSupabaseVerifierForTests(
  verifier: ((accessToken: string) => Promise<VerifiedSupabaseUser | null>) | null,
): void {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
    testVerifier = verifier;
  }
}

export function isSupabaseConfigured(): boolean {
  return Boolean(
    process.env.SUPABASE_URL &&
      process.env.SUPABASE_SERVICE_ROLE_KEY &&
      process.env.SUPABASE_URL.startsWith('http'),
  );
}

export function getSupabaseAdmin(): SupabaseClient | null {
  if (!isSupabaseConfigured()) {
    return null;
  }
  if (!cachedAdminClient) {
    cachedAdminClient = createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );
  }
  return cachedAdminClient;
}

function verifySupabaseJwtWithSecret(accessToken: string, jwtSecret: string): VerifiedSupabaseUser | null {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return null;
  const [headerSeg, payloadSeg, sigSeg] = parts;

  try {
    const header = JSON.parse(Buffer.from(headerSeg, 'base64url').toString('utf8')) as { alg?: string };
    if (header.alg !== 'HS256') return null;

    const expectedSig = crypto
      .createHmac('sha256', jwtSecret)
      .update(`${headerSeg}.${payloadSeg}`)
      .digest();
    const providedSig = Buffer.from(sigSeg, 'base64url');
    if (expectedSig.length !== providedSig.length || !crypto.timingSafeEqual(expectedSig, providedSig)) {
      return null;
    }

    const payload = JSON.parse(Buffer.from(payloadSeg, 'base64url').toString('utf8')) as {
      sub?: string;
      email?: string;
      phone?: string;
      exp?: number;
      app_metadata?: Record<string, unknown>;
      user_metadata?: Record<string, unknown>;
    };

    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.sub || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
      return null;
    }

    return {
      id: payload.sub,
      email: payload.email ?? null,
      phone: payload.phone ?? null,
      email_confirmed_at: payload.email ? new Date().toISOString() : null,
      app_metadata: payload.app_metadata ?? {},
      user_metadata: payload.user_metadata ?? {},
    };
  } catch {
    return null;
  }
}

export async function verifySupabaseAccessToken(accessToken: string): Promise<VerifiedSupabaseUser | null> {
  if (testVerifier && (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true')) {
    return testVerifier(accessToken);
  }

  const client = getSupabaseAdmin();
  if (client) {
    const { data, error } = await client.auth.getUser(accessToken);
    if (!error && data.user) {
      return data.user as VerifiedSupabaseUser;
    }
    return null;
  }

  const jwtSecret = process.env.SUPABASE_JWT_SECRET;
  if (jwtSecret) {
    return verifySupabaseJwtWithSecret(accessToken, jwtSecret);
  }

  return null;
}

export async function uploadToSupabaseStorage(
  bucket: 'chatflow-media' | 'chatflow-avatars' | 'chatflow-statuses',
  objectPath: string,
  buffer: Buffer,
  contentType: string,
): Promise<string | null> {
  const client = getSupabaseAdmin();
  if (!client) {
    return null;
  }
  const { error } = await client.storage.from(bucket).upload(objectPath, buffer, {
    contentType,
    upsert: true,
  });
  if (error) {
    throw new Error(`Supabase storage upload failed: ${error.message}`);
  }
  const { data: signedData, error: signError } = await client.storage
    .from(bucket)
    .createSignedUrl(objectPath, 3600);
  if (signError) {
    throw new Error(`Supabase signed URL failed: ${signError.message}`);
  }
  return signedData.signedUrl;
}

export async function createSignedMediaUrl(
  bucket: 'chatflow-media' | 'chatflow-avatars' | 'chatflow-statuses',
  objectPath: string,
  expiresInSeconds = 3600,
): Promise<string | null> {
  const client = getSupabaseAdmin();
  if (!client) {
    return null;
  }
  const { data, error } = await client.storage
    .from(bucket)
    .createSignedUrl(objectPath, expiresInSeconds);
  if (error) {
    return null;
  }
  return data.signedUrl;
}
