# ChatFlow Architecture & Deployment Guide

## 1. System Architecture
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS, Zustand, TanStack Query, TanStack Virtual (`@tanstack/react-virtual`), React Router, Lucide Icons, and PWA Offline Cache (`public/sw.js`, `src/lib/offlineStore.ts`).
- **Backend & Real-Time Engine**: Express REST API (`/api/v1/*`) + authenticated WebSocket hub (`/ws`) with heartbeat presence cleanup, WebRTC signaling (`call.*`), cursor-based pagination, idempotent `client_message_id` deduplication, and background workers for scheduled messages, disappearing messages, and 24-hour status expiration.
- **Database & Storage**:
  - **Local Preview Engine**: Native `node:sqlite` (`server/db/database.ts`) implementing the full 32-table normalized relational schema immediately on boot.
  - **Supabase PostgreSQL + Storage**: Full schema migration (`supabase/migrations/001_initial_schema.sql`) and Row-Level Security + private buckets (`supabase/rls_and_storage.sql`). Configure `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `VITE_SUPABASE_URL`, and `VITE_SUPABASE_ANON_KEY` in environment secrets to bind Supabase Auth (Google Sign-In) and private bucket storage.

## 2. WebRTC & TURN Configuration
- STUN defaults to `stun:stun.l.google.com:19302`.
- Production NAT traversal requires a TURN server (`coturn` service included in `docker-compose.yml`). Set `TURN_URL`, `TURN_USERNAME`, and `TURN_CREDENTIAL`.

## 3. Deployment Steps
### Supabase
1. Run `supabase/migrations/001_initial_schema.sql` in the Supabase SQL Editor.
2. Run `supabase/rls_and_storage.sql` to enable RLS policies and private storage buckets (`chatflow-media`, `chatflow-avatars`, `chatflow-statuses`).
3. Enable Google OAuth under Authentication -> Providers -> Google if Google Sign-In is desired.

### Docker / Render / Vercel
- **Docker**: `docker compose up --build -d`
- **Render**: Connect repo with `render.yaml` and set secret env vars.
- **Vercel**: Deploy frontend SPA with `vercel.json` pointing `/api/*` rewrites to your backend service origin.

## 4. Backup, Recovery & Rollback
- **Database Backup**: Schedule daily `pg_dump` (Supabase automated daily backups) or atomic SQLite snapshot backups (`sqlite3 chatflow.db ".backup backup.db"`).
- **Zero-Downtime Rollback**: Keep container image tags immutable in GitHub Actions and revert Render/Vercel deployment to the previous verified release tag if `/api/v1/health` checks fail.
