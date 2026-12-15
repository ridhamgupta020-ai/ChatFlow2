import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { getDb, initDatabase, verifyDatabaseHealth } from './server/db/database.ts';
import { isSupabaseConfigured } from './server/db/supabaseClient.ts';
import { invalidateConversationCaches, pingRedis } from './server/lib/redis.ts';
import authRouter from './server/routes/auth.ts';
import conversationsRouter from './server/routes/conversations.ts';
import messagesRouter from './server/routes/messages.ts';
import socialRouter from './server/routes/social.ts';
import usersRouter from './server/routes/users.ts';
import { getConversationMemberIds, hydrateMessage } from './server/services/messaging.ts';
import { emitToUsers, getActiveWsConnectionCount } from './server/ws/bus.ts';
import { setupWebSocketServer } from './server/ws/hub.ts';

dotenv.config();

export function createApp() {
  initDatabase();
  const app = express();
  app.set('trust proxy', 1);

  // Security headers (allow iframe embedding in AI Studio preview without X-Frame-Options: DENY,
  // and allow OAuth popups to preserve window.opener communication)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    next();
  });

  // Strict CORS configuration (never wildcard with credentials)
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const allowedOrigins = (process.env.CORS_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const appUrl = process.env.APP_URL;
    if (appUrl) {
      try {
        allowedOrigins.push(new URL(appUrl).origin);
      } catch {
        // ignore invalid APP_URL
      }
    }
    const hostOrigin = req.headers.host ? `https://${req.headers.host}` : null;
    const httpHostOrigin = req.headers.host ? `http://${req.headers.host}` : null;

    if (
      origin &&
      (allowedOrigins.includes(origin) || origin === hostOrigin || origin === httpHostOrigin)
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '4mb' }));

  // Health & OpenAPI Spec
  app.get('/api/v1/health', async (_req, res) => {
    const [redisHealth, dbHealth] = await Promise.all([pingRedis(), Promise.resolve(verifyDatabaseHealth())]);
    res.status(dbHealth.connected ? 200 : 503).json({
      status: dbHealth.connected ? 'ok' : 'degraded',
      service: 'ChatFlow',
      database: dbHealth,
      supabaseConnected: isSupabaseConfigured(),
      redis: {
        provider: redisHealth.provider,
        configured: redisHealth.configured,
        connected: redisHealth.connected,
        status: redisHealth.status,
        latencyMs: redisHealth.latencyMs,
      },
      activeWsConnections: getActiveWsConnectionCount(),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/v1/openapi.json', (_req, res) => {
    res.json({
      openapi: '3.1.0',
      info: {
        title: 'ChatFlow Real-Time Messaging API',
        version: '1.0.0',
        description: 'Authenticated REST + WebSocket API for ChatFlow messaging, calls, groups, communities, and status.',
      },
      paths: {
        '/api/v1/health': { get: { summary: 'Health check' } },
        '/api/v1/auth/register': { post: { summary: 'Register new user account' } },
        '/api/v1/auth/login': { post: { summary: 'Authenticate with email/username/phone' } },
        '/api/v1/auth/phone/request-otp': { post: { summary: 'Request phone OTP' } },
        '/api/v1/auth/phone/verify-otp': { post: { summary: 'Verify phone OTP' } },
        '/api/v1/conversations': { get: { summary: 'List user conversations' } },
        '/api/v1/conversations/{id}/messages': { get: { summary: 'Cursor-paginated conversation message history' } },
        '/api/v1/messages': { post: { summary: 'Send message with idempotent clientMessageId' } },
        '/api/v1/groups': { post: { summary: 'Create a group conversation' } },
        '/api/v1/communities': { get: { summary: 'List communities' }, post: { summary: 'Create community' } },
        '/api/v1/channels': { get: { summary: 'Discover channels' }, post: { summary: 'Create channel' } },
        '/api/v1/status': { get: { summary: 'Fetch active 24h status updates' }, post: { summary: 'Create status' } },
        '/api/v1/calls': { get: { summary: 'Call history' }, post: { summary: 'Initiate WebRTC call' } },
        '/api/v1/search': { get: { summary: 'Search messages and media' } },
        '/api/v1/admin/overview': { get: { summary: 'Admin aggregate metrics' } },
      },
    });
  });

  // Mount /api/v1 modules
  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1', usersRouter);
  app.use('/api/v1', conversationsRouter);
  app.use('/api/v1', messagesRouter);
  app.use('/api/v1', socialRouter);

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Unhandled API error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

function startBackgroundWorkers() {
  const timer = setInterval(() => {
    try {
      const db = getDb();
      const nowIso = new Date().toISOString();

      // 1. Dispatch due scheduled messages
      const due = db
        .prepare(
          `SELECT id, conversation_id, sender_id, seq FROM messages
           WHERE scheduled_at IS NOT NULL AND dispatched_at IS NULL AND scheduled_at <= ?`,
        )
        .all(nowIso) as Array<{ id: string; conversation_id: string; sender_id: string; seq: number }>;

      for (const m of due) {
        db.prepare(`UPDATE messages SET status = 'sent', dispatched_at = ?, updated_at = ? WHERE id = ?`).run(
          nowIso,
          nowIso,
          m.id,
        );
        db.prepare(`UPDATE conversations SET last_message_id = ?, last_message_at = ?, updated_at = ? WHERE id = ?`).run(
          m.id,
          nowIso,
          nowIso,
          m.conversation_id,
        );
        db.prepare(
          `UPDATE conversation_members SET unread_count = unread_count + 1 WHERE conversation_id = ? AND user_id != ?`,
        ).run(m.conversation_id, m.sender_id);

        const dto = hydrateMessage(m.id, m.sender_id);
        if (dto) {
          const members = getConversationMemberIds(m.conversation_id);
          void invalidateConversationCaches(members);
          emitToUsers(members, 'message.created', dto);
          emitToUsers(members, 'conversation.updated', { conversationId: m.conversation_id, lastMessage: dto });
        }
      }

      // 2. Clean up expired disappearing messages
      db.prepare('DELETE FROM messages WHERE expires_at IS NOT NULL AND expires_at <= ?').run(nowIso);

      // 3. Clean up expired 24h statuses
      db.prepare('DELETE FROM statuses WHERE expires_at <= ?').run(nowIso);
    } catch (err) {
      console.error('Background worker error:', err);
    }
  }, 5000);
  timer.unref();
}

async function startServer() {
  const app = createApp();
  const server = http.createServer(app);
  setupWebSocketServer(server);
  startBackgroundWorkers();

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`ChatFlow server listening on http://0.0.0.0:${port}`);
  });
}

// Only start listening if invoked as main entrypoint (not imported by Vitest)
const isTestEnv = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
if (!isTestEnv) {
  startServer().catch((err) => {
    console.error('Failed to start ChatFlow server:', err);
    process.exit(1);
  });
}
