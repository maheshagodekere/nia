import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBookmarkCapability } from '../../src/capabilities/bookmark/index.js';
import { CapabilityRegistryError, type Capability } from '../../src/shell/capability.js';
import { createShellApp, DEFAULT_SSE_HEARTBEAT_MS } from '../../src/shell/http.js';
import { createShellLogger } from '../../src/shell/logger.js';
import { createTestDatabase, type TestDatabase } from '../helpers/test-db.js';

describe('Assistant Shell HTTP API', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function setupDb(): TestDatabase {
    const testDb = createTestDatabase('nia-http-');
    cleanups.push(() => testDb.cleanup());
    return testDb;
  }

  it('returns 200 { ok: true } from GET /api/health when SQLite is healthy', async () => {
    const testDb = setupDb();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCapability()],
    });

    const res = await app.request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('returns 503 from GET /api/health when SQLite SELECT 1 fails', async () => {
    const testDb = setupDb();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCapability()],
    });

    testDb.close();

    const res = await app.request('/api/health');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(false);
  });

  it('exposes statically registered Capability metadata on GET /api/capabilities', async () => {
    const testDb = setupDb();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCapability()],
    });

    const res = await app.request('/api/capabilities');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      capabilities: [
        {
          id: 'bookmarks',
          name: 'Bookmarks',
          description: 'Capture URLs into concise summaries and normalized Tags for recall.',
          routePath: '/bookmarks',
        },
      ],
    });
  });

  it('mounts Capability Hono sub-routers under /api/<capability.id> and validates collisions', async () => {
    const testDb = setupDb();
    const subRouter = new Hono();
    subRouter.get('/ping', (c) => c.json({ capability: 'demo', pong: true }));

    const demoCapability: Capability = {
      metadata: {
        id: 'demo',
        name: 'Demo',
        description: 'Demo Capability',
        routePath: '/demo',
      },
      router: subRouter,
    };

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCapability(), demoCapability],
    });

    const res = await app.request('/api/demo/ping');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ capability: 'demo', pong: true });

    expect(() =>
      createShellApp({
        sqlite: testDb.sqlite,
        capabilities: [demoCapability, demoCapability],
      }),
    ).toThrowError(CapabilityRegistryError);
  });

  it('serves SPA index.html for client routes while keeping unknown /api/* paths as 404', async () => {
    const testDb = setupDb();
    const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-spa-'));
    cleanups.push(() => fs.rmSync(staticDir, { recursive: true, force: true }));
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      '<!doctype html><html><body><div id="root">Nia Tag Dashboard</div></body></html>',
    );

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [createBookmarkCapability()],
      staticDir,
    });

    const spaRes = await app.request('/bookmarks');
    expect(spaRes.status).toBe(200);
    expect(await spaRes.text()).toContain('Nia Tag Dashboard');

    const apiMissingRes = await app.request('/api/does-not-exist');
    expect(apiMissingRes.status).toBe(404);
  });

  it('sends 25s : keepalive SSE heartbeats with no-cache/no-buffering headers and closes stream on shutdownSignal', async () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());

    const testDb = setupDb();
    const shutdownController = new AbortController();
    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [],
      shutdownSignal: shutdownController.signal,
    });

    expect(DEFAULT_SSE_HEARTBEAT_MS).toBe(25_000);

    const res = await app.request('/api/events');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-cache');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    await vi.advanceTimersByTimeAsync(25_000);
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(decoder.decode(first.value)).toBe(': keepalive\n\n');

    shutdownController.abort();
    const closed = await reader.read();
    expect(closed.done).toBe(true);
  });

  it('never leaks secrets in uncaught HTTP error responses or structured error logs', async () => {
    const testDb = setupDb();
    const botToken = '777888999:SecretBotTokenForHttpTest';
    const geminiKey = 'AIzaSyHttpHandlerSecretKey1234567890';
    const stderrLines: string[] = [];
    const logger = createShellLogger({
      level: 'info',
      secrets: [botToken, geminiKey],
      stdout: () => {},
      stderr: (line) => stderrLines.push(line),
    });

    const failingRouter = new Hono();
    failingRouter.get('/boom', () => {
      throw new Error(
        `Upstream error at https://api.telegram.org/bot${botToken}/sendMessage with key ${geminiKey}`,
      );
    });

    const app = createShellApp({
      sqlite: testDb.sqlite,
      capabilities: [
        {
          metadata: {
            id: 'boomcap',
            name: 'Boom',
            description: 'Throws',
            routePath: '/boom',
          },
          router: failingRouter,
        },
      ],
      logger,
    });

    const res = await app.request('/api/boomcap/boom');
    expect(res.status).toBe(500);
    const bodyText = await res.text();
    expect(JSON.parse(bodyText)).toEqual({ error: 'internal_error' });
    expect(bodyText).not.toContain(botToken);
    expect(bodyText).not.toContain(geminiKey);

    expect(stderrLines).toHaveLength(1);
    expect(stderrLines[0]).not.toContain(botToken);
    expect(stderrLines[0]).not.toContain(geminiKey);
    expect(stderrLines[0]).toContain('/bot[REDACTED]/sendMessage');
  });
});
