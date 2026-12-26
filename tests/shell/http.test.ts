import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { createBookmarkCapability } from '../../src/capabilities/bookmark/index.js';
import { CapabilityRegistryError, type Capability } from '../../src/shell/capability.js';
import { createShellApp } from '../../src/shell/http.js';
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
});
