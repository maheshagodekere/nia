import type { CaptureRow } from '../../db/schema.js';
import type { Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import { classifyLlmError, type LlmError } from '../../shell/llm.js';
import type { TelegramStatusReplyFactory } from '../../shell/telegram.js';
import { isCompletenessUpgrade } from './completeness.js';
import type { ExtractedContent, UrlExtractor } from './extractor.js';
import {
  DEFAULT_CAPTURE_RETENTION_DAYS,
  pruneExpiredCaptures as pruneExpiredCapturesInDb,
} from './housekeeping.js';
import {
  DEFAULT_CAPTURE_LEASE_MS,
  type BookmarkDto,
  type BookmarkRepository,
} from './repository.js';
import type { BookmarkSummarizer, SummarizeResult } from './summarizer.js';
import {
  formatAlreadySavedHeader,
  formatBookmarkCardHtml,
  formatCaptureStageText,
  formatFailedCaptureCardHtml,
} from './telegram-format.js';

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;
export type RandomFn = () => number;

export const DEFAULT_CAPTURE_WORKER_COUNT = 3;
export const DEFAULT_MAX_TRANSIENT_RETRIES = 3;
export const DEFAULT_MAX_CORRECTIVE_RETRIES = 1;
export const DEFAULT_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000;
export const DEFAULT_STALE_LEASE_SWEEP_INTERVAL_MS = 60_000;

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
  readonly retentionDays?: number;
  readonly sleep?: SleepFn;
  readonly random?: RandomFn;
  readonly maxTransientRetries?: number;
  readonly maxCorrectiveRetries?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxRetryAfterMs?: number;
}

export interface CaptureWorker {
  runOnce(slotWorkerId?: string): Promise<boolean>;
  drain(): Promise<number>;
  recoverOnStartup(): number;
  sweepStaleLeases(): number;
  pruneExpiredCaptures(): number;
  notify(): void;
  start(): void;
  stop(forceAbortSignal?: AbortSignal): Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeRetryDelayMs(
  transientAttempt: number,
  retryAfterMs: number | undefined,
  opts: {
    readonly baseBackoffMs: number;
    readonly maxBackoffMs: number;
    readonly maxRetryAfterMs: number;
    readonly random: RandomFn;
  },
): number {
  const expMs = Math.min(opts.baseBackoffMs * 2 ** (transientAttempt - 1), opts.maxBackoffMs);
  const clampedRandom = Math.min(Math.max(opts.random(), 0), 1);
  const jitteredMs = Math.round(expMs * (0.5 + clampedRandom * 0.5));
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const boundedRetryAfter = Math.min(Math.round(retryAfterMs), opts.maxRetryAfterMs);
    return Math.max(jitteredMs, boundedRetryAfter);
  }
  return jitteredMs;
}

function formatActionableLlmError(error: LlmError): string {
  switch (error.code) {
    case 'llm_rate_limited':
      return 'Gemini API rate limit exceeded. Tap Retry LLM shortly.';
    case 'llm_auth_error':
      return 'Gemini API authentication failed (check GEMINI_API_KEY). Fix credentials and tap Retry LLM.';
    case 'llm_invalid_output':
      return 'Gemini returned invalid structured output. Tap Retry LLM to try again.';
    case 'llm_unavailable':
      if (/safety|policy filter/i.test(error.message)) {
        return 'Gemini blocked this content under safety filters. Tap Retry LLM or Dismiss.';
      }
      return 'Gemini API is temporarily unavailable. Tap Retry LLM to try again.';
  }
}

export function createCaptureWorker(options: CaptureWorkerOptions): CaptureWorker {
  const workerIdPrefix = options.workerIdPrefix ?? 'capture-worker';
  const workerCount = Math.max(1, options.workerCount ?? DEFAULT_CAPTURE_WORKER_COUNT);
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_CAPTURE_LEASE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const staleLeaseSweepIntervalMs =
    options.staleLeaseSweepIntervalMs ?? DEFAULT_STALE_LEASE_SWEEP_INTERVAL_MS;
  const retentionDays = options.retentionDays ?? DEFAULT_CAPTURE_RETENTION_DAYS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;
  const maxTransientRetries = options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES;
  const maxCorrectiveRetries = options.maxCorrectiveRetries ?? DEFAULT_MAX_CORRECTIVE_RETRIES;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;

  let running = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let staleSweepTimer: ReturnType<typeof setInterval> | null = null;
  let sleepAbortController: AbortController | null = null;
  let extractAbortController: AbortController | null = null;
  const activeSlotPromises = new Map<number, Promise<void>>();

  function resolveStatusTarget(
    captureId: number,
    fallbackChatId: number | null,
    fallbackMessageId: number | null,
  ): { readonly chatId: number | null; readonly statusMessageId: number | null } {
    const latest = options.repository.getCaptureById(captureId);
    return {
      chatId: latest?.telegramChatId ?? fallbackChatId,
      statusMessageId: latest?.telegramStatusMessageId ?? fallbackMessageId,
    };
  }

  function readLatestUserNote(captureId: number, fallback: string | null): string | null {
    const latest = options.repository.getCaptureById(captureId);
    return latest ? latest.userNote : fallback;
  }

  async function updateStatusBubble(
    captureId: number,
    fallbackChatId: number | null,
    fallbackStatusMessageId: number | null,
    text: string,
  ): Promise<void> {
    if (!options.statusReplies) return;
    const { chatId, statusMessageId } = resolveStatusTarget(
      captureId,
      fallbackChatId,
      fallbackStatusMessageId,
    );
    if (chatId === null || statusMessageId === null) return;
    const handle = options.statusReplies.attachStatusReply(chatId, statusMessageId);
    await handle.update(text);
  }

  async function finishStatusBubbleWithBookmark(
    captureId: number,
    fallbackChatId: number | null,
    fallbackStatusMessageId: number | null,
    bookmark: BookmarkDto,
    headerPrefix?: string,
  ): Promise<void> {
    if (!options.statusReplies) return;
    const { chatId, statusMessageId } = resolveStatusTarget(
      captureId,
      fallbackChatId,
      fallbackStatusMessageId,
    );
    if (chatId === null || statusMessageId === null) return;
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
    captureId: number,
    fallbackChatId: number | null,
    fallbackStatusMessageId: number | null,
    domain: string | undefined,
    errorCode: string,
    actionableDetail: string,
  ): Promise<void> {
    if (!options.statusReplies) return;
    const { chatId, statusMessageId } = resolveStatusTarget(
      captureId,
      fallbackChatId,
      fallbackStatusMessageId,
    );
    if (chatId === null || statusMessageId === null) return;
    const handle = options.statusReplies.attachStatusReply(chatId, statusMessageId);
    const card = formatFailedCaptureCardHtml({
      captureId,
      domain,
      errorCode,
      errorMessage: actionableDetail,
    });
    await handle.finish(card.html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: card.replyMarkup,
    });
  }

  async function summarizeWithRetries(
    captureId: number,
    slotWorkerId: string,
    extracted: ExtractedContent,
    existingTags: readonly string[],
    signal?: AbortSignal,
  ): Promise<SummarizeResult> {
    let transientRetriesUsed = 0;
    let correctiveRetriesUsed = 0;
    let correctiveHint: string | undefined;

    while (true) {
      try {
        return await options.summarizer.summarize({
          extracted,
          existingTags,
          correctiveHint,
          signal,
        });
      } catch (error) {
        const llmError = classifyLlmError(error);

        // Fail fast (0 retries) on 401/403 auth, config, safety, or abort errors
        if (!llmError.retryable) {
          throw llmError;
        }

        // Malformed JSON / Zod schema mismatch -> up to 1 corrective retry
        if (llmError.code === 'llm_invalid_output') {
          if (correctiveRetriesUsed < maxCorrectiveRetries) {
            correctiveRetriesUsed += 1;
            correctiveHint = llmError.message;
            continue;
          }
          throw llmError;
        }

        // Transient 429 / 5xx / network / 30s timeout -> up to 3 retries with backoff + jitter honoring bounded Retry-After
        if (transientRetriesUsed < maxTransientRetries) {
          transientRetriesUsed += 1;
          const delayMs = computeRetryDelayMs(transientRetriesUsed, llmError.retryAfterMs, {
            baseBackoffMs,
            maxBackoffMs,
            maxRetryAfterMs,
            random,
          });
          const nowMs = options.clock.now();
          options.repository.renewCaptureLease(
            captureId,
            slotWorkerId,
            nowMs + delayMs + leaseDurationMs,
            nowMs,
          );
          await sleep(delayMs, signal);
          continue;
        }

        throw llmError;
      }
    }
  }

  async function finishStatusBubbleWithText(
    captureId: number,
    fallbackChatId: number | null,
    fallbackStatusMessageId: number | null,
    text: string,
  ): Promise<void> {
    if (!options.statusReplies) return;
    const { chatId, statusMessageId } = resolveStatusTarget(
      captureId,
      fallbackChatId,
      fallbackStatusMessageId,
    );
    if (chatId === null || statusMessageId === null) return;
    const handle = options.statusReplies.attachStatusReply(chatId, statusMessageId);
    await handle.finish(text);
  }

  async function runReextract(
    claimed: CaptureRow,
    slotWorkerId: string,
    domain: string | undefined,
  ): Promise<boolean> {
    async function emitDismissed(): Promise<boolean> {
      await finishStatusBubbleWithText(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        'Re-extract dismissed: Bookmark was deleted.',
      );
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'dismissed',
        kind: 'reextract',
        targetBookmarkId: claimed.targetBookmarkId,
        bookmarkId: claimed.targetBookmarkId ?? undefined,
        canonicalUrl: claimed.canonicalUrl,
      });
      return true;
    }

    if (claimed.targetBookmarkId === null) {
      options.repository.markCaptureDismissed(claimed.id, options.clock.now());
      return emitDismissed();
    }

    const targetBefore = options.repository.getBookmarkById(claimed.targetBookmarkId);
    if (!targetBefore) {
      options.repository.markCaptureDismissed(claimed.id, options.clock.now());
      return emitDismissed();
    }

    let extracted: ExtractedContent;
    if (claimed.extractedPayloadJson) {
      extracted = JSON.parse(claimed.extractedPayloadJson) as ExtractedContent;
    } else {
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'extracting',
        kind: 'reextract',
        targetBookmarkId: targetBefore.id,
        bookmarkId: targetBefore.id,
        canonicalUrl: claimed.canonicalUrl,
      });

      await updateStatusBubble(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('extracting', { domain }),
      );

      try {
        extracted = await options.extractor.extract({
          rawUrl: claimed.rawUrl,
          userNote: targetBefore.userNote,
          signal: extractAbortController?.signal,
        });
      } catch (error) {
        if (extractAbortController?.signal.aborted) {
          return false;
        }
        throw error;
      }

      if (extractAbortController?.signal.aborted) {
        return false;
      }

      // Re-check target existence after extraction (could have been hard-deleted in flight)
      const targetAfterExtract = options.repository.getBookmarkById(claimed.targetBookmarkId);
      if (!targetAfterExtract) {
        options.repository.markCaptureDismissed(claimed.id, options.clock.now());
        return emitDismissed();
      }

      // Strict non-downgrading check: skip LLM completely when completeness did not improve
      if (!isCompletenessUpgrade(targetAfterExtract.completeness, extracted.completeness)) {
        const unchanged = options.repository.completeReextractUnchanged(
          claimed.id,
          targetAfterExtract.id,
          options.clock.now(),
        );
        if (unchanged.kind === 'dismissed') {
          return emitDismissed();
        }
        await finishStatusBubbleWithBookmark(
          claimed.id,
          claimed.telegramChatId,
          claimed.telegramStatusMessageId,
          unchanged.bookmark,
          'Re-extract · no improvement',
        );
        options.eventBus.emit('bookmark:capture_updated', {
          captureId: claimed.id,
          status: 'completed',
          kind: 'reextract',
          targetBookmarkId: unchanged.bookmark.id,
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
      kind: 'reextract',
      targetBookmarkId: claimed.targetBookmarkId,
      bookmarkId: claimed.targetBookmarkId,
      canonicalUrl: claimed.canonicalUrl,
    });

    await updateStatusBubble(
      claimed.id,
      claimed.telegramChatId,
      claimed.telegramStatusMessageId,
      formatCaptureStageText('summarizing', { domain }),
    );

    try {
      const existingTags = options.repository.listActiveTagNames(300);
      const summaryResult = await summarizeWithRetries(
        claimed.id,
        slotWorkerId,
        extracted,
        existingTags,
        sleepAbortController?.signal,
      );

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
        return emitDismissed();
      }

      await finishStatusBubbleWithBookmark(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        result.bookmark,
        result.kind === 'upgraded' ? 'Re-extracted & upgraded' : 'Re-extract · no improvement',
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'completed',
        kind: 'reextract',
        targetBookmarkId: result.bookmark.id,
        bookmarkId: result.bookmark.id,
        canonicalUrl: result.bookmark.canonicalUrl,
        upgraded: result.kind === 'upgraded',
      });
      if (result.kind === 'upgraded') {
        options.eventBus.emit('bookmark:updated', {
          bookmark: result.bookmark,
          upgraded: true,
        });
        options.eventBus.emit('bookmark:tags_updated', {
          reason: 'reextract_upgraded',
          bookmarkId: result.bookmark.id,
        });
      }
      return true;
    } catch (error) {
      if (sleepAbortController?.signal.aborted || extractAbortController?.signal.aborted) {
        return false;
      }

      const llmError = classifyLlmError(error);
      const actionableDetail = formatActionableLlmError(llmError);
      options.repository.markCaptureFailed(
        claimed.id,
        llmError.code,
        `${actionableDetail} (${llmError.message})`,
        options.clock.now(),
      );

      await finishStatusBubbleWithFailure(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        domain,
        llmError.code,
        actionableDetail,
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'failed',
        kind: 'reextract',
        targetBookmarkId: claimed.targetBookmarkId,
        bookmarkId: claimed.targetBookmarkId ?? undefined,
        canonicalUrl: claimed.canonicalUrl,
        errorCode: llmError.code,
      });

      return true;
    }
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

    if (claimed.kind === 'reextract') {
      return runReextract(claimed, slotWorkerId, domain);
    }

    let extracted: ExtractedContent;

    if (claimed.extractedPayloadJson) {
      extracted = JSON.parse(claimed.extractedPayloadJson) as ExtractedContent;
      const latestNote = readLatestUserNote(claimed.id, extracted.userNote);
      if (latestNote !== extracted.userNote) {
        extracted = { ...extracted, userNote: latestNote };
      }
    } else {
      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'extracting',
        kind: 'capture',
        targetBookmarkId: null,
        canonicalUrl: claimed.canonicalUrl,
      });

      await updateStatusBubble(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        formatCaptureStageText('extracting', { domain }),
      );

      try {
        extracted = await options.extractor.extract({
          rawUrl: claimed.rawUrl,
          userNote: claimed.userNote,
          signal: extractAbortController?.signal,
        });
      } catch (error) {
        if (extractAbortController?.signal.aborted) {
          return false;
        }
        throw error;
      }

      if (extractAbortController?.signal.aborted) {
        return false;
      }

      // Re-read captures.user_note in case a duplicate forward merged a note while extracting
      const latestNoteAfterExtract = readLatestUserNote(claimed.id, claimed.userNote);
      if (latestNoteAfterExtract !== extracted.userNote) {
        extracted = { ...extracted, userNote: latestNoteAfterExtract };
      }

      // Post-redirect canonical deduplication (ADR-0007)
      const effectiveCanonical = extracted.resolvedCanonicalUrl ?? extracted.canonicalUrl;
      if (effectiveCanonical !== claimed.canonicalUrl) {
        const existing = options.repository.findBookmarkByCanonicalUrl(effectiveCanonical);
        if (existing) {
          const hadNote = existing.userNote;
          const updated = options.repository.completeCaptureWithExistingBookmark({
            captureId: claimed.id,
            existingBookmarkId: existing.id,
            additionalUserNote: latestNoteAfterExtract,
            nowMs: options.clock.now(),
          });
          const noteAdded = updated.userNote !== hadNote;

          await finishStatusBubbleWithBookmark(
            claimed.id,
            claimed.telegramChatId,
            claimed.telegramStatusMessageId,
            updated,
            formatAlreadySavedHeader(updated.createdAt, noteAdded),
          );

          options.eventBus.emit('bookmark:capture_updated', {
            captureId: claimed.id,
            status: 'completed',
            kind: 'capture',
            targetBookmarkId: updated.id,
            bookmarkId: updated.id,
            canonicalUrl: updated.canonicalUrl,
          });
          if (noteAdded) {
            options.eventBus.emit('bookmark:updated', {
              bookmark: updated,
            });
          }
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
      kind: 'capture',
      targetBookmarkId: null,
      canonicalUrl: claimed.canonicalUrl,
    });

    await updateStatusBubble(
      claimed.id,
      claimed.telegramChatId,
      claimed.telegramStatusMessageId,
      formatCaptureStageText('summarizing', { domain }),
    );

    try {
      const existingTags = options.repository.listActiveTagNames(300);
      const summaryResult = await summarizeWithRetries(
        claimed.id,
        slotWorkerId,
        extracted,
        existingTags,
        sleepAbortController?.signal,
      );

      const latestNoteBeforePersist = readLatestUserNote(claimed.id, extracted.userNote);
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
        userNote: latestNoteBeforePersist,
        author: extracted.author,
        publishedAt: extracted.publishedAt,
        completeness: extracted.completeness,
        completenessReason: extracted.completenessReason,
        extractorUsed: extracted.extractorUsed,
        tags: summaryResult.tags,
        nowMs: options.clock.now(),
      });

      await finishStatusBubbleWithBookmark(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        savedBookmark,
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'completed',
        kind: 'capture',
        targetBookmarkId: savedBookmark.id,
        bookmarkId: savedBookmark.id,
        canonicalUrl: savedBookmark.canonicalUrl,
      });
      options.eventBus.emit('bookmark:created', {
        bookmark: savedBookmark,
      });

      return true;
    } catch (error) {
      // If shutting down while sleeping/calling LLM, leave row in summarizing for clean startup recovery
      if (sleepAbortController?.signal.aborted || extractAbortController?.signal.aborted) {
        return false;
      }

      const llmError = classifyLlmError(error);
      const actionableDetail = formatActionableLlmError(llmError);
      options.repository.markCaptureFailed(
        claimed.id,
        llmError.code,
        `${actionableDetail} (${llmError.message})`,
        options.clock.now(),
      );

      await finishStatusBubbleWithFailure(
        claimed.id,
        claimed.telegramChatId,
        claimed.telegramStatusMessageId,
        domain,
        llmError.code,
        actionableDetail,
      );

      options.eventBus.emit('bookmark:capture_updated', {
        captureId: claimed.id,
        status: 'failed',
        kind: 'capture',
        targetBookmarkId: null,
        canonicalUrl: claimed.canonicalUrl,
        errorCode: llmError.code,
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
    const recovered = options.repository.recoverStaleLeases(options.clock.now());
    if (recovered > 0 && running) {
      triggerBackgroundPump();
    }
    return recovered;
  }

  function pruneExpiredCaptures(): number {
    return pruneExpiredCapturesInDb(options.repository.db, {
      nowMs: options.clock.now(),
      retentionDays,
    }).deletedCount;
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
      sleepAbortController = new AbortController();
      extractAbortController = new AbortController();
      recoverOnStartup();
      triggerBackgroundPump();
      pollTimer = setInterval(() => {
        triggerBackgroundPump();
      }, pollIntervalMs);
      if (staleLeaseSweepIntervalMs > 0) {
        staleSweepTimer = setInterval(() => {
          sweepStaleLeases();
        }, staleLeaseSweepIntervalMs);
      }
    },
    async stop(forceAbortSignal?: AbortSignal) {
      running = false;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (staleSweepTimer) {
        clearInterval(staleSweepTimer);
        staleSweepTimer = null;
      }
      const onForceAbort = () => {
        sleepAbortController?.abort(forceAbortSignal?.reason);
        extractAbortController?.abort(forceAbortSignal?.reason);
      };
      if (forceAbortSignal) {
        if (forceAbortSignal.aborted) {
          onForceAbort();
        } else {
          forceAbortSignal.addEventListener('abort', onForceAbort, { once: true });
        }
      }
      try {
        await Promise.all([...activeSlotPromises.values()]);
      } finally {
        forceAbortSignal?.removeEventListener('abort', onForceAbort);
        sleepAbortController = null;
        extractAbortController = null;
      }
    },
  };
}
