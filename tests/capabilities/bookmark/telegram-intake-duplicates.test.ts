import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { captures } from '../../../src/db/schema.js';
import {
  createShellTestHarness,
  type ShellTestHarness,
} from '../../helpers/shell-harness.js';

describe('Telegram multi-URL intake, forward_origin, crash-replay dedup, and duplicate URL handling', () => {
  const harnesses: ShellTestHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
  });

  function createHarness(
    options: Parameters<typeof createShellTestHarness>[0] = {},
  ): ShellTestHarness {
    const h = createShellTestHarness(options);
    harnesses.push(h);
    return h;
  }

  it('caps at 10 unique URLs per message, sends a skip notice, labels bubbles (i/10 · host), and persists forward_origin_json', async () => {
    const harness = createHarness();
    const urls = Array.from({ length: 12 }, (_, i) => `https://news.example.com/story-${i + 1}`);
    const forwardOrigin = {
      type: 'channel',
      chat: { id: -100123456, title: 'Tech Digest' },
      message_id: 999,
      date: 1_700_000_000,
    };

    harness.telegram.enqueueUpdate({
      update_id: 1,
      message: {
        message_id: 50,
        chat: { id: harness.allowedUserId, type: 'private' },
        from: { id: harness.allowedUserId, first_name: 'Owner' },
        date: 1_700_000_000,
        text: `Weekend digest\n${urls.join('\n')}`,
        forward_origin: forwardOrigin,
      },
    });

    await harness.pollOnce();

    const rows = harness.db.select().from(captures).all();
    expect(rows).toHaveLength(10);
    expect(rows[0]!.forwardOriginJson).toBe(JSON.stringify(forwardOrigin));
    expect(rows[0]!.userNote).toBe('Weekend digest');

    // 10 Queued bubbles + 1 skip notice
    expect(harness.telegram.sentMessages).toHaveLength(11);
    expect(harness.telegram.sentMessages[0]!.text).toBe('Queued (1/10 · news.example.com)');
    expect(harness.telegram.sentMessages[9]!.text).toBe('Queued (10/10 · news.example.com)');
    expect(harness.telegram.sentMessages[10]!.text).toMatch(/2.*skip|skip.*2/i);
    expect(harness.telegram.sentMessages[10]!.reply_parameters).toEqual({
      message_id: 50,
      allow_sending_without_reply: true,
    });
  });

  it('deduplicates crash replays by (telegram_chat_id, telegram_message_id, canonical_url)', async () => {
    const harness = createHarness();

    // First delivery of message_id=77
    harness.telegram.enqueueMessage({
      updateId: 10,
      messageId: 77,
      text: 'https://example.com/replay-safe',
    });
    await harness.pollOnce();
    expect(harness.db.select().from(captures).all()).toHaveLength(1);
    expect(harness.telegram.sentMessages).toHaveLength(1);

    // Simulate replay of the exact same message (e.g., before offset acked)
    harness.telegram.enqueueMessage({
      updateId: 11,
      messageId: 77,
      text: 'https://example.com/replay-safe?utm_source=replay',
    });
    await harness.pollOnce();

    // Still only 1 capture and NO extra reply sent
    expect(harness.db.select().from(captures).all()).toHaveLength(1);
    expect(harness.telegram.sentMessages).toHaveLength(1);
  });

  it('handles all 3 duplicate states cleanly (Already saved + note append, Already queued + note merge, failed re-queue + note merge) including mixed multi-URL messages', async () => {
    let failUrl = 'https://example.com/will-fail';
    let allowFailUrlToSucceed = false;

    const harness = createHarness({
      initialTimeMs: Date.UTC(2026, 2, 15, 10, 0, 0),
      httpFetch: async (url) => {
        if (url.includes('paywalled-saved')) {
          throw new Error('ENOTFOUND'); // forces Metadata-Only so Re-extract button appears
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<!doctype html><html><head><title>Article</title></head><body><article><p>${'Enough content for full extraction of this page. '.repeat(10)}</p></article></body></html>`,
        };
      },
      llmHandler: (req) => {
        if (!allowFailUrlToSucceed && req.userPrompt.includes(failUrl)) {
          throw new Error('Temporary 503');
        }
        return {
          title: req.userPrompt.includes('paywalled-saved') ? 'Saved Partial Link' : 'Fresh Link',
          summary: 'Concise summary.',
          tags: ['testing'],
        };
      },
    });

    // 1. Seed 1 saved Bookmark (Metadata-Only), 1 failed Capture, and 1 active in-flight Capture
    harness.telegram.enqueueMessage({
      updateId: 100,
      messageId: 1,
      text: 'Initial saved note https://example.com/paywalled-saved',
    });
    harness.telegram.enqueueMessage({
      updateId: 101,
      messageId: 2,
      text: `Initial fail note ${failUrl}`,
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const failedBefore = harness.shell.bookmarkCapability.repository!.findFailedCaptureByCanonicalUrl(
      failUrl,
    )!;
    expect(failedBefore.status).toBe('failed');
    expect(failedBefore.extractedPayloadJson).toBeTruthy();

    // Enqueue an active in-flight URL without draining it
    harness.telegram.enqueueMessage({
      updateId: 102,
      messageId: 3,
      text: 'https://example.com/in-flight',
    });
    await harness.pollOnce();

    const sentBeforeMixed = harness.telegram.sentMessages.length;

    // 2. Submit a mixed multi-URL message hitting ALL 4 cases at once with a new userNote!
    harness.telegram.enqueueMessage({
      updateId: 103,
      messageId: 4,
      text: [
        'Fresh follow-up note',
        'https://example.com/paywalled-saved', // already saved (Metadata-Only)
        'https://example.com/in-flight', // already queued
        failUrl, // already failed -> reset to queued
        'https://example.com/brand-new', // brand new
      ].join('\n'),
    });
    await harness.pollOnce();

    const newReplies = harness.telegram.sentMessages.slice(sentBeforeMixed);
    expect(newReplies).toHaveLength(4);

    // Reply 1: Already saved · added your note + Re-extract button (non-Full) + FTS5 synced
    expect(newReplies[0]!.parse_mode).toBe('HTML');
    expect(newReplies[0]!.text).toContain('Already saved · added your note');
    expect(newReplies[0]!.text).toContain('Initial saved note');
    expect(newReplies[0]!.text).toContain('Fresh follow-up note');
    expect(newReplies[0]!.reply_markup?.inline_keyboard?.flat()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: 'Re-extract',
          callback_data: expect.stringMatching(/^bm:re:\d+$/),
        }),
      ]),
    );
    const ftsHits = harness.db.all<{ rowid: number }>(
      sql`SELECT rowid FROM bookmarks_fts WHERE bookmarks_fts MATCH '"follow"*'`,
    );
    expect(ftsHits).toHaveLength(1);

    // Reply 2: Already queued + userNote merged onto active capture
    expect(newReplies[1]!.text).toContain('Already queued');
    const inFlightCapture = harness.shell.bookmarkCapability.repository!.findActiveCaptureByCanonicalUrl(
      'https://example.com/in-flight',
    )!;
    expect(inFlightCapture.userNote).toBe('Fresh follow-up note');

    // Reply 3: Previously failed row was RESET to queued (same capture ID!) with merged note and preserved checkpoint
    expect(newReplies[2]!.text).toBe('Queued (3/4 · example.com)');
    const requeued = harness.shell.bookmarkCapability.repository!.getCaptureById(failedBefore.id)!;
    expect(requeued.status).toBe('queued');
    expect(requeued.userNote).toBe('Initial fail note\n\nFresh follow-up note');
    expect(requeued.extractedPayloadJson).toBeTruthy();

    // Reply 4: Brand new capture queued
    expect(newReplies[3]!.text).toBe('Queued (4/4 · example.com)');

    // 3. Re-forwarding already-saved URL without a new note shows 'Already saved · Mar 15, 2026'
    const sentBeforeNoNote = harness.telegram.sentMessages.length;
    harness.telegram.enqueueMessage({
      updateId: 104,
      messageId: 5,
      text: 'https://example.com/paywalled-saved',
    });
    await harness.pollOnce();

    const recallReply = harness.telegram.sentMessages[sentBeforeNoNote]!;
    expect(recallReply.text).toContain('Already saved · Mar 15, 2026');

    // 4. Drain remaining captures -> requeued failed capture succeeds cleanly
    allowFailUrlToSucceed = true;
    await harness.drainCaptures();
    expect(harness.shell.bookmarkCapability.repository!.findBookmarkByCanonicalUrl(failUrl)).not.toBeNull();
  });
});
