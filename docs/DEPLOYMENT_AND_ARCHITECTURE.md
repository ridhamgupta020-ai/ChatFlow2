# ChatFlow Architecture & Deployment Guide

## 1. System Architecture
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS, Zustand, TanStack Query, TanStack Virtual (`@tanstack/react-virtual`), React Router, Lucide Icons, and PWA Offline Cache (`public/sw.js`, `src/lib/offlineStore.ts`).
- **Authentication**: Supabase Auth (Google OAuth PKCE via `supabase.auth.signInWithOAuth`) paired with server-side token verification (`POST /api/v1/auth/supabase-exchange`), HttpOnly `SameSite=None; Secure; Partitioned` session cookies, and Upstash Redis session caching + rate limiting.
- **Backend & Real-Time Engine**: Express REST API (`/api/v1/*`) + authenticated WebSocket hub (`/ws`) with heartbeat presence cleanup, WebRTC signaling (`call.*`), cursor-based pagination, idempotent `client_message_id` deduplication, and background workers.
- **Database & Storage**:
  - **Local / Self-Hosted SQLite**: Native `node:sqlite` (`server/db/database.ts`) implementing the full 32-table normalized relational schema immediately on boot.
  - **Supabase PostgreSQL + Storage**: Schema & RLS migrations (`supabase/migrations/001_initial_schema.sql`, `supabase/migrations/002_google_oauth_profiles_rls.sql`, `supabase/rls_and_storage.sql`).

## 2. Google Cloud & Supabase Dashboard Configuration
### Google Cloud Console (APIs & Services → Credentials → OAuth 2.0 Client ID)
- **Authorized JavaScript origins**:
  - `https://chatflow02.vercel.app`
  - `https://byrtotcmgmadqypxfoee.supabase.co`
  - `http://localhost:3000` (local dev)
- **Authorized redirect URIs**:
  - `https://byrtotcmgmadqypxfoee.supabase.co/auth/v1/callback`

### Supabase Dashboard
1. **Authentication → Providers → Google**:
   - Enable Google provider and set your Google **Client ID** and **Client Secret** (never stored in the repo).
2. **Authentication → URL Configuration**:
   - **Site URL**: `https://chatflow02.vercel.app`
   - **Redirect URLs**:
     - `https://chatflow02.vercel.app/auth/supabase-callback`
     - `https://chatflow02.vercel.app/**`
     - `http://localhost:3000/auth/supabase-callback`
     - `http://localhost:5173/auth/supabase-callback`
3. **Database Migrations & RLS**:
   - Run `supabase/migrations/001_initial_schema.sql`
   - Run `supabase/rls_and_storage.sql`
   - Run `supabase/migrations/002_google_oauth_profiles_rls.sql` (adds idempotent `auth.users` -> `public.users` / `public.user_profiles` / `public.user_settings` sync trigger and tightened RLS policies).

## 3. Vercel Production & Local Environment Variables
- Frontend (Vercel / Vite):
  - `VITE_SUPABASE_URL=https://byrtotcmgmadqypxfoee.supabase.co`
  - `VITE_SUPABASE_ANON_KEY=<your-anon-key>`
- Backend (Express API server / Secrets — **never expose to browser**):
  - `APP_URL=https://chatflow02.vercel.app`
  - `SUPABASE_URL=https://byrtotcmgmadqypxfoee.supabase.co`
  - `SUPABASE_ANON_KEY=<your-anon-key>`
  - `SUPABASE_SERVICE_ROLE_KEY=<your-service-role-key>`
  - `SUPABASE_JWT_SECRET=<your-jwt-secret>`
  - `UPSTASH_REDIS_REST_URL=<your-upstash-url>`
  - `UPSTASH_REDIS_REST_TOKEN=<your-upstash-token>`
  - `CORS_ORIGINS=https://chatflow02.vercel.app,http://localhost:3000`

## 4. Backup, Recovery & Rollback
- **Database Backup**: Schedule daily `pg_dump` (Supabase automated daily backups) or atomic SQLite snapshot backups (`sqlite3 chatflow.db ".backup backup.db"`).
- **Zero-Downtime Rollback**: Keep container image tags immutable in GitHub Actions and revert Render/Vercel deployment to the previous verified release tag if `/api/v1/health` checks fail.
