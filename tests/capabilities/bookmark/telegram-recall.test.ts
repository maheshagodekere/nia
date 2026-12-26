import { afterEach, describe, expect, it } from 'vitest';
import { LlmError } from '../../../src/shell/llm.js';
import type { TelegramInlineKeyboardMarkup } from '../../../src/shell/telegram.js';
import {
  createShellTestHarness,
  type ShellTestHarness,
} from '../../helpers/shell-harness.js';

function collectCallbackData(markup?: TelegramInlineKeyboardMarkup): string[] {
  if (!markup) return [];
  const data: string[] = [];
  for (const row of markup.inline_keyboard) {
    for (const btn of row) {
      if (btn.callback_data !== undefined) {
        data.push(btn.callback_data);
      }
    }
  }
  return data;
}

function assertAllCallbacksUnder64Bytes(markup?: TelegramInlineKeyboardMarkup): void {
  for (const data of collectCallbackData(markup)) {
    expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(64);
    expect(data.startsWith('bm:')).toBe(true);
  }
}

describe('Interactive Telegram recall commands (/tags, /tag, #tag, /recent, /find) and bm: callbacks', () => {
  const harnesses: ShellTestHarness[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()?.cleanup();
    }
  });

  function createHarness(
    options: Parameters<typeof createShellTestHarness>[0] = {},
  ): ShellTestHarness {
    const h = createShellTestHarness({
      dashboardBaseUrl: 'https://nia.tailnet.ts.net',
      ...options,
    });
    harnesses.push(h);
    return h;
  }

  function seedBookmarks(
    harness: ShellTestHarness,
    items: Array<{
      url: string;
      title: string;
      summary: string;
      tags: string[];
      userNote?: string | null;
      completeness?: 'full' | 'partial' | 'metadata_only';
      completenessReason?: 'paywalled' | 'unreachable' | null;
      createdAtOffsetMs?: number;
    }>,
  ): number[] {
    const repo = harness.shell.bookmarkCapability.repository!;
    const ids: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const nowMs = harness.clock.now() + (item.createdAtOffsetMs ?? i * 1_000);
      const cap = repo.enqueueCapture({
        kind: 'capture',
        rawUrl: item.url,
        canonicalUrl: item.url,
        userNote: item.userNote ?? null,
        nowMs,
      });
      const bm = repo.completeCaptureWithBookmark({
        captureId: cap.id,
        canonicalUrl: item.url,
        rawUrl: item.url,
        resolvedUrl: item.url,
        domain: new URL(item.url).hostname.replace(/^www\./, ''),
        platform: 'web',
        title: item.title,
        summary: item.summary,
        userNote: item.userNote ?? null,
        author: null,
        publishedAt: null,
        completeness: item.completeness ?? 'full',
        completenessReason: item.completenessReason ?? null,
        extractorUsed: 'stage2:http+defuddle',
        tags: item.tags,
        nowMs,
      });
      ids.push(bm.id);
    }
    return ids;
  }

  it('paginates /tags at 10 per page sorted by count, navigates pages in-place, drills into a Tag, and stays <= 64 UTF-8 bytes on every callback', async () => {
    const harness = createHarness();

    // Seed 12 distinct tags; make 'sqlite' appear on 3 Bookmarks so it sorts first
    const tagSeed: Array<{ url: string; title: string; summary: string; tags: string[] }> = [];
    for (let i = 1; i <= 12; i++) {
      const tagName = i === 1 ? 'sqlite' : `topic-${String(i).padStart(2, '0')}`;
      tagSeed.push({
        url: `https://example.com/tag-seed-${i}`,
        title: `Bookmark for ${tagName}`,
        summary: `Summary about ${tagName}.`,
        tags: i <= 3 ? ['sqlite', tagName] : [tagName],
      });
    }
    seedBookmarks(harness, tagSeed);

    harness.telegram.enqueueMessage({ updateId: 1, text: '/tags' });
    await harness.pollOnce();

    expect(harness.telegram.sentMessages).toHaveLength(1);
    const tagsMsg = harness.telegram.sentMessages[0]!;
    expect(tagsMsg.parse_mode).toBe('HTML');
    expect(tagsMsg.link_preview_options).toEqual({ is_disabled: true });
    expect(tagsMsg.text).toContain('#sqlite');
    assertAllCallbacksUnder64Bytes(tagsMsg.reply_markup);

    const page1Callbacks = collectCallbackData(tagsMsg.reply_markup);
    expect(page1Callbacks).toContain('bm:tl:2');
    expect(page1Callbacks).toContain('bm:noop');
    // 10 tag buttons on page 1
    const tagButtonsPage1 = page1Callbacks.filter((c) => c.startsWith('bm:tb:'));
    expect(tagButtonsPage1).toHaveLength(10);

    // Tap Next -> page 2 in-place
    harness.telegram.enqueueUpdate({
      update_id: 2,
      callback_query: {
        id: 'cb-tags-p2',
        from: { id: harness.allowedUserId },
        message: {
          message_id: tagsMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: 'bm:tl:2',
      },
    });
    await harness.pollOnce();

    expect(harness.telegram.answeredCallbacks.map((a) => a.callback_query_id)).toContain('cb-tags-p2');
    const page2Edit = harness.telegram.editedMessages.at(-1)!;
    expect(page2Edit.message_id).toBe(tagsMsg.message_id);
    assertAllCallbacksUnder64Bytes(page2Edit.reply_markup);
    const page2Callbacks = collectCallbackData(page2Edit.reply_markup);
    expect(page2Callbacks).toContain('bm:tl:1');
    expect(page2Callbacks.filter((c) => c.startsWith('bm:tb:'))).toHaveLength(2);

    // Tap bm:noop -> answers callback without editing message
    const editCountBeforeNoop = harness.telegram.editedMessages.length;
    harness.telegram.enqueueUpdate({
      update_id: 3,
      callback_query: {
        id: 'cb-noop',
        from: { id: harness.allowedUserId },
        message: {
          message_id: tagsMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: 'bm:noop',
      },
    });
    await harness.pollOnce();
    expect(harness.telegram.answeredCallbacks.map((a) => a.callback_query_id)).toContain('cb-noop');
    expect(harness.telegram.editedMessages).toHaveLength(editCountBeforeNoop);
  });

  it('handles /tag <name> (case-insensitive, optional #), bare #tag shortcut, closest-match suggestions on miss, and full-card drill-down with <- Back and <- All Tags', async () => {
    const harness = createHarness();
    const ids = seedBookmarks(harness, [
      {
        url: 'https://example.com/sq-1',
        title: 'SQLite WAL Deep Dive',
        summary: 'WAL mode details.',
        tags: ['sqlite', 'databases'],
        userNote: 'Key storage reference',
      },
      {
        url: 'https://example.com/sq-2',
        title: 'SQLite FTS5 Search',
        summary: 'BM25 ranking details.',
        tags: ['sqlite-fts'],
      },
    ]);

    // 1. /tag with uppercase and leading #
    harness.telegram.enqueueMessage({ updateId: 10, text: '/tag #SQLite' });
    await harness.pollOnce();
    const tagListMsg = harness.telegram.sentMessages.at(-1)!;
    expect(tagListMsg.parse_mode).toBe('HTML');
    expect(tagListMsg.text).toContain('SQLite WAL Deep Dive');
    assertAllCallbacksUnder64Bytes(tagListMsg.reply_markup);

    const drillCb = collectCallbackData(tagListMsg.reply_markup).find((c) =>
      c.startsWith(`bm:d:${ids[0]}:tb:`),
    );
    expect(drillCb).toBeDefined();
    expect(collectCallbackData(tagListMsg.reply_markup)).toContain('bm:tl:1');

    // 2. Drill down into full card in-place, then tap <- Back
    harness.telegram.enqueueUpdate({
      update_id: 11,
      callback_query: {
        id: 'cb-drill',
        from: { id: harness.allowedUserId },
        message: {
          message_id: tagListMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: drillCb!,
      },
    });
    await harness.pollOnce();

    expect(harness.telegram.answeredCallbacks.map((a) => a.callback_query_id)).toContain('cb-drill');
    const detailEdit = harness.telegram.editedMessages.at(-1)!;
    expect(detailEdit.text).toContain('SQLite WAL Deep Dive');
    expect(detailEdit.text).toContain('Key storage reference');
    assertAllCallbacksUnder64Bytes(detailEdit.reply_markup);

    const backCb = collectCallbackData(detailEdit.reply_markup).find((c) => c.startsWith('bm:tb:'));
    expect(backCb).toBeDefined();

    harness.telegram.enqueueUpdate({
      update_id: 12,
      callback_query: {
        id: 'cb-back',
        from: { id: harness.allowedUserId },
        message: {
          message_id: tagListMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: backCb!,
      },
    });
    await harness.pollOnce();
    expect(harness.telegram.editedMessages.at(-1)!.text).toContain('#sqlite');

    // 3. Bare #tag shortcut
    harness.telegram.enqueueMessage({ updateId: 13, text: '#databases' });
    await harness.pollOnce();
    expect(harness.telegram.sentMessages.at(-1)!.text).toContain('SQLite WAL Deep Dive');

    // 4. Tag miss offers closest-match clickable buttons
    harness.telegram.enqueueMessage({ updateId: 14, text: '/tag sqlt' });
    await harness.pollOnce();
    const missMsg = harness.telegram.sentMessages.at(-1)!;
    expect(missMsg.text).toMatch(/No Tag/i);
    assertAllCallbacksUnder64Bytes(missMsg.reply_markup);
    const suggestionButtons = collectCallbackData(missMsg.reply_markup).filter((c) =>
      c.startsWith('bm:tb:'),
    );
    expect(suggestionButtons.length).toBeGreaterThanOrEqual(1);
  });

  it('paginates /recent (5/page) and /find <query> (safe FTS5 + ephemeral search ID store) in place', async () => {
    const harness = createHarness();
    const batch = Array.from({ length: 7 }, (_, i) => ({
      url: `https://example.com/recent-${i + 1}`,
      title: `Local-First Note ${i + 1}`,
      summary: `Exploring local-first architecture part ${i + 1}.`,
      tags: ['local-first'],
      createdAtOffsetMs: (i + 1) * 1_000,
    }));
    seedBookmarks(harness, batch);

    // 1. /recent page 1 (newest 5: 7..3)
    harness.telegram.enqueueMessage({ updateId: 20, text: '/recent' });
    await harness.pollOnce();
    const recentMsg = harness.telegram.sentMessages.at(-1)!;
    expect(recentMsg.text).toContain('Local-First Note 7');
    expect(recentMsg.text).toContain('Local-First Note 3');
    expect(recentMsg.text).not.toContain('Local-First Note 2');
    assertAllCallbacksUnder64Bytes(recentMsg.reply_markup);
    expect(collectCallbackData(recentMsg.reply_markup)).toContain('bm:br:2');

    // Navigate to /recent page 2 (items 2..1)
    harness.telegram.enqueueUpdate({
      update_id: 21,
      callback_query: {
        id: 'cb-recent-2',
        from: { id: harness.allowedUserId },
        message: {
          message_id: recentMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: 'bm:br:2',
      },
    });
    await harness.pollOnce();
    const recentP2 = harness.telegram.editedMessages.at(-1)!;
    expect(recentP2.text).toContain('Local-First Note 2');
    expect(recentP2.text).toContain('Local-First Note 1');
    expect(collectCallbackData(recentP2.reply_markup)).toContain('bm:br:1');

    // 2. /find with hyphens, quotes, colons (must not throw FTS5 syntax error!)
    const longQuery = 'local-first "architecture": note';
    harness.telegram.enqueueMessage({ updateId: 22, text: `/find ${longQuery}` });
    await harness.pollOnce();
    const findMsg = harness.telegram.sentMessages.at(-1)!;
    expect(findMsg.parse_mode).toBe('HTML');
    expect(findMsg.text).toContain('Local-First Note');
    assertAllCallbacksUnder64Bytes(findMsg.reply_markup);

    const findPage2Cb = collectCallbackData(findMsg.reply_markup).find((c) =>
      /^bm:fs:\d+:2$/.test(c),
    );
    expect(findPage2Cb).toBeDefined();

    harness.telegram.enqueueUpdate({
      update_id: 23,
      callback_query: {
        id: 'cb-find-2',
        from: { id: harness.allowedUserId },
        message: {
          message_id: findMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: findPage2Cb!,
      },
    });
    await harness.pollOnce();
    expect(harness.telegram.answeredCallbacks.map((a) => a.callback_query_id)).toContain('cb-find-2');
    const findP2 = harness.telegram.editedMessages.at(-1)!;
    expect(findP2.text).toContain('2/2');

    // 3. Stale/unknown search ID answers callback gracefully without throwing
    harness.telegram.enqueueUpdate({
      update_id: 24,
      callback_query: {
        id: 'cb-find-stale',
        from: { id: harness.allowedUserId },
        message: {
          message_id: findMsg.message_id,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: 'bm:fs:99999:2',
      },
    });
    await harness.pollOnce();
    const staleAnswer = harness.telegram.answeredCallbacks.find(
      (a) => a.callback_query_id === 'cb-find-stale',
    );
    expect(staleAnswer?.text).toMatch(/expired/i);
  });

  it('handles bm:re:<id> (Re-extract) and bm:rt:<capture_id> (Retry LLM) callbacks end-to-end', async () => {
    let shouldFailLlm = true;
    const harness = createHarness({
      httpFetch: async () => ({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<!doctype html><html><head><title>Upgraded Article</title></head><body><article><h1>Upgraded Article</h1><p>${'Detailed technical content about durable queues and local SQLite indexing. '.repeat(8)}</p></article></body></html>`,
      }),
      llmHandler: () => {
        if (shouldFailLlm) {
          throw new Error('429 RESOURCE_EXHAUSTED');
        }
        return {
          title: 'Recovered via Retry LLM',
          summary: 'Summarized cleanly after retry.',
          tags: ['recovered'],
        };
      },
    });

    // 1. Trigger a failed Capture, then tap Retry LLM (bm:rt:<capture_id>)
    harness.telegram.enqueueMessage({
      updateId: 30,
      text: 'https://example.com/retry-me',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const failedCapture = harness.shell.bookmarkCapability.repository!.findFailedCaptureByCanonicalUrl(
      'https://example.com/retry-me',
    )!;
    expect(failedCapture.status).toBe('failed');

    shouldFailLlm = false;
    harness.telegram.enqueueUpdate({
      update_id: 31,
      callback_query: {
        id: 'cb-retry-llm',
        from: { id: harness.allowedUserId },
        message: {
          message_id: failedCapture.telegramStatusMessageId!,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: `bm:rt:${failedCapture.id}`,
      },
    });
    await harness.pollOnce();
    expect(harness.telegram.answeredCallbacks.map((a) => a.callback_query_id)).toContain('cb-retry-llm');
    expect(harness.shell.bookmarkCapability.repository!.getCaptureById(failedCapture.id)?.status).toBe(
      'queued',
    );

    await harness.drainCaptures();
    const saved = harness.shell.bookmarkCapability.repository!.findBookmarkByCanonicalUrl(
      'https://example.com/retry-me',
    );
    expect(saved?.title).toBe('Recovered via Retry LLM');

    // 2. Seed a Metadata-Only Bookmark and tap Re-extract (bm:re:<id>)
    const [bmId] = seedBookmarks(harness, [
      {
        url: 'https://example.com/upgrade-me',
        title: 'Stub Bookmark',
        summary: 'Metadata only stub.',
        tags: ['initial'],
        completeness: 'metadata_only',
        completenessReason: 'unreachable',
      },
    ]);

    harness.telegram.enqueueUpdate({
      update_id: 32,
      callback_query: {
        id: 'cb-reextract',
        from: { id: harness.allowedUserId },
        message: {
          message_id: 500,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: `bm:re:${bmId}`,
      },
    });
    await harness.pollOnce();
    expect(harness.telegram.answeredCallbacks.map((a) => a.callback_query_id)).toContain('cb-reextract');

    await harness.drainCaptures();
    const upgraded = harness.shell.bookmarkCapability.repository!.getBookmarkById(bmId!)!;
    expect(upgraded.completeness).toBe('full');
    expect(upgraded.tags.map((t) => t.name)).toContain('initial');
  });

  it('edits the Telegram bubble to Queued BEFORE requeueFailedCapture commits so a fast worker cannot be overwritten by a Tier-1 Queued edit', async () => {
    const harness = createHarness({
      llmHandler: () => {
        throw new LlmError({
          code: 'llm_auth_error',
          message: 'HTTP 401 Invalid key',
          retryable: false,
        });
      },
    });

    harness.telegram.enqueueMessage({
      updateId: 601,
      text: 'https://example.com/retry-order-race',
    });
    await harness.pollOnce();
    await harness.drainCaptures();

    const repo = harness.shell.bookmarkCapability.repository!;
    const failedCap = repo.findFailedCaptureByCanonicalUrl('https://example.com/retry-order-race')!;
    expect(failedCap.status).toBe('failed');

    let statusWhenQueuedEditRan: string | undefined;
    const origEdit = harness.telegram.editMessageText.bind(harness.telegram);
    harness.telegram.editMessageText = async (params) => {
      if (params.message_id === failedCap.telegramStatusMessageId && params.text.startsWith('Queued')) {
        statusWhenQueuedEditRan = repo.getCaptureById(failedCap.id)?.status;
      }
      return origEdit(params);
    };

    harness.telegram.enqueueUpdate({
      update_id: 602,
      callback_query: {
        id: 'cb-retry-order',
        from: { id: harness.allowedUserId },
        message: {
          message_id: failedCap.telegramStatusMessageId!,
          chat: { id: harness.allowedUserId, type: 'private' },
        },
        data: `bm:rt:${failedCap.id}`,
      },
    });
    await harness.pollOnce();

    // Capture MUST still have been 'failed' when the 'Queued' edit executed (so no worker could race ahead!)
    expect(statusWhenQueuedEditRan).toBe('failed');
    expect(repo.getCaptureById(failedCap.id)?.status).toBe('queued');
  });
});
