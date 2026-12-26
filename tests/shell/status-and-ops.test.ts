import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBookmarkCapability } from '../../src/capabilities/bookmark/index.js';
import { shellState } from '../../src/db/schema.js';
import { createAssistantShell } from '../../src/shell/assistant-shell.js';
import type { Capability } from '../../src/shell/capability.js';
import { FakeClock } from '../../src/shell/clock.js';
import { FakeLlmClient, LlmError } from '../../src/shell/llm.js';
import {
  createShellTestHarness,
  FakeTelegramApiClient,
  type ShellTestHarness,
} from '../helpers/shell-harness.js';
import { createTestDatabase } from '../helpers/test-db.js';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_GIB = 1024 ** 3;

describe('Aggregated GET /api/status and Telegram /status', () => {
  const harnesses: ShellTestHarness[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempBackupDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-status-backup-'));
    tempDirs.push(dir);
    return dir;
  }

  it('enforces Tailscale auth on GET /api/status and aggregates host, disk, backup, poller, and every Capability getStatus()', async () => {
    const backupDir = makeTempBackupDir();
    const startMs = Date.parse('2026-05-01T12:00:00Z');
    const lastBackupTs = new Date(startMs - 4 * ONE_HOUR_MS).toISOString();

    fs.writeFileSync(
      path.join(backupDir, 'last-backup.json'),
      JSON.stringify({
        timestamp: lastBackupTs,
        status: 'ok',
        sizeBytes: 24_576,
        filename: 'nia-2026-05-01-080000.db.gz',
        remoteSyncStatus: 'skipped',
      }),
    );

    const extraCap: Capability = {
      metadata: {
        id: 'notes',
        name: 'Notes',
        description: 'Secondary Capability',
        routePath: '/notes',
      },
      getStatus: () => ({
        ok: true,
        summary: '42 notes indexed',
        metrics: { totalNotes: 42 },
      }),
    };

    const harness = createShellTestHarness({
      initialTimeMs: startMs,
      auth: {
        authMode: 'tailscale',
        allowedTailscaleUser: 'owner@example.com',
        dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      },
      ops: {
        backupDir,
        dataDir: backupDir,
        getDiskStats: () => ({
          totalBytes: 100 * ONE_GIB,
          freeBytes: 40 * ONE_GIB,
        }),
      },
      extraCapabilities: [extraCap],
    });
    harnesses.push(harness);

    // Advance 90 minutes and run one poll + seed Bookmark & failed Capture
    harness.clock.advance(90 * 60 * 1000);
    await harness.pollOnce();

    const repo = harness.shell.bookmarkCapability.repository!;
    const doneCap = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/saved',
      canonicalUrl: 'https://example.com/saved',
      nowMs: harness.clock.now(),
    });
    repo.completeCaptureWithBookmark({
      captureId: doneCap.id,
      canonicalUrl: 'https://example.com/saved',
      rawUrl: 'https://example.com/saved',
      resolvedUrl: null,
      domain: 'example.com',
      platform: 'web',
      title: 'Saved Doc',
      summary: 'A concise summary.',
      userNote: null,
      author: null,
      publishedAt: null,
      completeness: 'full',
      completenessReason: null,
      extractorUsed: 'stage2:http+defuddle',
      tags: ['docs'],
      nowMs: harness.clock.now(),
    });
    const failedCap = repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/failed',
      canonicalUrl: 'https://example.com/failed',
      nowMs: harness.clock.now(),
    });
    repo.markCaptureFailed(failedCap.id, 'llm_unavailable', 'Gemini 503', harness.clock.now());

    // 1. Unauthenticated request receives 403 in AUTH_MODE=tailscale
    const unauthRes = await harness.request('/api/status', {
      headers: { Host: 'nia.tailnet.ts.net' },
    });
    expect(unauthRes.status).toBe(403);

    // 2. GET /api/health remains accessible without auth on loopback
    const healthRes = await harness.request('/api/health', {
      headers: { Host: '127.0.0.1:3000' },
    });
    expect(healthRes.status).toBe(200);

    // 3. Authenticated GET /api/status returns full aggregated report
    const res = await harness.request('/api/status', {
      headers: {
        Host: 'nia.tailnet.ts.net',
        'Tailscale-User-Login': 'owner@example.com',
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({
      ok: true,
      host: {
        uptimeSeconds: 5400,
        startedAt: startMs,
      },
      disk: {
        totalBytes: 100 * ONE_GIB,
        freeBytes: 40 * ONE_GIB,
        freePercent: 40,
        lowDisk: false,
      },
      backup: {
        status: 'ok',
        stale: false,
        failed: false,
        filename: 'nia-2026-05-01-080000.db.gz',
        sizeBytes: 24_576,
      },
      telegramPoller: {
        lastPollAt: startMs + 90 * 60 * 1000,
        conflictStreak: 0,
        consecutiveErrors: 0,
      },
      warnings: [],
      capabilities: {
        bookmarks: {
          ok: true,
          metrics: {
            totalBookmarks: 1,
            captures: {
              queued: 0,
              extracting: 0,
              summarizing: 0,
              failed: 1,
            },
            lastLlmError: {
              code: 'llm_unavailable',
              message: 'Gemini 503',
            },
          },
        },
        notes: {
          ok: true,
          summary: '42 notes indexed',
          metrics: { totalNotes: 42 },
        },
      },
    });

    const host = body.host as { sqliteSizeBytes: number | null; memory: { rssBytes: number } };
    expect(host.sqliteSizeBytes).toBeGreaterThan(0);
    expect(host.memory.rssBytes).toBeGreaterThan(0);
  });

  it('surfaces stale (>36h) backup and low disk warnings in GET /api/status and renders crisp HTML digest on Telegram /status', async () => {
    const backupDir = makeTempBackupDir();
    const nowMs = Date.parse('2026-05-03T12:00:00Z');
    const staleBackupTs = new Date(nowMs - 40 * ONE_HOUR_MS).toISOString();

    fs.writeFileSync(
      path.join(backupDir, 'last-backup.json'),
      JSON.stringify({
        timestamp: staleBackupTs,
        status: 'ok',
        sizeBytes: 12_345,
        filename: 'nia-2026-05-01-200000.db.gz',
        remoteSyncStatus: 'ok',
      }),
    );

    const harness = createShellTestHarness({
      initialTimeMs: nowMs,
      ops: {
        backupDir,
        dataDir: backupDir,
        getDiskStats: () => ({
          totalBytes: 50 * ONE_GIB,
          freeBytes: Math.floor(0.7 * ONE_GIB), // < 1 GB AND < 10%
        }),
      },
    });
    harnesses.push(harness);

    // Check /api/status warnings
    const res = await harness.request('/api/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      backup: { status: string; stale: boolean; ageHours: number };
      disk: { lowDisk: boolean; freePercent: number };
      warnings: Array<{ id: string; message: string }>;
    };

    expect(body.ok).toBe(false);
    expect(body.backup.status).toBe('stale');
    expect(body.backup.stale).toBe(true);
    expect(body.backup.ageHours).toBeCloseTo(40, 1);
    expect(body.disk.lowDisk).toBe(true);
    expect(body.warnings.map((w) => w.id)).toEqual(
      expect.arrayContaining(['backup_stale', 'low_disk']),
    );

    // Check Telegram /status renders HTML digest
    harness.telegram.enqueueMessage({ updateId: 10, text: '/status' });
    await harness.pollOnce();

    expect(harness.telegram.sentMessages).toHaveLength(1);
    const sent = harness.telegram.sentMessages[0]!;
    expect(sent.parse_mode).toBe('HTML');
    expect(sent.link_preview_options).toEqual({ is_disabled: true });
    expect(sent.text).toContain('Nia Status');
    expect(sent.text).toContain('Degraded');
    expect(sent.text).toContain('Disk');
    expect(sent.text).toContain('Backup');
    expect(sent.text).toContain('Poller');
    expect(sent.text).toContain('Bookmarks');
  });
});

describe('Proactive 12h-cooled-down Telegram DM ops alerts and HEALTHCHECK_PING_URL', () => {
  const harnesses: ShellTestHarness[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('alerts on stale (>36h) backup, failed backup, and low disk (<10% OR <1GB) with 12h cooldown persisted in shell_state across restarts', async () => {
    const backupDir = makeTempDir('nia-ops-alert-');
    const testDb = createTestDatabase('nia-ops-restart-');
    const startMs = Date.parse('2026-05-05T12:00:00Z');
    const clock = new FakeClock(startMs);
    const telegram1 = new FakeTelegramApiClient(123_456);

    // 1. Stale backup (38h old) + low disk by percentage (<10% free, even though >1GB free)
    fs.writeFileSync(
      path.join(backupDir, 'last-backup.json'),
      JSON.stringify({
        timestamp: new Date(startMs - 38 * ONE_HOUR_MS).toISOString(),
        status: 'ok',
        sizeBytes: 10_240,
        filename: 'nia-stale.db.gz',
        remoteSyncStatus: 'skipped',
      }),
    );

    let diskSample = {
      totalBytes: 100 * ONE_GIB,
      freeBytes: 8 * ONE_GIB, // 8% free (< 10%)
    };

    const shell1 = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: 123_456,
      telegram: telegram1,
      llm: new FakeLlmClient(() => ({ title: 'T', summary: 'S', tags: ['a'] })),
      capabilities: (ctx) => [
        createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          autoStartWorker: false,
          onOpsAlert: ctx.recordOpsAlert,
        }),
      ],
      clock,
      autoStartOpsMonitor: false,
      telegramPacer: false,
      ops: {
        databasePath: testDb.dbPath,
        backupDir,
        dataDir: backupDir,
        getDiskStats: () => diskSample,
      },
    });

    await shell1.opsMonitor.checkNow();

    expect(telegram1.sentMessages).toHaveLength(2);
    expect(telegram1.sentMessages.every((m) => m.chat_id === 123_456)).toBe(true);
    expect(telegram1.sentMessages.some((m) => /backup/i.test(m.text) && /stale/i.test(m.text))).toBe(
      true,
    );
    expect(telegram1.sentMessages.some((m) => /disk/i.test(m.text))).toBe(true);

    // Cooldown timestamps persisted in shell_state
    const stateKeys = testDb.db
      .select()
      .from(shellState)
      .all()
      .map((r) => r.key);
    expect(stateKeys).toContain('ops.alert_last_sent.backup_stale');
    expect(stateKeys).toContain('ops.alert_last_sent.low_disk');

    // Immediate re-check within 12h sends ZERO duplicate alerts
    clock.advance(6 * ONE_HOUR_MS);
    await shell1.opsMonitor.checkNow();
    expect(telegram1.sentMessages).toHaveLength(2);

    // Simulate process restart with a brand-new Assistant Shell on the SAME SQLite DB (still within 12h)
    const telegram2 = new FakeTelegramApiClient(123_456);
    const shell2 = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: 123_456,
      telegram: telegram2,
      llm: new FakeLlmClient(() => ({ title: 'T', summary: 'S', tags: ['a'] })),
      capabilities: (ctx) => [
        createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          autoStartWorker: false,
          onOpsAlert: ctx.recordOpsAlert,
        }),
      ],
      clock,
      autoStartOpsMonitor: false,
      telegramPacer: false,
      ops: {
        databasePath: testDb.dbPath,
        backupDir,
        dataDir: backupDir,
        getDiskStats: () => diskSample,
      },
    });

    await shell2.opsMonitor.checkNow();
    expect(telegram2.sentMessages).toHaveLength(0);

    // Distinct condition (failed backup) fires immediately without being blocked by backup_stale cooldown
    fs.writeFileSync(
      path.join(backupDir, 'last-backup.json'),
      JSON.stringify({
        timestamp: new Date(clock.now()).toISOString(),
        status: 'failed',
        sizeBytes: null,
        filename: null,
        remoteSyncStatus: 'skipped',
        error: 'disk full during VACUUM INTO',
      }),
    );
    await shell2.opsMonitor.checkNow();
    expect(telegram2.sentMessages).toHaveLength(1);
    expect(telegram2.sentMessages[0]!.text).toContain('Backup failed');

    // After >= 12h from initial low_disk alert, low disk by absolute threshold (<1 GB even if >10%) fires again
    clock.advance(6 * ONE_HOUR_MS);
    diskSample = {
      totalBytes: 2 * ONE_GIB,
      freeBytes: Math.floor(0.5 * ONE_GIB), // 25% free, but < 1 GB
    };
    await shell2.opsMonitor.checkNow();
    expect(telegram2.sentMessages).toHaveLength(2);
    expect(telegram2.sentMessages[1]!.text).toMatch(/disk/i);

    testDb.cleanup();
  });

  it('alerts immediately on Gemini 401/403 auth error and after 3+ consecutive LLM errors', async () => {
    let llmCallCount = 0;
    const harness = createShellTestHarness({
      llmHandler: () => {
        llmCallCount += 1;
        if (llmCallCount === 1) {
          throw new LlmError({
            code: 'llm_auth_error',
            message: 'HTTP 401 Invalid API key',
            retryable: false,
            httpStatus: 401,
          });
        }
        throw new LlmError({
          code: 'llm_unavailable',
          message: 'HTTP 503 Service unavailable',
          retryable: false,
          httpStatus: 503,
        });
      },
    });
    harnesses.push(harness);

    const repo = harness.shell.bookmarkCapability.repository!;

    // 1. Immediate alert on Gemini 401 auth error
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/auth-err',
      canonicalUrl: 'https://example.com/auth-err',
      nowMs: harness.clock.now(),
    });
    await harness.drainCaptures();

    const authAlerts = harness.telegram.sentMessages.filter((m) =>
      /auth|401|GEMINI_API_KEY/i.test(m.text),
    );
    expect(authAlerts).toHaveLength(1);

    // 2. Two more consecutive non-auth LLM errors (total consecutive = 3: auth + 2 unavailable) -> triggers consecutive alert
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/err-2',
      canonicalUrl: 'https://example.com/err-2',
      nowMs: harness.clock.now() + 1000,
    });
    await harness.drainCaptures();
    expect(
      harness.telegram.sentMessages.filter((m) => /consecutive LLM/i.test(m.text)),
    ).toHaveLength(0);

    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/err-3',
      canonicalUrl: 'https://example.com/err-3',
      nowMs: harness.clock.now() + 2000,
    });
    await harness.drainCaptures();

    const consecutiveAlerts = harness.telegram.sentMessages.filter((m) =>
      /consecutive LLM/i.test(m.text),
    );
    expect(consecutiveAlerts).toHaveLength(1);

    // 4th consecutive error within 12h is suppressed by cooldown
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/err-4',
      canonicalUrl: 'https://example.com/err-4',
      nowMs: harness.clock.now() + 3000,
    });
    await harness.drainCaptures();
    expect(
      harness.telegram.sentMessages.filter((m) => /consecutive LLM/i.test(m.text)),
    ).toHaveLength(1);
  });

  it('alerts after 3+ consecutive yt-dlp failures with 12h cooldown', async () => {
    const harness = createShellTestHarness({
      httpFetch: async () => ({
        status: 404,
        headers: { 'content-type': 'text/plain' },
        body: 'not found',
      }),
      runSubprocess: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'ERROR: unable to extract player response',
      }),
    });
    harnesses.push(harness);

    const repo = harness.shell.bookmarkCapability.repository!;

    // First 2 failures -> no ops alert yet
    for (let i = 1; i <= 2; i++) {
      repo.enqueueCapture({
        kind: 'capture',
        rawUrl: `https://www.youtube.com/watch?v=ytfail0000${i}`,
        canonicalUrl: `https://www.youtube.com/watch?v=ytfail0000${i}`,
        nowMs: harness.clock.now() + i * 1000,
      });
    }
    await harness.drainCaptures();
    expect(harness.telegram.sentMessages.filter((m) => /yt-dlp/i.test(m.text))).toHaveLength(0);

    // 3rd consecutive failure -> immediate yt-dlp ops alert
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://www.youtube.com/watch?v=ytfail00003',
      canonicalUrl: 'https://www.youtube.com/watch?v=ytfail00003',
      nowMs: harness.clock.now() + 3000,
    });
    await harness.drainCaptures();
    expect(harness.telegram.sentMessages.filter((m) => /yt-dlp/i.test(m.text))).toHaveLength(1);

    // 4th consecutive failure within 12h -> suppressed by cooldown
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://www.youtube.com/watch?v=ytfail00004',
      canonicalUrl: 'https://www.youtube.com/watch?v=ytfail00004',
      nowMs: harness.clock.now() + 4000,
    });
    await harness.drainCaptures();
    expect(harness.telegram.sentMessages.filter((m) => /yt-dlp/i.test(m.text))).toHaveLength(1);
  });

  it('pings HEALTHCHECK_PING_URL on schedule when configured, logs failures without crashing Captures, and skips when unset', async () => {
    vi.useFakeTimers();
    const pingCalls: string[] = [];
    let shouldFailPing = false;

    // 1. Configured HEALTHCHECK_PING_URL
    const harnessWithPing = createShellTestHarness({
      ops: {
        healthcheckPingUrl: 'https://hc-ping.example.com/uuid-123',
        healthcheckIntervalMs: 60_000,
        opsCheckIntervalMs: 0,
        pingFetch: async (url) => {
          pingCalls.push(String(url));
          if (shouldFailPing) {
            throw new Error('ECONNRESET');
          }
          return new Response('OK', { status: 200 });
        },
      },
    });
    harnesses.push(harnessWithPing);

    harnessWithPing.shell.opsMonitor.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pingCalls).toEqual(['https://hc-ping.example.com/uuid-123']);

    // Ping failure does NOT crash or disrupt Captures
    shouldFailPing = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pingCalls).toHaveLength(2);

    // Captures still complete normally after a failed healthcheck ping
    harnessWithPing.telegram.enqueueMessage({
      updateId: 50,
      text: 'https://example.com/after-ping-error',
    });
    await harnessWithPing.pollOnce();
    await harnessWithPing.drainCaptures();
    expect(harnessWithPing.shell.bookmarkCapability.repository!.getCounts().bookmarkCount).toBe(1);

    harnessWithPing.shell.opsMonitor.stop();

    // 2. Unset HEALTHCHECK_PING_URL -> zero external pings
    const unsetPingCalls: string[] = [];
    const harnessWithoutPing = createShellTestHarness({
      ops: {
        healthcheckPingUrl: undefined,
        healthcheckIntervalMs: 60_000,
        opsCheckIntervalMs: 0,
        pingFetch: async (url) => {
          unsetPingCalls.push(String(url));
          return new Response('OK', { status: 200 });
        },
      },
    });
    harnesses.push(harnessWithoutPing);

    harnessWithoutPing.shell.opsMonitor.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(unsetPingCalls).toEqual([]);
    harnessWithoutPing.shell.opsMonitor.stop();
  });

  it('alerts immediately on Gemini 403 auth error, resets consecutive LLM error streak on success, and alerts on Telegram poller 409 conflicts with 12h cooldown', async () => {
    let call = 0;
    const harness = createShellTestHarness({
      llmHandler: () => {
        call += 1;
        if (call === 1 || call === 2) {
          throw new LlmError({
            code: 'llm_unavailable',
            message: 'Temporary 503',
            retryable: false,
            httpStatus: 503,
          });
        }
        if (call === 3) {
          return {
            title: 'Recovered Article',
            summary: 'LLM recovered before hitting 3 consecutive failures.',
            tags: ['recovery'],
          };
        }
        throw new LlmError({
          code: 'llm_auth_error',
          message: 'HTTP 403 Forbidden',
          retryable: false,
          httpStatus: 403,
        });
      },
    });
    harnesses.push(harness);

    const repo = harness.shell.bookmarkCapability.repository!;
    for (let i = 1; i <= 3; i++) {
      repo.enqueueCapture({
        kind: 'capture',
        rawUrl: `https://example.com/streak-${i}`,
        canonicalUrl: `https://example.com/streak-${i}`,
        nowMs: harness.clock.now() + i * 1000,
      });
      await harness.drainCaptures();
    }

    // 2 errors + 1 success => streak reset to 0, ZERO ops alerts sent
    expect(harness.telegram.sentMessages).toHaveLength(0);

    // Next call returns 403 -> immediate llm_auth_error alert, still no consecutive-3 alert
    repo.enqueueCapture({
      kind: 'capture',
      rawUrl: 'https://example.com/auth-403',
      canonicalUrl: 'https://example.com/auth-403',
      nowMs: harness.clock.now() + 4000,
    });
    await harness.drainCaptures();

    expect(
      harness.telegram.sentMessages.filter((m) => /403|Gemini auth/i.test(m.text)),
    ).toHaveLength(1);
    expect(
      harness.telegram.sentMessages.filter((m) => /consecutive LLM/i.test(m.text)),
    ).toHaveLength(0);

    // Telegram poller 409 conflict alerts once and is cooled down for 12h
    await harness.shell.opsMonitor.recordPollerError({
      status: 409,
      message: 'Conflict: terminated by other getUpdates request',
      conflictStreak: 1,
      consecutiveErrors: 1,
    });
    await harness.shell.opsMonitor.recordPollerError({
      status: 409,
      message: 'Conflict: terminated by other getUpdates request',
      conflictStreak: 2,
      consecutiveErrors: 2,
    });

    expect(
      harness.telegram.sentMessages.filter((m) => /409 Conflict/i.test(m.text)),
    ).toHaveLength(1);
  });

  it('renders generic Capability detailLines in /status and uses CapabilityOpsAlert.title without Capability-specific hardcoding (ADR-0003)', async () => {
    const customCap: Capability = {
      metadata: {
        id: 'notes',
        name: 'Notes',
        description: 'Custom v2 Capability',
        routePath: '/notes',
      },
      getStatus: () => ({
        ok: false,
        summary: '12 notes · sync degraded',
        detailLines: ['Queue: 2 pending · 1 failed'],
        alerts: [
          {
            key: 'notes_sync_failed',
            severity: 'warning',
            title: 'Notes sync failures',
            message: '3 consecutive sync timeouts',
          },
        ],
      }),
    };

    const harness = createShellTestHarness({
      extraCapabilities: [customCap],
    });
    harnesses.push(harness);

    harness.telegram.enqueueMessage({ updateId: 801, text: '/status' });
    await harness.pollOnce();

    const statusMsg = harness.telegram.sentMessages[0]!;
    expect(statusMsg.text).toContain('Notes:');
    expect(statusMsg.text).toContain('Queue: 2 pending · 1 failed');

    await harness.shell.opsMonitor.checkNow();
    const alertMsg = harness.telegram.sentMessages.find((m) =>
      m.text.includes('Notes sync failures'),
    );
    expect(alertMsg).toBeDefined();
    expect(alertMsg!.text).toContain('3 consecutive sync timeouts');
  });
});
