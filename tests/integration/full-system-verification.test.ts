import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExtractionHttpResponse } from '../../src/capabilities/bookmark/extractor.js';
import {
  createBookmarkCapability,
  type BookmarkCapabilityInstance,
} from '../../src/capabilities/bookmark/index.js';
import { verifyAndRebuildBookmarksAfterRestore } from '../../src/capabilities/bookmark/restore.js';
import { captures } from '../../src/db/schema.js';
import { createAssistantShell } from '../../src/shell/assistant-shell.js';
import { runOnlineBackup } from '../../src/shell/backup.js';
import { FakeClock } from '../../src/shell/clock.js';
import { FakeLlmClient, LlmError } from '../../src/shell/llm.js';
import { restoreDatabaseFromSnapshot } from '../../src/shell/restore.js';
import type { PacerScheduler } from '../../src/shell/telegram-pacer.js';
import { FakeTelegramApiClient } from '../helpers/shell-harness.js';
import { createTestDatabase } from '../helpers/test-db.js';

const ONE_HOUR_MS = 60 * 60 * 1000;
const ONE_GIB = 1024 ** 3;

const TAILSCALE_AUTH_HEADERS = {
  Host: 'nia.tailnet.ts.net',
  'Tailscale-User-Login': 'owner@example.com',
};

const MUTATING_JSON_HEADERS = {
  ...TAILSCALE_AUTH_HEADERS,
  Origin: 'https://nia.tailnet.ts.net',
  'Sec-Fetch-Site': 'same-origin',
  'Content-Type': 'application/json',
};

describe('Full-Stack Nia v1 System Integration Verification (Spec #17 & Ticket #26)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('verifies the entire integrated Assistant Shell + Bookmark Capability lifecycle end-to-end with zero live network calls or real sleeps', async () => {
    const testDb = createTestDatabase('nia-full-e2e-');
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-full-backup-'));
    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nia-full-restore-'));
    cleanups.push(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rmSync(restoreDir, { recursive: true, force: true }));
    cleanups.push(() => testDb.cleanup());

    const startMs = Date.parse('2026-06-01T10:00:00Z');
    const clock = new FakeClock(startMs);
    const allowedUserId = 777_001;
    const telegram = new FakeTelegramApiClient(allowedUserId);

    // Track external boundary invocations
    let retryArticleHttpFetches = 0;
    let mediumFetchMode: 'paywalled' | 'bot_blocked' | 'full' = 'paywalled';
    let failRetryArticleLlm = true;
    let browserClosed = false;
    const httpRequestedUrls: string[] = [];
    const seenPromptExistingTags: string[] = [];
    const pingedUrls: string[] = [];

    const llm = new FakeLlmClient((req) => {
      const existingMatch = /<existing_tags>([\s\S]*?)<\/existing_tags>/.exec(req.userPrompt);
      if (existingMatch?.[1]) {
        seenPromptExistingTags.push(existingMatch[1].trim());
      }

      if (req.userPrompt.includes('retry-me.example.com')) {
        if (failRetryArticleLlm) {
          throw new LlmError({
            code: 'llm_unavailable',
            message: 'Simulated Gemini 503 outage',
            retryable: true,
            httpStatus: 503,
          });
        }
        return {
          title: 'Resilient Pre-LLM Checkpoints',
          summary:
            'Checkpointing extracted text in SQLite prevents duplicate scraping on LLM retries.\n- Zero re-scrape on retry\n- Durable Failed state',
          tags: ['sqlite', 'resilience'],
        };
      }

      if (req.userPrompt.includes('x.com/systemsdev/status/1234567890')) {
        return {
          title: 'SystemsDev on SQLite WAL Concurrency',
          summary:
            'Single-process SQLite WAL handles thousands of reads alongside serialized writes.\n- Avoids multi-process SQLITE_BUSY\n- Predictable tail latency',
          tags: ['SQLite', 'article', 'systems'],
        };
      }

      if (req.userPrompt.includes('youtube.com/watch?v=dQw4w9WgXcQ')) {
        return {
          title: 'Designing Local-First Personal Assistants',
          summary:
            'A deep talk on local-first personal tools with zero SaaS lock-in.\n- Outbound long-polling works behind CGNAT\n- Deterministic routing beats LLM routers',
          tags: ['local-first', 'systems'],
        };
      }

      if (req.userPrompt.includes('medium.com/@author/paywalled-post')) {
        if (req.userPrompt.includes('completeness="full"')) {
          return {
            title: 'Production Tailscale Patterns (Full)',
            summary:
              'Full guide covering Tailscale Serve, MagicDNS HTTPS, and loopback-only binding.\n- Zero open router ports\n- Identity allowlists + CSRF guards',
            tags: ['tailscale', 'security', 'networking', 'ubuntu', 'ops', 'extra-ignored'],
          };
        }
        return {
          title: 'Production Tailscale Patterns',
          summary: 'Paywalled preview introducing Tailscale Serve for private home servers.',
          tags: ['tailscale', 'security'],
        };
      }

      if (req.userPrompt.includes('instagram.com/reel/Cxyz123')) {
        return {
          title: 'CSS Grid Layout Reel',
          summary: 'Instagram Reel saved behind login wall with user note on CSS grid tricks.',
          tags: ['css'],
        };
      }

      if (req.userPrompt.includes('192.168.1.1/admin')) {
        return {
          title: 'Home Router Admin',
          summary: 'Private LAN URL blocked by SSRF guard; URL and user note preserved.',
          tags: ['homelab'],
        };
      }

      return {
        title: 'Generic Saved Page',
        summary: 'Saved reference page.',
        tags: ['reference'],
      };
    });

    const pacerScheduler: PacerScheduler = {
      setTimeout(fn, delayMs) {
        let cancelled = false;
        queueMicrotask(() => {
          if (cancelled) return;
          clock.advance(Math.max(1, delayMs));
          fn();
        });
        return {
          cancel: () => {
            cancelled = true;
          },
        } as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout(handle) {
        (handle as unknown as { cancel?: () => void })?.cancel?.();
      },
    };

    let bookmarkCapability!: BookmarkCapabilityInstance;

    const shell = createAssistantShell({
      db: testDb.db,
      sqlite: testDb.sqlite,
      allowedTelegramUserId: allowedUserId,
      dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      telegram,
      llm,
      clock,
      autoStartOpsMonitor: false,
      sseHeartbeatMs: 0,
      // Real 4-tier outbound pacer driven deterministically by FakeClock (zero real sleeps!)
      telegramPacer: {
        scheduler: pacerScheduler,
      },
      auth: {
        authMode: 'tailscale',
        allowedTailscaleUser: 'Owner@Example.com',
        dashboardBaseUrl: 'https://nia.tailnet.ts.net',
        host: '127.0.0.1',
      },
      ops: {
        databasePath: testDb.dbPath,
        backupDir,
        dataDir: backupDir,
        healthcheckPingUrl: 'https://hc-ping.example.com/nia-v1',
        opsCheckIntervalMs: 0,
        healthcheckIntervalMs: 0,
        getDiskStats: () => ({ totalBytes: 100 * ONE_GIB, freeBytes: 42 * ONE_GIB }),
        pingFetch: async (url) => {
          pingedUrls.push(url);
          return new Response('ok', { status: 200 });
        },
      },
      cleanupHooks: [
        {
          name: 'playwright-browser',
          run: () => {
            browserClosed = true;
          },
        },
      ],
      capabilities: (ctx) => {
        bookmarkCapability = createBookmarkCapability({
          db: ctx.db,
          sqlite: ctx.sqlite,
          llm: ctx.llm,
          eventBus: ctx.eventBus,
          telegram: ctx.telegram,
          statusReplies: ctx.statusReplies,
          clock: ctx.clock,
          dashboardBaseUrl: ctx.dashboardBaseUrl,
          autoStartWorker: false,
          onOpsAlert: ctx.recordOpsAlert,
          sleep: async (ms) => {
            clock.advance(ms);
          },
          random: () => 0.5,
          extractionPorts: {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchWithBrowser: async (url) => ({
          ok: false,
          status: 403,
          finalUrl: url,
          html: '<html><head><title>Just a moment...</title></head><body>Checking if the site connection is secure</body></html>',
        }),
        httpFetch: async (url): Promise<ExtractionHttpResponse> => {
          httpRequestedUrls.push(url);

          // 1. x.com via FxEmbed
          if (url.startsWith('https://api.fxtwitter.com/')) {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                code: 200,
                tweet: {
                  id: '1234567890',
                  text: 'Running SQLite in WAL mode inside a single Node.js modular monolith eliminates SQLITE_BUSY contention and gives predictable latency across concurrent reads and serialized writes.',
                  author: { name: 'Systems Dev', screen_name: 'systemsdev' },
                  created_timestamp: Math.floor(startMs / 1000) - 3600,
                },
              }),
            };
          }

          // 2. Medium article (changes state for non-downgrading Re-extract test)
          if (url.includes('medium.com/@author/paywalled-post')) {
            if (mediumFetchMode === 'paywalled') {
              return {
                status: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: `<!doctype html><html><head>
                  <title>Production Tailscale Patterns</title>
                  <script type="application/ld+json">{"@type":"NewsArticle","isAccessibleForFree":false,"headline":"Production Tailscale Patterns"}</script>
                </head><body><article><p>Member-only story</p><p>Tailscale Serve exposes local services safely over MagicDNS HTTPS without opening router ports or exposing residential IPs to the public internet. Read the opening teaser below before hitting the membership paywall wall for the complete deployment walkthrough.</p></article></body></html>`,
              };
            }
            if (mediumFetchMode === 'bot_blocked') {
              return {
                status: 403,
                headers: { 'content-type': 'text/html; charset=utf-8', server: 'cloudflare' },
                body: '<html><head><title>Just a moment...</title></head><body>Checking if the site connection is secure</body></html>',
              };
            }
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: `<!doctype html><html><head><title>Production Tailscale Patterns</title></head><body><article><h1>Production Tailscale Patterns</h1><p>${'Tailscale Serve provides encrypted private ingress with automatic Let’s Encrypt certificates and loopback-only local binding. '.repeat(8)}</p></article></body></html>`,
            };
          }

          // 3. Instagram login redirect -> Metadata-Only (login_wall)
          if (url.includes('instagram.com/reel/Cxyz123')) {
            return {
              status: 302,
              headers: { location: 'https://www.instagram.com/accounts/login/?next=/reel/Cxyz123/' },
              body: '',
            };
          }

          // 4. Retry-test web article
          if (url.includes('retry-me.example.com/checkpoint')) {
            retryArticleHttpFetches += 1;
            return {
              status: 200,
              headers: { 'content-type': 'text/html; charset=utf-8' },
              body: `<!doctype html><html><head><title>Resilient Pre-LLM Checkpoints</title></head><body><article><h1>Resilient Pre-LLM Checkpoints</h1><p>${'Checkpointing extracted content in SQLite before invoking external LLM APIs lets workers resume cleanly without re-scraping. '.repeat(6)}</p></article></body></html>`,
            };
          }

          return {
            status: 404,
            headers: { 'content-type': 'text/plain' },
            body: 'Not found',
          };
        },
        runSubprocess: async (command, args, opts) => {
          expect(command).toBe('yt-dlp');
          const cwd = opts?.cwd;
          if (cwd) {
            fs.writeFileSync(
              path.join(cwd, 'dQw4w9WgXcQ.en.vtt'),
              [
                'WEBVTT',
                '',
                '00:00:00.000 --> 00:00:03.000',
                'Local-first personal assistants keep your bookmarks private on your own Ubuntu PC.',
                '',
                '00:00:03.000 --> 00:00:06.000',
                'Local-first personal assistants keep your bookmarks private on your own Ubuntu PC. Outbound polling avoids router port forwarding.',
              ].join('\n'),
            );
          }
          expect(args).toContain('--skip-download');
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: 'dQw4w9WgXcQ',
              title: 'Designing Local-First Personal Assistants',
              channel: 'Local First Conf',
              description: 'Talk on self-hosted personal assistants.',
              subtitles: { en: [{ ext: 'vtt' }] },
            }),
            stderr: '',
          };
        },
      },
        });
        return [bookmarkCapability];
      },
    });
    const drainCaptures = () => bookmarkCapability.worker!.drain();
    cleanups.push(async () => {
      if (!shell.shutdownCoordinator.isShuttingDown) {
        await shell.stop('test-cleanup');
      }
    });

    // Subscribe to live /api/events SSE stream (authenticated via Tailscale header)
    const sseController = new AbortController();
    const sseRes = await shell.app.request('/api/events', {
      signal: sseController.signal,
      headers: TAILSCALE_AUTH_HEADERS,
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const sseChunks: string[] = [];
    const sseLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value));
        }
      } catch {
        // Stream closed on shutdown
      }
    })();

    // =========================================================================
    // STEP A: Auth, Host, and CSRF boundaries
    // =========================================================================
    expect((await shell.app.request('/api/health', { headers: { Host: '127.0.0.1:3000' } })).status).toBe(200);
    expect((await shell.app.request('/api/status', { headers: { Host: 'nia.tailnet.ts.net' } })).status).toBe(403);
    expect((await shell.app.request('/api/bookmarks', { headers: { Host: 'evil.example.com', 'Tailscale-User-Login': 'owner@example.com' } })).status).toBe(403);
    expect(
      (
        await shell.app.request('/api/bookmarks/1/reextract', {
          method: 'POST',
          headers: {
            ...TAILSCALE_AUTH_HEADERS,
            'Sec-Fetch-Site': 'cross-site',
            Origin: 'https://nia.tailnet.ts.net',
            'Content-Type': 'application/json',
          },
          body: '{}',
        })
      ).status,
    ).toBe(403);

    // =========================================================================
    // STEP B: Multi-URL Telegram burst intake + unauthorized ignore + SSRF block
    // =========================================================================
    telegram.enqueueUpdate({
      update_id: 1,
      message: {
        message_id: 900,
        chat: { id: 999_999, type: 'private' },
        from: { id: 999_999, first_name: 'Stranger' },
        text: 'https://evil.example.com/must-be-ignored',
      },
    });
    telegram.enqueueMessage({
      updateId: 2,
      text: [
        'Weekend reading bundle',
        'https://x.com/systemsdev/status/1234567890?s=20',
        'https://youtu.be/dQw4w9WgXcQ?si=track',
        'https://medium.com/@author/paywalled-post?sk=friend',
        'https://www.instagram.com/reel/Cxyz123/?igsh=abc',
      ].join('\n'),
    });
    telegram.enqueueMessage({
      updateId: 3,
      text: 'Router DNS page http://192.168.1.1/admin',
    });

    await shell.pollOnce();
    expect(shell.telegramPoller.getLastUpdateId()).toBe(3);

    // 4 multi-URL queued receipts + 1 SSRF queued receipt; zero replies to stranger
    expect(telegram.sentMessages.filter((m) => m.chat_id === 999_999)).toHaveLength(0);
    expect(telegram.sentMessages.some((m) => m.text.includes('1/4 · x.com'))).toBe(true);
    expect(telegram.sentMessages.some((m) => m.text.includes('4/4 · instagram.com'))).toBe(true);

    await drainCaptures();

    // Verify SSRF URL never triggered an outbound HTTP fetch
    expect(httpRequestedUrls.some((u) => u.includes('192.168.1.1'))).toBe(false);

    // Verify active Tag reuse was injected into later LLM prompts
    expect(seenPromptExistingTags.some((tagsText) => tagsText.includes('sqlite') || tagsText.includes('systems'))).toBe(true);

    // Check persisted Bookmarks via authenticated GET /api/bookmarks
    const listAfterBurstRes = await shell.app.request('/api/bookmarks', {
      headers: TAILSCALE_AUTH_HEADERS,
    });
    expect(listAfterBurstRes.status).toBe(200);
    const listAfterBurst = (await listAfterBurstRes.json()) as {
      items: Array<{
        id: number;
        canonicalUrl: string;
        platform: string;
        completeness: string;
        completenessReason: string | null;
        userNote: string | null;
        tags: Array<{ id: number; name: string }>;
      }>;
      completenessCounts: { all: number; full: number; partial: number; metadata_only: number };
    };

    expect(listAfterBurst.completenessCounts).toEqual({
      all: 5,
      full: 2,
      partial: 1,
      metadata_only: 2,
    });

    const xBookmark = listAfterBurst.items.find((b) => b.platform === 'x')!;
    const ytBookmark = listAfterBurst.items.find((b) => b.platform === 'youtube')!;
    const mediumBookmark = listAfterBurst.items.find((b) => b.platform === 'medium')!;
    const igBookmark = listAfterBurst.items.find((b) => b.platform === 'instagram')!;
    const ssrfBookmark = listAfterBurst.items.find((b) => b.canonicalUrl === 'http://192.168.1.1/admin')!;

    expect(xBookmark.completeness).toBe('full');
    expect(xBookmark.tags.map((t) => t.name)).not.toContain('article'); // stop-tag dropped
    expect(ytBookmark.completeness).toBe('full');
    expect(mediumBookmark).toMatchObject({ completeness: 'partial', completenessReason: 'paywalled' });
    expect(igBookmark).toMatchObject({ completeness: 'metadata_only', completenessReason: 'login_wall' });
    expect(ssrfBookmark).toMatchObject({
      completeness: 'metadata_only',
      completenessReason: 'ssrf_blocked',
      userNote: 'Router DNS page',
    });

    // =========================================================================
    // STEP C: Pre-LLM checkpoint -> terminal Failed Capture -> zero-rescrape Retry LLM
    // =========================================================================
    telegram.enqueueMessage({
      updateId: 4,
      text: 'https://retry-me.example.com/checkpoint',
    });
    await shell.pollOnce();
    await drainCaptures();

    expect(retryArticleHttpFetches).toBe(1);
    const failedListRes = await shell.app.request('/api/bookmarks/captures/failed', {
      headers: TAILSCALE_AUTH_HEADERS,
    });
    const failedListBody = (await failedListRes.json()) as { captures: Array<{ id: number; errorCode: string }> };
    expect(failedListBody.captures).toHaveLength(1);
    const failedCaptureId = failedListBody.captures[0]!.id;
    expect(failedListBody.captures[0]!.errorCode).toBe('llm_unavailable');

    // Checkpoint is persisted in SQLite on the failed Capture
    const failedRow = testDb.db.select().from(captures).all().find((c) => c.id === failedCaptureId)!;
    expect(failedRow.extractedPayloadJson).toBeTruthy();

    // Retry LLM via Telegram callback button bm:rt:<captureId>
    failRetryArticleLlm = false;
    telegram.enqueueUpdate({
      update_id: 5,
      callback_query: {
        id: 'cb-retry-1',
        from: { id: allowedUserId, first_name: 'Owner' },
        data: `bm:rt:${failedCaptureId}`,
        message: {
          message_id: failedRow.telegramStatusMessageId ?? 105,
          chat: { id: allowedUserId, type: 'private' },
        },
      },
    });
    await shell.pollOnce();
    await drainCaptures();

    expect(telegram.answeredCallbacks.some((c) => c.callback_query_id === 'cb-retry-1')).toBe(true);
    // ZERO re-scrape! HTTP fetch count stayed 1!
    expect(retryArticleHttpFetches).toBe(1);
    const recoveredRow = testDb.db.select().from(captures).all().find((c) => c.id === failedCaptureId)!;
    expect(recoveredRow.status).toBe('completed');
    expect(recoveredRow.extractedPayloadJson).toBeNull();

    // =========================================================================
    // STEP D: Duplicate URL forward -> immediate recall + distinct userNote append
    // =========================================================================
    const sentBeforeDup = telegram.sentMessages.length;
    telegram.enqueueMessage({
      updateId: 6,
      text: 'Revisit WAL tuning later https://twitter.com/SystemsDev/status/1234567890?t=99',
    });
    await shell.pollOnce();

    const dupMsg = telegram.sentMessages[sentBeforeDup]!;
    expect(dupMsg.text).toContain('Already saved · added your note');
    const updatedXRes = await shell.app.request(`/api/bookmarks/${xBookmark.id}`, {
      headers: TAILSCALE_AUTH_HEADERS,
    });
    const updatedX = ((await updatedXRes.json()) as { bookmark: { userNote: string } }).bookmark;
    expect(updatedX.userNote).toContain('Weekend reading bundle');
    expect(updatedX.userNote).toContain('Revisit WAL tuning later');

    // =========================================================================
    // STEP E: Non-downgrading Re-extract (no downgrade -> skip LLM -> upgrade -> preserve userNote & Tags)
    // =========================================================================
    mediumFetchMode = 'bot_blocked';
    const llmCallsBeforeNoopReextract = llm.calls.length;
    const reextract1Res = await shell.app.request(`/api/bookmarks/${mediumBookmark.id}/reextract`, {
      method: 'POST',
      headers: MUTATING_JSON_HEADERS,
      body: '{}',
    });
    expect(reextract1Res.status).toBe(202);
    await drainCaptures();

    // Must NOT downgrade Partial -> Metadata-Only and must skip LLM
    expect(llm.calls.length).toBe(llmCallsBeforeNoopReextract);
    const mediumStillPartial = (
      (await (await shell.app.request(`/api/bookmarks/${mediumBookmark.id}`, { headers: TAILSCALE_AUTH_HEADERS })).json()) as {
        bookmark: { completeness: string };
      }
    ).bookmark;
    expect(mediumStillPartial.completeness).toBe('partial');

    // Now Medium unlocks -> upgrades Partial -> Full, preserves userNote, retains existing Tags first up to 5
    mediumFetchMode = 'full';
    const reextract2Res = await shell.app.request(`/api/bookmarks/${mediumBookmark.id}/reextract`, {
      method: 'POST',
      headers: MUTATING_JSON_HEADERS,
      body: '{}',
    });
    expect(reextract2Res.status).toBe(202);
    await drainCaptures();

    const mediumUpgraded = (
      (await (await shell.app.request(`/api/bookmarks/${mediumBookmark.id}`, { headers: TAILSCALE_AUTH_HEADERS })).json()) as {
        bookmark: { completeness: string; userNote: string | null; tags: Array<{ name: string }> };
      }
    ).bookmark;
    expect(mediumUpgraded.completeness).toBe('full');
    expect(mediumUpgraded.userNote).toBe('Weekend reading bundle');
    expect(mediumUpgraded.tags.length).toBeLessThanOrEqual(5);
    expect(mediumUpgraded.tags.map((t) => t.name)).toEqual(
      expect.arrayContaining(['tailscale', 'security']),
    );

    // =========================================================================
    // STEP F: Telegram recall (/tags, /find, #tag) + 64-byte callback verification
    // =========================================================================
    const sentBeforeRecall = telegram.sentMessages.length;
    telegram.enqueueMessage({ updateId: 7, text: '/tags' });
    telegram.enqueueMessage({ updateId: 8, text: '/find WAL tuning' });
    telegram.enqueueMessage({ updateId: 9, text: '#sqlite' });
    await shell.pollOnce();

    const recallMsgs = telegram.sentMessages.slice(sentBeforeRecall);
    expect(recallMsgs).toHaveLength(3);
    expect(recallMsgs[0]!.text).toContain('sqlite');
    expect(recallMsgs[1]!.text).toContain('SystemsDev on SQLite WAL Concurrency');
    expect(recallMsgs[2]!.text).toContain('sqlite');

    for (const msg of recallMsgs) {
      for (const btn of msg.reply_markup?.inline_keyboard?.flat() ?? []) {
        if (btn.callback_data) {
          expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
        }
      }
    }

    // =========================================================================
    // STEP G: Tag Dashboard API Filtering (AND/OR, FTS5) & Curation (+Tag, Rename/Merge, Delete + orphan prune)
    // =========================================================================
    const andFilterRes = await shell.app.request('/api/bookmarks?tags=sqlite,systems&mode=and', {
      headers: TAILSCALE_AUTH_HEADERS,
    });
    const andBody = (await andFilterRes.json()) as { items: Array<{ id: number }> };
    expect(andBody.items.map((b) => b.id)).toEqual([xBookmark.id]);

    const orFilterRes = await shell.app.request('/api/bookmarks?tags=sqlite,css&mode=or', {
      headers: TAILSCALE_AUTH_HEADERS,
    });
    const orBody = (await orFilterRes.json()) as { items: Array<{ id: number }> };
    expect(orBody.items.length).toBeGreaterThanOrEqual(3);

    // Add tag + delete SSRF bookmark -> verify orphan tag #homelab is pruned immediately
    const addTagRes = await shell.app.request(`/api/bookmarks/${ssrfBookmark.id}/tags`, {
      method: 'POST',
      headers: MUTATING_JSON_HEADERS,
      body: JSON.stringify({ name: 'Home_Lab_Only' }),
    });
    expect(addTagRes.status).toBe(200);

    const deleteRes = await shell.app.request(`/api/bookmarks/${ssrfBookmark.id}`, {
      method: 'DELETE',
      headers: MUTATING_JSON_HEADERS,
    });
    expect(deleteRes.status).toBe(200);

    const tagsAfterDelete = (
      (await (await shell.app.request('/api/bookmarks/tags', { headers: TAILSCALE_AUTH_HEADERS })).json()) as {
        tags: Array<{ name: string }>;
      }
    ).tags;
    expect(tagsAfterDelete.some((t) => t.name === 'homelab')).toBe(false);
    expect(tagsAfterDelete.some((t) => t.name === 'home-lab-only')).toBe(false);

    // =========================================================================
    // STEP H: Online Backup + Restore + /api/status + Telegram /status + Ops Alerts + Healthcheck Ping
    // =========================================================================
    const backupResult = await runOnlineBackup({
      dbPath: testDb.dbPath,
      backupDir,
      now: () => new Date(clock.now()),
    });
    expect(backupResult.status).toBe('ok');
    expect(backupResult.archivePath).toBeTruthy();

    // Authenticated GET /api/status shows fresh backup + healthy Bookmark summary
    const statusRes = await shell.app.request('/api/status', { headers: TAILSCALE_AUTH_HEADERS });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      ok: boolean;
      backup: { status: string; stale: boolean };
      warnings: unknown[];
      capabilities: { bookmarks: { metrics: { totalBookmarks: number } } };
    };
    expect(statusBody.ok).toBe(true);
    expect(statusBody.backup.status).toBe('ok');
    expect(statusBody.warnings).toEqual([]);
    expect(statusBody.capabilities.bookmarks.metrics.totalBookmarks).toBe(5);

    // Telegram /status renders HTML digest
    const sentBeforeStatus = telegram.sentMessages.length;
    telegram.enqueueMessage({ updateId: 10, text: '/status' });
    await shell.pollOnce();
    expect(telegram.sentMessages[sentBeforeStatus]!.parse_mode).toBe('HTML');
    expect(telegram.sentMessages[sentBeforeStatus]!.text).toContain('Nia Status · ✅ OK');

    // Healthcheck ping fires cleanly
    expect(await shell.opsMonitor.pingHealthcheckNow()).toBe(true);
    expect(pingedUrls).toEqual(['https://hc-ping.example.com/nia-v1']);

    // Advance 40 hours -> stale backup ops alert fires once and suppresses repeat within 12h
    clock.advance(40 * ONE_HOUR_MS);
    const sentBeforeAlert = telegram.sentMessages.length;
    await shell.opsMonitor.checkNow();
    await shell.opsMonitor.checkNow();
    const opsAlertMsgs = telegram.sentMessages.slice(sentBeforeAlert);
    expect(opsAlertMsgs).toHaveLength(1);
    expect(opsAlertMsgs[0]!.text).toContain('Backup stale');

    // Verify scripted restore from the real backup archive into a separate DB file
    const restoredDbPath = path.join(restoreDir, 'restored-nia.db');
    const restoreResult = await restoreDatabaseFromSnapshot({
      snapshotPath: backupResult.archivePath!,
      targetDbPath: restoredDbPath,
      now: () => new Date(clock.now()),
      afterRestore: verifyAndRebuildBookmarksAfterRestore,
    });
    expect(restoreResult.integrityOk).toBe(true);
    expect(restoreResult.postRestore.bookmarkCount).toBe(5);
    const verifyRestored = new Database(restoredDbPath, { readonly: true });
    try {
      const countRow = verifyRestored.prepare('SELECT COUNT(*) as c FROM bookmarks').get() as { c: number };
      expect(countRow.c).toBe(5);
    } finally {
      verifyRestored.close();
    }

    // =========================================================================
    // STEP I: Verify SSE events received & Graceful Shutdown
    // =========================================================================
    const shutdownReport = await shell.stop('SIGTERM');
    await sseLoop;
    sseController.abort();

    const combinedSse = sseChunks.join('');
    expect(combinedSse).toContain('event: bookmark:capture_updated');
    expect(combinedSse).toContain('event: bookmark:created');
    expect(combinedSse).toContain('event: bookmark:updated');
    expect(combinedSse).toContain('event: bookmark:deleted');

    expect(browserClosed).toBe(true);
    expect(shutdownReport.walCheckpointRan).toBe(true);
    expect(shutdownReport.sqliteClosed).toBe(true);
    expect(shutdownReport.drainTimedOut).toBe(false);
    expect(shutdownReport.errors).toEqual([]);
  });
});
