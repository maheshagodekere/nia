import type { Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import type { TelegramStatusReplyFactory } from '../../shell/telegram.js';
import type { CaptureRow } from '../../db/schema.js';
import { isCompletenessUpgrade } from './completeness.js';
import type { ExtractedContent, UrlExtractor } from './extractor.js';
import {
  DEFAULT_CAPTURE_LEASE_MS,
  type BookmarkDto,
  type BookmarkRepository,
} from './repository.js';
import type { BookmarkSummarizer } from './summarizer.js';
import { formatBookmarkCardHtml, formatCaptureStageText } from './telegram-format.js';

export interface CaptureWorkerOptions {
  readonly repository: BookmarkRepository;
  readonly extractor: UrlExtractor;
  readonly summarizer: BookmarkSummarizer;
  readonly eventBus: ShellEventBus;
  readonly statusReplies?: TelegramStatusReplyFactory;
  readonly clock: Clock;
  readonly dashboardBaseUrl?: string;
  readonly workerId?: string;
  readonly leaseDurationMs?: number;
  readonly pollIntervalMs?: number;
}

export interface CaptureWorker {
  runOnce(): Promise<boolean>;
  drain(): Promise<number>;
  notify(): void;
  start(): void;
  stop(): Promise<void>;
}

export function createCaptureWorker(options: CaptureWorkerOptions): CaptureWorker {
  const workerId = options.workerId ?? 'capture-worker-1';
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_CAPTURE_LEASE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 500;

  let running = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let activeCycle: Promise<void> | null = null;

  async function updateStatusBubble(
    chatId: number | null,
    statusMessageId: number | null,
    text: string,
  ): Promise<void> {
    if (!options.statusReplies || chatId === null || statusMessageId === null) return;
    const handle = options.statusReplies.attachStatusReply(chatId, statusMessageId);
    await handle.update(text);
  }

  async function finishStatusBubbleWithBookmark(
    chatId: number | null,
    statusMessageId: number | null,
    bookmark: BookmarkDto,
    headerPrefix?: string,
  ): Promise<void> {
    if (!options.statusReplies || chatId === null || statusMessageId === null) return;
    const handle = options.statusReplies.attachStatusReply(chatId, statusMessageId);
    const card = formatBookmarkCardHtml(bookmark, {
      dashboardBaseUrl: options.dashboardBaseUrl,
      headerPrefix,
    });
    await handle.finish(card.html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: card.replyMarkup,
    });
  }

  async function runReextract(claimed: CaptureRow, domain: string | undefined): Promise<boolean> {
    if (claimed.targetBookmarkId === null) {
      options.repository.markCaptureDismissed(claimed.id, options.clock.now());
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'dismissed',
        canonicalUrl: claimed.canonicalUrl,
      });
      return true;
    }

    const targetBefore = options.repository.getBookmarkById(claimed.targetBookmarkId);
    if (!targetBefore) {
      options.repository.markCaptureDismissed(claimed.id, options.clock.now());
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'dismissed',
        canonicalUrl: claimed.canonicalUrl,
      });
      return true;
    }

    let extracted: ExtractedContent;
    if (claimed.extractedPayloadJson) {
      extracted = JSON.parse(claimed.extractedPayloadJson) as ExtractedContent;
    } else {
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'extracting',
        canonicalUrl: claimed.canonicalUrl,
        bookmarkId: targetBefore.id,
      });

      await updateStatusBubble(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('extracting', { domain }),
      );

      extracted = await options.extractor.extract({
        rawUrl: claimed.rawUrl,
        userNote: targetBefore.userNote,
      });

      // Re-check target existence after extraction (could have been hard-deleted in flight)
      const targetAfterExtract = options.repository.getBookmarkById(claimed.targetBookmarkId);
      if (!targetAfterExtract) {
        options.repository.markCaptureDismissed(claimed.id, options.clock.now());
        options.eventBus.emit('bookmark:capture_updated', {
          captureId: claimed.id,
          status: 'dismissed',
          canonicalUrl: claimed.canonicalUrl,
        });
        return true;
      }

      // Strict non-downgrading check: skip LLM completely when completeness did not improve
      if (!isCompletenessUpgrade(targetAfterExtract.completeness, extracted.completeness)) {
        const unchanged = options.repository.completeReextractUnchanged(
          claimed.id,
          targetAfterExtract.id,
          options.clock.now(),
        );
        if (unchanged.kind === 'dismissed') {
          options.eventBus.emit('bookmark:capture_updated', {
            captureId: claimed.id,
            status: 'dismissed',
            canonicalUrl: claimed.canonicalUrl,
          });
          return true;
        }
        await finishStatusBubbleWithBookmark(
          claimed.telegramChatId,
          claimed.telegramStatusMessageId,
          unchanged.bookmark,
          'Re-extract unchanged',
        );
        options.eventBus.emit('bookmark:capture_updated', {
          captureId: claimed.id,
          status: 'completed',
          bookmarkId: unchanged.bookmark.id,
          canonicalUrl: unchanged.bookmark.canonicalUrl,
          upgraded: false,
        });
        return true;
      }

      // Pre-LLM checkpoint on captures.extracted_payload_json
      options.repository.markCaptureSummarizing(
        claimed.id,
        JSON.stringify(extracted),
        options.clock.now(),
      );
    }

    options.eventBus.emit('bookmark:capture_updated', {
      captureId: claimed.id,
      status: 'summarizing',
      canonicalUrl: claimed.canonicalUrl,
      bookmarkId: claimed.targetBookmarkId,
    });

    await updateStatusBubble(
      claimed.telegramChatId,
      claimed.telegramStatusMessageId,
      formatCaptureStageText('summarizing', { domain }),
    );

    try {
      const existingTags = options.repository.listActiveTagNames(300);
      const summaryResult = await options.summarizer.summarize({
        extracted,
        existingTags,
      });

      const result = options.repository.completeReextractWithBookmark({
        captureId: claimed.id,
        targetBookmarkId: claimed.targetBookmarkId,
        resolvedUrl: extracted.resolvedUrl,
        title: summaryResult.title,
        summary: summaryResult.summary,
        author: extracted.author,
        publishedAt: extracted.publishedAt,
        completeness: extracted.completeness,
        completenessReason: extracted.completenessReason,
        extractorUsed: extracted.extractorUsed,
        tags: summaryResult.tags,
        nowMs: options.clock.now(),
      });

      if (result.kind === 'dismissed') {
        options.eventBus.emit('bookmark:capture_updated', {
          captureId: claimed.id,
          status: 'dismissed',
          canonicalUrl: claimed.canonicalUrl,
        });
        return true;
      }

      await finishStatusBubbleWithBookmark(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        result.bookmark,
        result.kind === 'upgraded' ? 'Re-extracted & upgraded' : 'Re-extract unchanged',
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'completed',
        bookmarkId: result.bookmark.id,
        canonicalUrl: result.bookmark.canonicalUrl,
        upgraded: result.kind === 'upgraded',
      });
      if (result.kind === 'upgraded') {
        options.eventBus.emit('bookmark:updated', {
          bookmark: result.bookmark,
        });
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.repository.markCaptureFailed(
        claimed.id,
        'llm_unavailable',
        message,
        options.clock.now(),
      );

      await updateStatusBubble(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('failed', { domain, detail: 'LLM summarization failed. Retry later.' }),
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'failed',
        canonicalUrl: claimed.canonicalUrl,
        errorCode: 'llm_unavailable',
      });

      return true;
    }
  }

  async function runOnce(): Promise<boolean> {
    const claimed = options.repository.claimNextCapture(
      workerId,
      options.clock.now(),
      leaseDurationMs,
    );
    if (!claimed) return false;

    const domain = (() => {
      try {
        return new URL(claimed.canonicalUrl).hostname.replace(/^www\./, '');
      } catch {
        return undefined;
      }
    })();

    if (claimed.kind === 'reextract') {
      return runReextract(claimed, domain);
    }

    let extracted: ExtractedContent;

    if (claimed.extractedPayloadJson) {
      extracted = JSON.parse(claimed.extractedPayloadJson) as ExtractedContent;
    } else {
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'extracting',
        canonicalUrl: claimed.canonicalUrl,
      });

      await updateStatusBubble(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('extracting', { domain }),
      );

      extracted = await options.extractor.extract({
        rawUrl: claimed.rawUrl,
        userNote: claimed.userNote,
      });

      // Post-redirect canonical deduplication (ADR-0007)
      const effectiveCanonical = extracted.resolvedCanonicalUrl ?? extracted.canonicalUrl;
      if (effectiveCanonical !== claimed.canonicalUrl) {
        const existing = options.repository.findBookmarkByCanonicalUrl(effectiveCanonical);
        if (existing) {
          const updated = options.repository.completeCaptureWithExistingBookmark({
            captureId: claimed.id,
            existingBookmarkId: existing.id,
            additionalUserNote: claimed.userNote,
            nowMs: options.clock.now(),
          });

          const noteAdded = updated.userNote !== existing.userNote;
          await finishStatusBubbleWithBookmark(
            claimed.telegramChatId,
            claimed.telegramStatusMessageId,
            updated,
            noteAdded ? 'Already saved · added your note' : 'Already saved',
          );

          options.eventBus.emit('bookmark:capture_updated', {
            captureId: claimed.id,
            status: 'completed',
            bookmarkId: updated.id,
            canonicalUrl: updated.canonicalUrl,
          });
          return true;
        }
      }

      // Pre-LLM checkpoint on captures.extracted_payload_json (ADR-0006, ADR-0007)
      options.repository.markCaptureSummarizing(
        claimed.id,
        JSON.stringify(extracted),
        options.clock.now(),
      );
    }

    options.eventBus.emit('bookmark:capture_updated', {
      captureId: claimed.id,
      status: 'summarizing',
      canonicalUrl: claimed.canonicalUrl,
    });

    await updateStatusBubble(
      claimed.telegramChatId,
      claimed.telegramStatusMessageId,
      formatCaptureStageText('summarizing', { domain }),
    );

    try {
      const existingTags = options.repository.listActiveTagNames(300);
      const summaryResult = await options.summarizer.summarize({
        extracted,
        existingTags,
      });

      const persistedCanonical = extracted.resolvedCanonicalUrl ?? extracted.canonicalUrl;
      const savedBookmark = options.repository.completeCaptureWithBookmark({
        captureId: claimed.id,
        canonicalUrl: persistedCanonical,
        rawUrl: claimed.rawUrl,
        resolvedUrl: extracted.resolvedUrl,
        domain: extracted.domain,
        platform: extracted.platform,
        title: summaryResult.title,
        summary: summaryResult.summary,
        userNote: extracted.userNote,
        author: extracted.author,
        publishedAt: extracted.publishedAt,
        completeness: extracted.completeness,
        completenessReason: extracted.completenessReason,
        extractorUsed: extracted.extractorUsed,
        tags: summaryResult.tags,
        nowMs: options.clock.now(),
      });

      await finishStatusBubbleWithBookmark(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        savedBookmark,
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'completed',
        bookmarkId: savedBookmark.id,
        canonicalUrl: savedBookmark.canonicalUrl,
      });
      options.eventBus.emit('bookmark:created', {
        bookmark: savedBookmark,
      });

      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.repository.markCaptureFailed(
        claimed.id,
        'llm_unavailable',
        message,
        options.clock.now(),
      );

      await updateStatusBubble(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('failed', { domain, detail: 'LLM summarization failed. Retry later.' }),
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'failed',
        canonicalUrl: claimed.canonicalUrl,
        errorCode: 'llm_unavailable',
      });

      return true;
    }
  }

  async function drain(): Promise<number> {
    let processed = 0;
    while (await runOnce()) {
      processed += 1;
    }
    return processed;
  }

  function triggerBackgroundPump(): void {
    if (!running || activeCycle) return;
    activeCycle = (async () => {
      try {
        while (running) {
          const didWork = await runOnce();
          if (!didWork) break;
        }
      } finally {
        activeCycle = null;
      }
    })();
  }

  return {
    runOnce,
    drain,
    notify() {
      triggerBackgroundPump();
    },
    start() {
      if (running) return;
      running = true;
      triggerBackgroundPump();
      timer = setInterval(() => {
        triggerBackgroundPump();
      }, pollIntervalMs);
    },
    async stop() {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await activeCycle;
    },
  };
}
