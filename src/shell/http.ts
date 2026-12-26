import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { Hono, type MiddlewareHandler } from 'hono';
import { validateCapabilities, type Capability } from './capability.js';
import {
  createShellEventBus,
  formatSseEvent,
  type ShellEventBus,
} from './events.js';

export const DEFAULT_SSE_HEARTBEAT_MS = 25_000;

export type IntervalScheduler = (callback: () => void, intervalMs: number) => () => void;

export interface ShellHttpOptions {
  readonly sqlite: Database.Database;
  readonly capabilities: readonly Capability[];
  readonly staticDir?: string;
  readonly eventBus?: ShellEventBus;
  /** Interval in ms for `: keepalive\n\n` SSE heartbeats. Set to 0 to disable in tests. */
  readonly sseHeartbeatMs?: number;
  /** Optional interval scheduler injection for deterministic SSE heartbeat tests. */
  readonly scheduleInterval?: IntervalScheduler;
  /** Optional auth/CSRF middleware extension seam (populated by Ticket #24). */
  readonly authMiddleware?: MiddlewareHandler;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

export function createShellApp(options: ShellHttpOptions): Hono {
  validateCapabilities(options.capabilities);

  const eventBus = options.eventBus ?? createShellEventBus();
  const sseHeartbeatMs = options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
  const app = new Hono();

  // Minimal unauthenticated loopback liveness check (ADR-0005, ADR-0008)
  app.get('/api/health', (c) => {
    try {
      options.sqlite.prepare('SELECT 1').get();
      return c.json({ ok: true }, 200);
    } catch {
      return c.json({ ok: false, error: 'database_unavailable' }, 503);
    }
  });

  if (options.authMiddleware) {
    app.use('*', async (c, next) => {
      if (c.req.path === '/api/health') {
        return next();
      }
      return options.authMiddleware!(c, next);
    });
  }

  app.get('/api/capabilities', (c) => {
    return c.json({
      capabilities: options.capabilities.map((cap) => cap.metadata),
    });
  });

  app.get('/api/status', async (c) => {
    const capabilityStatuses: Record<string, unknown> = {};
    for (const capability of options.capabilities) {
      if (capability.getStatus) {
        capabilityStatuses[capability.metadata.id] = await capability.getStatus();
      }
    }
    return c.json({
      ok: true,
      capabilities: capabilityStatuses,
    });
  });

  // Shared Assistant Shell SSE stream (ADR-0003)
  app.get('/api/events', (c) => {
    const encoder = new TextEncoder();
    const abortSignal = c.req.raw.signal;
    let cleanup: (() => void) | undefined;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;

        const safeClose = () => {
          if (closed) return;
          closed = true;
          unsubscribe();
          stopHeartbeat?.();
          abortSignal.removeEventListener('abort', safeClose);
          try {
            controller.close();
          } catch {
            // Stream already closed
          }
        };

        const unsubscribe = eventBus.subscribe((event) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(formatSseEvent(event)));
          } catch {
            safeClose();
          }
        });

        const sendKeepalive = () => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            safeClose();
          }
        };

        const stopHeartbeat: (() => void) | undefined =
          sseHeartbeatMs > 0
            ? options.scheduleInterval
              ? options.scheduleInterval(sendKeepalive, sseHeartbeatMs)
              : (() => {
                  const timer = setInterval(sendKeepalive, sseHeartbeatMs);
                  return () => clearInterval(timer);
                })()
            : undefined;

        cleanup = safeClose;
        abortSignal.addEventListener('abort', safeClose, { once: true });
      },
      cancel() {
        cleanup?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  });

  for (const capability of options.capabilities) {
    if (capability.router) {
      app.route(`/api/${capability.metadata.id}`, capability.router);
    }
  }

  // Keep unknown /api/* routes returning 404 JSON rather than falling through to SPA HTML
  app.all('/api/*', (c) => c.json({ error: 'not_found' }, 404));

  if (options.staticDir) {
    const resolvedRoot = path.resolve(options.staticDir);
    const indexHtmlPath = path.join(resolvedRoot, 'index.html');

    app.get('*', (c) => {
      const reqPath = c.req.path;
      const relativePath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
      const candidatePath = path.resolve(resolvedRoot, relativePath);

      const isInsideRoot =
        candidatePath === resolvedRoot ||
        candidatePath.startsWith(`${resolvedRoot}${path.sep}`);

      if (isInsideRoot && fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        const ext = path.extname(candidatePath).toLowerCase();
        const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream';
        const body = fs.readFileSync(candidatePath);
        return new Response(body, {
          status: 200,
          headers: { 'content-type': contentType },
        });
      }

      if (fs.existsSync(indexHtmlPath)) {
        const html = fs.readFileSync(indexHtmlPath, 'utf-8');
        return c.html(html, 200);
      }

      return c.text('Not Found', 404);
    });
  }

  return app;
}
