import type { Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import type { TelegramStatusReplyFactory } from '../../shell/telegram.js';
import { isCompletenessUpgrade } from './completeness.js';
import type { ExtractedContent, UrlExtractor } from './extractor.js';
import {
  DEFAULT_CAPTURE_LEASE_MS,
  DEFAULT_CAPTURE_RETENTION_DAYS,
  type BookmarkDto,
  type BookmarkRepository,
} from './repository.js';
import type { BookmarkSummarizer } from './summarizer.js';
import {
  formatAlreadySavedHeader,
  formatBookmarkCardHtml,
  formatCaptureStageText,
  formatFailedCaptureCardHtml,
} from './telegram-format.js';

export const DEFAULT_CAPTURE_WORKER_COUNT = 3;
export const DEFAULT_STALE_LEASE_SWEEP_MS = 60_000;
export const DEFAULT_RETENTION_SWEEP_MS = 86_400_000;

export interface CaptureWorkerOptions {
  readonly repository: BookmarkRepository;
  readonly extractor: UrlExtractor;
  readonly summarizer: BookmarkSummarizer;
  readonly eventBus: ShellEventBus;
  readonly statusReplies?: TelegramStatusReplyFactory;
  readonly clock: Clock;
  readonly dashboardBaseUrl?: string;
  readonly workerIdPrefix?: string;
  readonly workerCount?: number;
  readonly leaseDurationMs?: number;
  readonly pollIntervalMs?: number;
  readonly staleLeaseSweepIntervalMs?: number;
  readonly retentionSweepIntervalMs?: number;
  readonly retentionDays?: number;
}

export interface CaptureWorker {
  runOnce(slotWorkerId?: string): Promise<boolean>;
  drain(): Promise<number>;
  recoverOnStartup(): number;
  sweepStaleLeases(): number;
  pruneExpiredCaptures(): number;
  notify(): void;
  start(): void;
  stop(): Promise<void>;
}

function classifyLlmErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('rate')) {
    return 'llm_rate_limited';
  }
  if (msg.includes('401') || msg.includes('403') || msg.includes('api key') || msg.includes('auth')) {
    return 'llm_auth_error';
  }
  if (msg.includes('json') || msg.includes('schema') || msg.includes('zod')) {
    return 'llm_invalid_output';
  }
  return 'llm_unavailable';
}

export function createCaptureWorker(options: CaptureWorkerOptions): CaptureWorker {
  const workerIdPrefix = options.workerIdPrefix ?? 'capture-worker';
  const workerCount = Math.max(1, options.workerCount ?? DEFAULT_CAPTURE_WORKER_COUNT);
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_CAPTURE_LEASE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const staleLeaseSweepIntervalMs =
    options.staleLeaseSweepIntervalMs ?? DEFAULT_STALE_LEASE_SWEEP_MS;
  const retentionSweepIntervalMs =
    options.retentionSweepIntervalMs ?? DEFAULT_RETENTION_SWEEP_MS;
  const retentionDays = options.retentionDays ?? DEFAULT_CAPTURE_RETENTION_DAYS;

  let running = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let staleSweepTimer: ReturnType<typeof setInterval> | null = null;
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  const activeSlotPromises = new Map<number, Promise<void>>();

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

  async function finishStatusBubbleWithFailure(
    chatId: number | null,
    statusMessageId: number | null,
    captureId: number,
    domain: string | undefined,
    errorCode: string,
    errorMessage: string,
  ): Promise<void> {
    if (!options.statusReplies || chatId === null || statusMessageId === null) return;
    const handle = options.statusReplies.attachStatusReply(chatId, statusMessageId);
    const card = formatFailedCaptureCardHtml({
      captureId,
      domain,
      errorCode,
      errorMessage,
    });
    await handle.finish(card.html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: card.replyMarkup,
    });
  }

  async function runOnce(slotWorkerId = `${workerIdPrefix}-1`): Promise<boolean> {
    const claimed = options.repository.claimNextCapture(
      slotWorkerId,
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

    const isReextract = claimed.kind === 'reextract';
    const targetBookmark =
      isReextract && claimed.targetBookmarkId !== null
        ? options.repository.getBookmarkById(claimed.targetBookmarkId)
        : null;

    if (isReextract && !targetBookmark) {
      options.repository.markCaptureDismissed(claimed.id, options.clock.now());
      if (
        options.statusReplies &&
        claimed.telegramChatId !== null &&
        claimed.telegramStatusMessageId !== null
      ) {
        const handle = options.statusReplies.attachStatusReply(
          claimed.telegramChatId,
          claimed.telegramStatusMessageId,
        );
        await handle.finish('Re-extract dismissed: Bookmark was deleted.');
      }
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
      });

      await updateStatusBubble(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('extracting', { domain }),
      );

      extracted = await options.extractor.extract({
        rawUrl: claimed.rawUrl,
        userNote: isReextract ? (targetBookmark?.userNote ?? claimed.userNote) : claimed.userNote,
      });

      if (isReextract && targetBookmark) {
        // Non-downgrading Re-extract invariant (ADR-0007): skip LLM if completeness did not improve
        if (!isCompletenessUpgrade(targetBookmark.completeness, extracted.completeness)) {
          options.repository.completeCaptureNoChange(
            claimed.id,
            targetBookmark.id,
            options.clock.now(),
          );
          await finishStatusBubbleWithBookmark(
            claimed.telegramChatId,
            claimed.telegramStatusMessageId,
            targetBookmark,
            'Re-extract · no improvement',
          );
          options.eventBus.emit('bookmark:capture_updated', {
            captureId: claimed.id,
            status: 'completed',
            bookmarkId: targetBookmark.id,
            canonicalUrl: targetBookmark.canonicalUrl,
            upgraded: false,
          });
          return true;
        }
      } else {
        // Post-redirect canonical deduplication (ADR-0007)
        const effectiveCanonical = extracted.resolvedCanonicalUrl ?? extracted.canonicalUrl;
        if (effectiveCanonical !== claimed.canonicalUrl) {
          const existing = options.repository.findBookmarkByCanonicalUrl(effectiveCanonical);
          if (existing) {
            const hadNote = existing.userNote;
            const updated = options.repository.completeCaptureWithExistingBookmark({
              captureId: claimed.id,
              existingBookmarkId: existing.id,
              additionalUserNote: claimed.userNote,
              nowMs: options.clock.now(),
            });
            const noteAdded = updated.userNote !== hadNote;

            await finishStatusBubbleWithBookmark(
              claimed.telegramChatId,
              claimed.telegramStatusMessageId,
              updated,
              formatAlreadySavedHeader(updated.createdAt, noteAdded),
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

      if (isReextract && targetBookmark) {
        const upgraded = options.repository.upgradeBookmarkFromReextract({
          captureId: claimed.id,
          targetBookmarkId: targetBookmark.id,
          resolvedUrl: extracted.resolvedUrl,
          title: summaryResult.title,
          summary: summaryResult.summary,
          author: extracted.author,
          publishedAt: extracted.publishedAt,
          completeness: extracted.completeness,
          completenessReason: extracted.completenessReason,
          extractorUsed: extracted.extractorUsed,
          newTags: summaryResult.tags,
          nowMs: options.clock.now(),
        });

        if (!upgraded) {
          if (
            options.statusReplies &&
            claimed.telegramChatId !== null &&
            claimed.telegramStatusMessageId !== null
          ) {
            const handle = options.statusReplies.attachStatusReply(
              claimed.telegramChatId,
              claimed.telegramStatusMessageId,
            );
            await handle.finish('Re-extract dismissed: Bookmark was deleted.');
          }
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
          upgraded,
          'Re-extracted',
        );

        options.eventBus.emit('bookmark:capture_updated', {
          captureId: claimed.id,
          status: 'completed',
          bookmarkId: upgraded.id,
          canonicalUrl: upgraded.canonicalUrl,
          upgraded: true,
        });
        options.eventBus.emit('bookmark:updated', {
          bookmark: upgraded,
        });
        return true;
      }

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
      const errorCode = classifyLlmErrorCode(error);
      const message = error instanceof Error ? error.message : String(error);
      options.repository.markCaptureFailed(
        claimed.id,
        errorCode,
        message,
        options.clock.now(),
      );

      await finishStatusBubbleWithFailure(
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        claimed.id,
        domain,
        errorCode,
        message,
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'failed',
        canonicalUrl: claimed.canonicalUrl,
        errorCode,
      });

      return true;
    }
  }

  async function drain(): Promise<number> {
    let processed = 0;
    const slots = Array.from({ length: workerCount }, (_, index) => {
      const slotId = `${workerIdPrefix}-${index + 1}`;
      return (async () => {
        while (await runOnce(slotId)) {
          processed += 1;
        }
      })();
    });
    await Promise.all(slots);
    return processed;
  }

  function triggerBackgroundPump(): void {
    if (!running) return;
    for (let slot = 1; slot <= workerCount; slot++) {
      if (activeSlotPromises.has(slot)) continue;
      const slotId = `${workerIdPrefix}-${slot}`;
      const p = (async () => {
        try {
          while (running) {
            const didWork = await runOnce(slotId);
            if (!didWork) break;
          }
        } finally {
          activeSlotPromises.delete(slot);
        }
      })();
      activeSlotPromises.set(slot, p);
    }
  }

  function recoverOnStartup(): number {
    return options.repository.recoverInterruptedCaptures(options.clock.now());
  }

  function sweepStaleLeases(): number {
    const recovered = options.repository.sweepStaleLeases(options.clock.now());
    if (recovered > 0 && running) {
      triggerBackgroundPump();
    }
    return recovered;
  }

  function pruneExpiredCaptures(): number {
    return options.repository.pruneExpiredCaptures(options.clock.now(), retentionDays);
  }

  return {
    runOnce,
    drain,
    recoverOnStartup,
    sweepStaleLeases,
    pruneExpiredCaptures,
    notify() {
      triggerBackgroundPump();
    },
    start() {
      if (running) return;
      running = true;
      recoverOnStartup();
      pruneExpiredCaptures();
      triggerBackgroundPump();
      pollTimer = setInterval(() => {
        triggerBackgroundPump();
      }, pollIntervalMs);
      staleSweepTimer = setInterval(() => {
        sweepStaleLeases();
      }, staleLeaseSweepIntervalMs);
      retentionTimer = setInterval(() => {
        pruneExpiredCaptures();
      }, retentionSweepIntervalMs);
    },
    async stop() {
      running = false;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (staleSweepTimer) {
        clearInterval(staleSweepTimer);
        staleSweepTimer = null;
      }
      if (retentionTimer) {
        clearInterval(retentionTimer);
        retentionTimer = null;
      }
      await Promise.all([...activeSlotPromises.values()]);
    },
  };
}
