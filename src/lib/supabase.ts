import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let runtimeUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined) || '';
let runtimeAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) || '';
let runtimeAppUrl = '';
let client: SupabaseClient | null = null;
let initPromise: Promise<SupabaseClient | null> | null = null;

export function isSupabaseClientConfigured(): boolean {
  return Boolean(runtimeUrl && runtimeAnonKey && runtimeUrl.startsWith('http'));
}

export function getSupabaseUrl(): string {
  return runtimeUrl;
}

export function getConfiguredAppUrl(): string {
  return runtimeAppUrl;
}

export function getSupabaseClient(): SupabaseClient | null {
  if (!isSupabaseClientConfigured()) return null;
  if (!client) {
    client = createClient(runtimeUrl, runtimeAnonKey, {
      auth: {
        flowType: 'pkce',
        detectSessionInUrl: true,
        persistSession: true,
        autoRefreshToken: true,
      },
    });
  }
  return client;
}

export async function initSupabaseClient(): Promise<SupabaseClient | null> {
  if (isSupabaseClientConfigured()) {
    return getSupabaseClient();
  }
  if (!initPromise) {
    initPromise = (async () => {
      try {
        const res = await fetch('/api/v1/auth/public-config', { credentials: 'include' });
        if (res.ok) {
          const cfg = (await res.json()) as {
            supabaseUrl?: string | null;
            supabaseAnonKey?: string | null;
            appUrl?: string | null;
          };
          if (cfg.appUrl) {
            runtimeAppUrl = cfg.appUrl;
          }
          if (cfg.supabaseUrl && cfg.supabaseAnonKey && cfg.supabaseUrl.startsWith('http')) {
            runtimeUrl = cfg.supabaseUrl;
            runtimeAnonKey = cfg.supabaseAnonKey;
            return getSupabaseClient();
          }
        }
      } catch {
        // ignore offline/unit test environment
      }
      return getSupabaseClient();
    })();
  }
  return initPromise;
}

export function resetSupabaseClientForTests(): void {
  client = null;
  initPromise = null;
  runtimeUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined) || '';
  runtimeAnonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined) || '';
  runtimeAppUrl = '';
}
