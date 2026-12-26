import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import { validateCapabilities, type Capability } from './capability.js';

export interface ShellHttpOptions {
  readonly sqlite: Database.Database;
  readonly capabilities: readonly Capability[];
  readonly staticDir?: string;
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

  app.get('/api/capabilities', (c) => {
    return c.json({
      capabilities: options.capabilities.map((cap) => cap.metadata),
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
