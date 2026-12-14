import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cachedAdminClient: SupabaseClient | null = null;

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

export async function verifySupabaseAccessToken(accessToken: string) {
  const client = getSupabaseAdmin();
  if (!client) {
    return null;
  }
  const { data, error } = await client.auth.getUser(accessToken);
  if (error || !data.user) {
    return null;
  }
  return data.user;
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
