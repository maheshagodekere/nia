import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { captures, shellState } from '../../src/db/schema.js';
import {
  createShellTestHarness,
  type ShellTestHarness,
} from '../helpers/shell-harness.js';

const ARTICLE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <title>Designing Durable SQLite Queues — Systems Notes</title>
    <meta property="og:title" content="Designing Durable SQLite Queues" />
    <meta name="author" content="Grace Hopper" />
  </head>
  <body>
    <article>
      <h1>Designing Durable SQLite Queues</h1>
      <p>Single-process services can build crash-resilient job queues directly on SQLite using BEGIN IMMEDIATE transactions and explicit worker leases.</p>
      <p>Writing incoming work and transport offsets inside one atomic transaction eliminates lost messages even when power fails mid-request.</p>
      <p>Checkpointing intermediate extraction state before calling external APIs allows safe retries without repeating slow network fetches.</p>
    </article>
  </body>
</html>`;

describe('End-to-end Tracer Bullet (Assistant Shell Composition-Root Harness)', () => {
  const harnesses: ShellTestHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
  });

  function createHarness(
    options: Parameters<typeof createShellTestHarness>[0] = {},
  ): ShellTestHarness {
    const harness = createShellTestHarness(options);
    harnesses.push(harness);
    return harness;
  }

  it('commits captures and shell_state[telegram.last_update_id] atomically in one BEGIN IMMEDIATE transaction before advancing offset', async () => {
    const harness = createHarness();

    // Verify commit-before-ack and atomic persistence before worker runs
    const updateId = 1001;
    harness.telegram.enqueueMessage({
      updateId,
      text: 'Check this out https://systems.example.com/sqlite-queues?utm_source=tg',
    });

    await harness.pollOnce();

    // 1. Offset persisted in shell_state and Capture persisted as queued in SQLite
    const stateRow = harness.db
      .select()
      .from(shellState)
      .all()
      .find((row) => row.key === 'telegram.last_update_id');
    expect(stateRow?.value).toBe(String(updateId));

    const captureRows = harness.db.select().from(captures).all();
    expect(captureRows).toHaveLength(1);
    expect(captureRows[0]).toMatchObject({
      status: 'queued',
      rawUrl: 'https://systems.example.com/sqlite-queues?utm_source=tg',
      canonicalUrl: 'https://systems.example.com/sqlite-queues',
      userNote: 'Check this out',
      telegramChatId: harness.allowedUserId,
    });

    // 2. Next getUpdates call advances offset to updateId + 1
    await harness.pollOnce();
    expect(harness.telegram.getUpdatesCalls.at(-1)?.offset).toBe(updateId + 1);

    // 3. Anchored initial Queued reply was sent
    expect(harness.telegram.sentMessages).toHaveLength(1);
    expect(harness.telegram.sentMessages[0]!.text).toContain('Queued');
    expect(harness.telegram.sentMessages[0]!.reply_parameters).toMatchObject({
      allow_sending_without_reply: true,
    });
  });

  it('rolls back both captures and telegram.last_update_id when intake transaction fails and does not advance offset', async () => {
    const harness = createHarness();

    // Install a temporary SQLite trigger that aborts INSERT into captures
    harness.sqlite.exec(`
      CREATE TRIGGER fail_capture_insert BEFORE INSERT ON captures
      BEGIN
        SELECT RAISE(ABORT, 'simulated disk error');
      END;
    `);

    harness.telegram.enqueueMessage({
      updateId: 2001,
      text: 'https://systems.example.com/will-fail',
    });

    await expect(harness.pollOnce()).rejects.toThrow(/simulated disk error/);

    // Neither captures nor shell_state[telegram.last_update_id] was committed
    expect(harness.db.select().from(captures).all()).toHaveLength(0);
    expect(harness.db.select().from(shellState).all()).toHaveLength(0);

    // Drop failing trigger and verify next poll replays from same offset (not skipped)
    harness.sqlite.exec('DROP TRIGGER fail_capture_insert;');
    await harness.pollOnce();
    expect(harness.telegram.getUpdatesCalls.at(-1)?.offset).toBeUndefined();
  });

  it('processes a URL Capture end-to-end: worker stages, 120s lease, FTS5 sync, Telegram HTML card, GET /api/bookmarks, and /api/events SSE', async () => {
    const observedStatuses: string[] = [];
    let observedLeaseMs: number | null = null;

    const harness = createHarness({
      dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      httpFetch: async (url) => {
        // While extracting, inspect live SQLite Capture status & 120s lease
        const row = harness.db.select().from(captures).all()[0];
        if (row) {
          observedStatuses.push(row.status);
          observedLeaseMs = row.leaseExpiresAt !== null ? row.leaseExpiresAt - harness.clock.now() : null;
        }
        expect(url).toBe('https://systems.example.com/sqlite-queues?utm_source=tg');
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: ARTICLE_HTML,
        };
      },
      llmHandler: () => {
        const row = harness.db.select().from(captures).all()[0];
        if (row) {
          observedStatuses.push(row.status);
          expect(row.extractedPayloadJson).toBeTruthy();
        }
        return {
          title: 'Designing Durable SQLite Queues',
          summary:
            'Single-process SQLite queues achieve crash resilience with BEGIN IMMEDIATE and leases.\n- Atomic offset + queue commits prevent lost messages\n- Pre-LLM checkpoints enable zero-rescrape retries',
          tags: ['SQLite', 'article', 'local_first', 'queues'],
        };
      },
    });

    // Subscribe to /api/events SSE stream before processing
    const sseController = new AbortController();
    const sseRes = await harness.request('/api/events', { signal: sseController.signal });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const sseChunks: string[] = [];
    const readSseLoop = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value));
        }
      } catch {
        // Stream aborted during test cleanup
      }
    })();

    // Step 1: Submit URL + userNote via Telegram
    harness.telegram.enqueueMessage({
      updateId: 3001,
      text: 'Must read for Nia architecture https://systems.example.com/sqlite-queues?utm_source=tg',
    });
    await harness.pollOnce();

    // Step 2: Drain durable Capture worker
    await harness.drainCaptures();

    // Verify Capture lifecycle transitions, 120s lease, and extracted_payload_json cleared
    expect(observedStatuses).toEqual(['extracting', 'summarizing']);
    expect(observedLeaseMs).toBe(120_000);

    const finalCapture = harness.db.select().from(captures).all()[0]!;
    expect(finalCapture.status).toBe('completed');
    expect(finalCapture.extractedPayloadJson).toBeNull();
    expect(finalCapture.targetBookmarkId).toBeGreaterThan(0);
    expect(finalCapture.completedAt).toBeGreaterThan(0);

    // Verify anchored Telegram status reply edited in place through stages to valid HTML Bookmark card
    expect(harness.telegram.sentMessages).toHaveLength(1);
    const anchorMsgId = harness.telegram.sentMessages[0]!.message_id;
    const edits = harness.telegram.editedMessages.filter((e) => e.message_id === anchorMsgId);
    expect(edits.map((e) => e.text)).toEqual([
      expect.stringContaining('Extracting'),
      expect.stringContaining('Summarizing & tagging'),
      expect.stringContaining('Designing Durable SQLite Queues'),
    ]);

    const finalCard = edits.at(-1)!;
    expect(finalCard.parse_mode).toBe('HTML');
    expect(finalCard.link_preview_options).toEqual({ is_disabled: true });
    expect(finalCard.text).toContain('<b><a href="https://systems.example.com/sqlite-queues">Designing Durable SQLite Queues</a></b>');
    expect(finalCard.text).toContain('<blockquote>📝 Must read for Nia architecture</blockquote>');
    expect(finalCard.text).toContain('#sqlite');
    expect(finalCard.text).toContain('#local-first');
    expect(finalCard.text).toContain('#queues');
    expect(finalCard.text).not.toContain('#article'); // stop-tag filtered
    expect(finalCard.reply_markup?.inline_keyboard?.flat()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: 'Open in Dashboard',
          url: `https://nia.tailnet.ts.net/bookmarks/${finalCapture.targetBookmarkId}`,
        }),
      ]),
    );

    // Verify bookmarks_fts is atomically synced (searchable by summary, userNote, and normalized Tag)
    const ftsHits = harness.db.all<{ rowid: number }>(
      sql`SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH '"local"* AND "architecture"*'`,
    );
    expect(ftsHits.map((r) => r.rowid)).toEqual([finalCapture.targetBookmarkId]);

    // Verify GET /api/bookmarks returns the persisted Bookmark with Tags, summary, userNote, completeness
    const apiRes = await harness.request('/api/bookmarks');
    expect(apiRes.status).toBe(200);
    const apiBody = (await apiRes.json()) as {
      items: Array<{
        id: number;
        title: string;
        summary: string;
        userNote: string | null;
        completeness: string;
        tags: Array<{ id: number; name: string }>;
      }>;
    };
    expect(apiBody.items).toHaveLength(1);
    expect(apiBody.items[0]).toMatchObject({
      id: finalCapture.targetBookmarkId,
      title: 'Designing Durable SQLite Queues',
      userNote: 'Must read for Nia architecture',
      completeness: 'full',
    });
    expect(apiBody.items[0]!.tags.map((t) => t.name).sort()).toEqual([
      'local-first',
      'queues',
      'sqlite',
    ]);

    // Verify /api/events streamed bookmark:created
    sseController.abort();
    await readSseLoop;
    const combinedSse = sseChunks.join('');
    expect(combinedSse).toContain('event: bookmark:created');
    expect(combinedSse).toContain('Designing Durable SQLite Queues');
  });

  it('persists SSRF-blocked and unreachable URLs end-to-end as Metadata-Only with verbatim userNote (zero URLs dropped)', async () => {
    const harness = createHarness({
      httpFetch: async () => {
        throw new Error('ENOTFOUND');
      },
      llmHandler: (req) => {
        if (req.userPrompt.includes('192.168.1.1')) {
          return {
            title: 'Home Router Settings',
            summary: 'Private router page saved with user note about DNS.',
            tags: ['homelab', 'networking'],
          };
        }
        return {
          title: 'Offline Blog Post',
          summary: 'Unreachable blog link saved with user note for later reading.',
          tags: ['reading'],
        };
      },
    });

    harness.telegram.enqueueMessage({
      updateId: 4001,
      text: 'DNS settings http://192.168.1.1/dns',
    });
    harness.telegram.enqueueMessage({
      updateId: 4002,
      text: 'Check when site is back https://offline.example.org/post',
    });

    await harness.pollOnce();
    await harness.drainCaptures();

    const apiRes = await harness.request('/api/bookmarks');
    const apiBody = (await apiRes.json()) as {
      items: Array<{
        canonicalUrl: string;
        userNote: string | null;
        completeness: string;
        completenessReason: string | null;
      }>;
      completenessCounts: { all: number; full: number; partial: number; metadata_only: number };
    };

    expect(apiBody.completenessCounts).toEqual({
      all: 2,
      full: 0,
      partial: 0,
      metadata_only: 2,
    });

    const ssrfBookmark = apiBody.items.find((b) => b.canonicalUrl === 'http://192.168.1.1/dns');
    expect(ssrfBookmark).toMatchObject({
      completeness: 'metadata_only',
      completenessReason: 'ssrf_blocked',
      userNote: 'DNS settings',
    });

    const offlineBookmark = apiBody.items.find(
      (b) => b.canonicalUrl === 'https://offline.example.org/post',
    );
    expect(offlineBookmark).toMatchObject({
      completeness: 'metadata_only',
      completenessReason: 'unreachable',
      userNote: 'Check when site is back',
    });

    // Non-Full Telegram card includes completeness badge, reason, and Re-extract button
    const finalEdits = harness.telegram.editedMessages.filter((e) => e.parse_mode === 'HTML');
    expect(finalEdits.length).toBeGreaterThanOrEqual(2);
    expect(finalEdits.some((e) => e.text.includes('Metadata-Only'))).toBe(true);
    expect(
      finalEdits.some((e) =>
        e.reply_markup?.inline_keyboard?.flat().some((btn) => btn.callback_data?.startsWith('bm:re:')),
      ),
    ).toBe(true);
  });

  it('silently ignores messages from unauthorized users or non-private chats', async () => {
    const harness = createHarness();

    harness.telegram.enqueueUpdate({
      update_id: 5001,
      message: {
        message_id: 1,
        chat: { id: 999_999, type: 'private' },
        from: { id: 999_999, is_bot: false, first_name: 'Stranger' },
        date: 1_700_000_000,
        text: 'https://example.com/should-ignore',
      },
    });
    harness.telegram.enqueueUpdate({
      update_id: 5002,
      message: {
        message_id: 2,
        chat: { id: -100_555, type: 'supergroup' },
        from: { id: harness.allowedUserId, is_bot: false, first_name: 'Owner' },
        date: 1_700_000_001,
        text: 'https://example.com/group-ignore',
      },
    });

    await harness.pollOnce();

    expect(harness.db.select().from(captures).all()).toHaveLength(0);
    expect(harness.telegram.sentMessages).toHaveLength(0);
  });
});
