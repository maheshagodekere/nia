import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createBookmarkCapability } from '../../src/capabilities/bookmark/index.js';
import { assertLoopbackHost, createShellAuthMiddleware } from '../../src/shell/auth.js';
import type { Capability } from '../../src/shell/capability.js';
import { createShellApp } from '../../src/shell/http.js';
import { createShellLogger } from '../../src/shell/logger.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

describe('Assistant Shell Tailscale auth, Host validation, and CSRF hardening', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-auth-');
    cleanups.push(() => testDb.cleanup());
    return testDb;
  }

  function setupStaticDir(): string {
    const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-auth-spa-'));
    cleanups.push(() => fs.rmSync(staticDir, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Tag Dashboard</div></body></html>',
    );
    return staticDir;
  }

  function createBookmarkCap(): Capability {
    const router = new Hono();
    router.get('/', (c) => c.json({ items: [] }, 200));
    router.post('/', async (c) => {
      const body = await c.req.json();
      return c.json({ created: true, body }, 201);
    });
    router.patch('/:id', async (c) => {
      const body = await c.req.json();
      return c.json({ updated: c.req.param('id'), body }, 200);
    });
    router.put('/:id', async (c) => {
      const body = await c.req.json();
      return c.json({ replaced: c.req.param('id'), body }, 200);
    });
    router.delete('/:id', (c) => c.json({ deleted: c.req.param('id') }, 200));

    return {
      metadata: createBookmarkCapability().metadata,
      router,
      getStatus: () => ({ ok: true, summary: '0 Bookmarks' }),
    };
  }

  it('enforces case-insensitive Tailscale-User-Login exact match across SPA, /api/events, /api/status, /api/capabilities, and /api/bookmarks while keeping GET /api/health unauthenticated', async () => {
    const testDb = setupDb();
    const staticDir = setupStaticDir();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCap()],
      staticDir,
      sseHeartbeatMs: 0,
      auth: {
        authMode: 'tailscale',
        allowedTailscaleUser: 'Owner@Example.COM',
        dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      },
    });

    const protectedPaths = [
      '/bookmarks',
      '/api/bookmarks',
      '/api/events',
      '/api/capabilities',
      '/api/status',
    ];

    for (const reqPath of protectedPaths) {
      const missingRes = await app.request(reqPath, {
        headers: { Host: 'nia.tailnet.ts.net' },
      });
      expect(missingRes.status, `missing header on ${reqPath}`).toBe(403);

      const wrongRes = await app.request(reqPath, {
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'intruder@example.com',
        },
      });
      expect(wrongRes.status, `wrong user on ${reqPath}`).toBe(403);

      const prefixRes = await app.request(reqPath, {
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com.evil.com',
        },
      });
      expect(prefixRes.status, `substring spoofing on ${reqPath}`).toBe(403);
    }

    // Matching user (different casing) succeeds on all protected routes
    for (const reqPath of ['/bookmarks', '/api/bookmarks', '/api/capabilities', '/api/status']) {
      const okRes = await app.request(reqPath, {
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
        },
      });
      expect(okRes.status, `valid user on ${reqPath}`).toBe(200);
    }

    const sseController = new AbortController();
    const sseRes = await app.request('/api/events', {
      signal: sseController.signal,
      headers: {
        Host: 'nia.tailnet.ts.net',
        'Tailscale-User-Login': 'OWNER@example.com',
      },
    });
    expect(sseRes.status).toBe(200);
    sseController.abort();

    // GET /api/health stays accessible on loopback with no auth headers and leaks zero data
    const healthRes = await app.request('/api/health', {
      headers: { Host: '127.0.0.1:3000' },
    });
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    // Fail-closed construction if AUTH_MODE=tailscale lacks ALLOWED_TAILSCALE_USER
    expect(() =>
      createShellAuthMiddleware({
        authMode: 'tailscale',
        allowedTailscaleUser: undefined,
      }),
    ).toThrow();

    // assertLoopbackHost rejects non-loopback bind addresses
    expect(() => assertLoopbackHost('127.0.0.1')).not.toThrow();
    expect(() => assertLoopbackHost('::1')).not.toThrow();
    expect(() => assertLoopbackHost('0.0.0.0')).toThrow();
    expect(() => assertLoopbackHost('100.64.0.1')).toThrow();
  });

  it('supports AUTH_MODE=local-dev on loopback with an explicit startup warning while still rejecting non-loopback HOST', async () => {
    const testDb = setupDb();
    const staticDir = setupStaticDir();
    const stdoutLines: string[] = [];
    const logger = createShellLogger({
      level: 'info',
      stdout: (line) => stdoutLines.push(line),
      stderr: () => {},
    });

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCap()],
      staticDir,
      logger,
      auth: {
        authMode: 'local-dev',
        host: '127.0.0.1',
      },
    });

    expect(stdoutLines).toHaveLength(1);
    const warning = JSON.parse(stdoutLines[0]!) as { level: string; msg: string; authMode: string };
    expect(warning.level).toBe('warn');
    expect(warning.authMode).toBe('local-dev');
    expect(warning.msg.toLowerCase()).toContain('local-dev');

    const res = await app.request('/api/bookmarks', {
      headers: { Host: '127.0.0.1:3000' },
    });
    expect(res.status).toBe(200);

    expect(() =>
      createShellAuthMiddleware({
        authMode: 'local-dev',
        host: '0.0.0.0',
        logger,
      }),
    ).toThrow(/loopback/i);
  });

  it('validates Host header against DASHBOARD_BASE_URL and loopback hosts to block DNS rebinding and emits no permissive CORS headers', async () => {
    const testDb = setupDb();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCap()],
      auth: {
        authMode: 'tailscale',
        allowedTailscaleUser: 'owner@example.com',
        dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      },
    });

    for (const validHost of [
      'nia.tailnet.ts.net',
      'nia.tailnet.ts.net:443',
      '127.0.0.1',
      '127.0.0.1:3000',
      'localhost',
      'localhost:5173',
      '[::1]:3000',
    ]) {
      const res = await app.request('/api/bookmarks', {
        headers: {
          Host: validHost,
          'Tailscale-User-Login': 'owner@example.com',
        },
      });
      expect(res.status, `valid Host ${validHost}`).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    }

    for (const invalidHost of [
      'evil.example.com',
      '127.0.0.1.evil.com',
      'nia.tailnet.ts.net.evil.com',
      'nia.tailnet.ts.net:9999',
      '192.168.1.10:3000',
      'attacker@nia.tailnet.ts.net',
      '',
    ]) {
      const apiRes = await app.request('/api/bookmarks', {
        headers: {
          Host: invalidHost,
          'Tailscale-User-Login': 'owner@example.com',
        },
      });
      expect(apiRes.status, `invalid Host "${invalidHost}" on /api/bookmarks`).toBe(403);

      const healthRes = await app.request('/api/health', {
        headers: { Host: invalidHost },
      });
      expect(healthRes.status, `invalid Host "${invalidHost}" on /api/health`).toBe(403);
    }

    // Even when an Origin header is sent on GET, no permissive CORS headers are returned
    const corsProbe = await app.request('/api/bookmarks', {
      headers: {
        Host: 'nia.tailnet.ts.net',
        'Tailscale-User-Login': 'owner@example.com',
        Origin: 'https://evil.example.com',
      },
    });
    expect(corsProbe.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('enforces Sec-Fetch-Site, exact Origin match, and Content-Type: application/json on mutating /api/* methods (POST/PUT/PATCH/DELETE)', async () => {
    const testDb = setupDb();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCap()],
      auth: {
        authMode: 'tailscale',
        allowedTailscaleUser: 'owner@example.com',
        dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      },
    });

    const mutatingRequests = [
      { method: 'POST', path: '/api/bookmarks', body: JSON.stringify({ tag: 'sqlite' }) },
      { method: 'PATCH', path: '/api/bookmarks/1', body: JSON.stringify({ title: 'Updated' }) },
      { method: 'PUT', path: '/api/bookmarks/1', body: JSON.stringify({ title: 'Replaced' }) },
      { method: 'DELETE', path: '/api/bookmarks/1', body: undefined },
    ] as const;

    for (const req of mutatingRequests) {
      // 1. Sec-Fetch-Site: cross-site -> 403
      const crossSiteRes = await app.request(req.path, {
        method: req.method,
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://nia.tailnet.ts.net',
          'Content-Type': 'application/json',
        },
        body: req.body,
      });
      expect(crossSiteRes.status, `cross-site ${req.method}`).toBe(403);

      // 2. Mismatched Origin -> 403
      const badOriginRes = await app.request(req.path, {
        method: req.method,
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
          'Sec-Fetch-Site': 'same-origin',
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: req.body,
      });
      expect(badOriginRes.status, `bad Origin ${req.method}`).toBe(403);

      // 3. Origin: null -> 403
      const nullOriginRes = await app.request(req.path, {
        method: req.method,
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
          Origin: 'null',
          'Content-Type': 'application/json',
        },
        body: req.body,
      });
      expect(nullOriginRes.status, `null Origin ${req.method}`).toBe(403);

      // 4. Non-JSON Content-Type -> 415
      const badCtRes = await app.request(req.path, {
        method: req.method,
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
          'Sec-Fetch-Site': 'same-origin',
          Origin: 'https://nia.tailnet.ts.net',
          'Content-Type': 'text/plain',
        },
        body: req.body,
      });
      expect(badCtRes.status, `text/plain ${req.method}`).toBe(415);

      // 5. Missing Content-Type -> 415
      const missingCtRes = await app.request(req.path, {
        method: req.method,
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
          'Sec-Fetch-Site': 'same-origin',
          Origin: 'https://nia.tailnet.ts.net',
        },
        body: req.body,
      });
      expect(missingCtRes.status, `missing Content-Type ${req.method}`).toBe(415);

      // 6. Valid same-origin JSON request succeeds
      const okRes = await app.request(req.path, {
        method: req.method,
        headers: {
          Host: 'nia.tailnet.ts.net',
          'Tailscale-User-Login': 'owner@example.com',
          'Sec-Fetch-Site': 'same-origin',
          Origin: 'https://nia.tailnet.ts.net',
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: req.body,
      });
      expect(okRes.status, `valid ${req.method}`).toBeGreaterThanOrEqual(200);
      expect(okRes.status, `valid ${req.method}`).toBeLessThan(300);
    }

    // Wrong scheme on Origin for DASHBOARD_BASE_URL -> 403
    const httpOriginRes = await app.request('/api/bookmarks', {
      method: 'POST',
      headers: {
        Host: 'nia.tailnet.ts.net',
        'Tailscale-User-Login': 'owner@example.com',
        Origin: 'http://nia.tailnet.ts.net',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(httpOriginRes.status).toBe(403);
  });
});
