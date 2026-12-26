import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import type { CaptureRow } from '../../db/schema.js';
import type { NiaDatabase } from '../../db/index.js';
import type { Capability, CapabilityOpsAlert } from '../../shell/capability.js';
import { systemClock, type Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import type { LlmClient } from '../../shell/llm.js';
import {
  createTelegramStatusReplyFactory,
  type TelegramApiClient,
  type TelegramStatusReplyFactory,
} from '../../shell/telegram.js';
import {
  createUrlExtractor,
  type ExtractionPorts,
  type PlatformExtractorAdapter,
} from './extractor.js';
import type { BookmarkPlatform } from './completeness.js';
import { createCaptureHousekeeper } from './housekeeping.js';
import { createLazyPlaywrightManager } from './playwright.js';
import { createBookmarkRepository, type BookmarkRepository } from './repository.js';
import { createBookmarkRouter } from './router.js';
import { reconcileStatusReplyAfterOpen } from './status-sync.js';
import { createBookmarkSummarizer } from './summarizer.js';
import {
  extractUrlsAndNoteFromMessage,
  formatAlreadySavedHeader,
  formatBookmarkCardHtml,
  formatCaptureStageText,
  MAX_URLS_PER_MESSAGE,
  parseBareTagShortcut,
} from './telegram-format.js';
import { createBookmarkTelegramRecall } from './telegram-recall.js';
import {
  createCaptureWorker,
  type CaptureWorker,
  type RandomFn,
  type SleepFn,
} from './worker.js';

export interface BookmarkCapabilityDeps {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  readonly llm: LlmClient;
  readonly eventBus: ShellEventBus;
  readonly telegram?: TelegramApiClient;
  readonly statusReplies?: TelegramStatusReplyFactory;
  readonly clock?: Clock;
  readonly extractionPorts?: Partial<ExtractionPorts>;
  readonly platformAdapters?: Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>>;
  readonly dashboardBaseUrl?: string;
  readonly autoStartWorker?: boolean;
  readonly sleep?: SleepFn;
  readonly random?: RandomFn;
  readonly onOpsAlert?: (alert: CapabilityOpsAlert) => void;
}

export const YTDLP_CONSECUTIVE_FAILURE_ALERT_THRESHOLD = 3;

export interface BookmarkCapabilityInstance extends Capability {
  readonly repository?: BookmarkRepository;
  readonly worker?: CaptureWorker;
  retryFailedCapture?(captureId: number): CaptureRow | null;
  dismissFailedCapture?(captureId: number): CaptureRow | null;
}

export function createBookmarkCapability(
  deps?: BookmarkCapabilityDeps,
): BookmarkCapabilityInstance {
  if (!deps) {
    return {
      metadata: {
        id: 'bookmarks',
        name: 'Bookmarks',
        description: 'Capture URLs into concise summaries and normalized Tags for recall.',
        routePath: '/bookmarks',
      },
      telegram: {
        commands: [
          { command: 'tags', description: 'Browse saved Tags' },
          { command: 'tag', description: 'List Bookmarks for a Tag' },
          { command: 'recent', description: 'Show recent Bookmarks' },
          { command: 'find', description: 'Search saved Bookmarks' },
        ],
        callbackPrefix: 'bm:',
        match: () => false,
      },
      router: new Hono(),
    };
  }

  const clock = deps.clock ?? systemClock;
  const repository = createBookmarkRepository(deps.db, deps.sqlite);
  const ownedPlaywright = deps.extractionPorts?.fetchWithBrowser
    ? null
    : createLazyPlaywrightManager({
        clock,
        dnsLookup: deps.extractionPorts?.dnsLookup,
      });
  const extractionPorts: Partial<ExtractionPorts> = {
    ...(deps.extractionPorts ?? {}),
    fetchWithBrowser:
      deps.extractionPorts?.fetchWithBrowser ?? ownedPlaywright?.fetchHtml,
  };
  let consecutiveYtDlpFailures = 0;
  let lastYtDlpError: string | null = null;

  const extractor = createUrlExtractor(extractionPorts, {
    platformAdapters: deps.platformAdapters,
    onYtDlpResult(result) {
      if (result.ok) {
        consecutiveYtDlpFailures = 0;
        lastYtDlpError = null;
      } else {
        consecutiveYtDlpFailures += 1;
        lastYtDlpError = result.error ?? 'yt-dlp failed';
        if (consecutiveYtDlpFailures >= YTDLP_CONSECUTIVE_FAILURE_ALERT_THRESHOLD) {
          deps.onOpsAlert?.({
            key: 'yt_dlp_consecutive_failures',
            severity: 'warning',
            title: 'yt-dlp extraction failures',
            message: `yt-dlp failed ${consecutiveYtDlpFailures} consecutive times (${lastYtDlpError.slice(0, 160)})`,
          });
        }
      }
    },
  });
  const summarizer = createBookmarkSummarizer({ llm: deps.llm });
  const statusReplies =
    deps.statusReplies ??
    (deps.telegram ? createTelegramStatusReplyFactory(deps.telegram) : undefined);

  const worker = createCaptureWorker({
    repository,
    extractor,
    summarizer,
    eventBus: deps.eventBus,
    statusReplies,
    clock,
    dashboardBaseUrl: deps.dashboardBaseUrl,
    sleep: deps.sleep,
    random: deps.random,
  });

  const recall = createBookmarkTelegramRecall({
    db: deps.db,
    sqlite: deps.sqlite,
    repository,
    worker,
    eventBus: deps.eventBus,
    clock,
    dashboardBaseUrl: deps.dashboardBaseUrl,
    autoStartWorker: deps.autoStartWorker,
  });

  const housekeeper = createCaptureHousekeeper({
    db: deps.db,
    clock,
  });

  const router = createBookmarkRouter({
    repository,
    eventBus: deps.eventBus,
    clock,
    onWakeWorker: () => {
      if (deps.autoStartWorker !== false) {
        worker.notify();
      }
    },
  });

  return {
    metadata: {
      id: 'bookmarks',
      name: 'Bookmarks',
      description: 'Capture URLs into concise summaries and normalized Tags for recall.',
      routePath: '/bookmarks',
    },
    repository,
    worker,
    router,
    telegram: {
      commands: [
        { command: 'tags', description: 'Browse saved Tags' },
        { command: 'tag', description: 'List Bookmarks for a Tag' },
        { command: 'recent', description: 'Show recent Bookmarks' },
        { command: 'find', description: 'Search saved Bookmarks' },
      ],
      callbackPrefix: 'bm:',
      match(update) {
        if (!update.message) return false;
        const intake = extractUrlsAndNoteFromMessage(update.message);
        if (intake.urls.length > 0) return true;
        return parseBareTagShortcut(update.message.text) !== null;
      },
      async handleCommand(command, args, update, ctx) {
        if (!ctx) return;
        await recall.handleCommand(command, args, update, ctx);
      },
      async handleCallback(callbackData, update, ctx) {
        if (!ctx) return;
        await recall.handleCallback(callbackData, update, ctx);
      },
      async handleMessage(update, ctx) {
        const message = update.message;
        if (!message || !ctx) return;

        const intake = extractUrlsAndNoteFromMessage(message);
        if (intake.urls.length === 0) {
          const bareTag = parseBareTagShortcut(message.text);
          if (bareTag) {
            await recall.handleBareTagShortcut(bareTag, update, ctx);
          }
          return;
        }

        const nowMs = clock.now();
        const forwardOriginJson = message.forward_origin
          ? JSON.stringify(message.forward_origin)
          : null;

        type IntakeDecision =
          | {
              readonly kind: 'enqueued';
              readonly captureId: number;
              readonly domain: string;
              readonly canonicalUrl: string;
            }
          | {
              readonly kind: 'replayed';
              readonly captureId: number;
              readonly needsStatusReply: boolean;
              readonly domain: string;
            }
          | { readonly kind: 'already_saved'; readonly bookmarkId: number; readonly noteAdded: boolean }
          | { readonly kind: 'already_queued'; readonly domain: string; readonly noteAdded: boolean };

        // Atomic commit: enqueue Captures + advance shell_state['telegram.last_update_id']
        // in ONE SQLite BEGIN IMMEDIATE transaction (ADR-0007).
        const decisions = ctx.commitUpdateAtomically(() => {
          const results: IntakeDecision[] = [];

          for (const urlItem of intake.urls) {
            // 1. Crash-replay idempotency: (telegram_chat_id, telegram_message_id, canonical_url)
            const replayed = repository.findCaptureByReplayKey(
              message.chat.id,
              message.message_id,
              urlItem.canonicalUrl,
            );
            if (replayed) {
              const isStillActive =
                replayed.status === 'queued' ||
                replayed.status === 'extracting' ||
                replayed.status === 'summarizing';
              results.push({
                kind: 'replayed',
                captureId: replayed.id,
                needsStatusReply: isStillActive && replayed.telegramStatusMessageId === null,
                domain: urlItem.domain,
              });
              continue;
            }

            // 2. Existing saved Bookmark -> immediate recall (+ distinct userNote append)
            const existingBookmark = repository.findBookmarkByCanonicalUrl(urlItem.canonicalUrl);
            if (existingBookmark) {
              if (intake.userNote) {
                const { added } = repository.appendUserNote(
                  existingBookmark.id,
                  intake.userNote,
                  nowMs,
                );
                results.push({
                  kind: 'already_saved',
                  bookmarkId: existingBookmark.id,
                  noteAdded: added,
                });
              } else {
                results.push({
                  kind: 'already_saved',
                  bookmarkId: existingBookmark.id,
                  noteAdded: false,
                });
              }
              continue;
            }

            // 3. Active in-flight Capture -> Already queued (+ merge new userNote)
            const inFlight = repository.findActiveCaptureByCanonicalUrl(urlItem.canonicalUrl);
            if (inFlight) {
              const { added } = repository.mergeActiveCaptureUserNote(
                inFlight.id,
                intake.userNote,
                nowMs,
              );
              results.push({
                kind: 'already_queued',
                domain: urlItem.domain,
                noteAdded: added,
              });
              continue;
            }

            // 4. Existing failed Capture -> merge userNote and reset that row to queued (ADR-0007)
            const failed = repository.findFailedCaptureByCanonicalUrl(urlItem.canonicalUrl);
            if (failed) {
              const reset = repository.requeueFailedCapture(failed.id, {
                additionalUserNote: intake.userNote,
                telegramChatId: message.chat.id,
                telegramMessageId: message.message_id,
                telegramStatusMessageId: null,
                nowMs,
              });
              if (reset) {
                results.push({
                  kind: 'enqueued',
                  captureId: reset.id,
                  domain: urlItem.domain,
                  canonicalUrl: reset.canonicalUrl,
                });
                continue;
              }
            }

            // 5. Fresh Capture
            const created = repository.enqueueCapture({
              kind: 'capture',
              telegramChatId: message.chat.id,
              telegramMessageId: message.message_id,
              forwardOriginJson,
              rawUrl: urlItem.rawUrl,
              canonicalUrl: urlItem.canonicalUrl,
              userNote: intake.userNote,
              nowMs,
            });
            results.push({
              kind: 'enqueued',
              captureId: created.id,
              domain: urlItem.domain,
              canonicalUrl: created.canonicalUrl,
            });
          }

          return results;
        });

        const total = decisions.length;
        const cardTelegram = ctx.finalCardTelegram ?? ctx.telegram;
        let hasNewQueuedWork = false;

        for (let i = 0; i < decisions.length; i++) {
          const decision = decisions[i]!;
          const index = i + 1;

          if (decision.kind === 'replayed') {
            if (decision.needsStatusReply) {
              const replyText = formatCaptureStageText('queued', {
                index,
                total,
                domain: decision.domain,
              });
              const handle = await ctx.statusReplies.openStatusReply(
                message.chat.id,
                message.message_id,
                replyText,
              );
              const updatedCapture = repository.setCaptureStatusMessageId(
                decision.captureId,
                handle.messageId,
                clock.now(),
              );
              await reconcileStatusReplyAfterOpen({
                capture: updatedCapture,
                handle,
                repository,
                domain: decision.domain,
                dashboardBaseUrl: deps.dashboardBaseUrl,
              });
            }
            continue;
          }

          if (decision.kind === 'enqueued') {
            hasNewQueuedWork = true;
            const replyText = formatCaptureStageText('queued', {
              index,
              total,
              domain: decision.domain,
            });
            const handle = await ctx.statusReplies.openStatusReply(
              message.chat.id,
              message.message_id,
              replyText,
            );
            const updatedCapture = repository.setCaptureStatusMessageId(
              decision.captureId,
              handle.messageId,
              clock.now(),
            );
            await reconcileStatusReplyAfterOpen({
              capture: updatedCapture,
              handle,
              repository,
              domain: decision.domain,
              dashboardBaseUrl: deps.dashboardBaseUrl,
            });
            deps.eventBus.emit('bookmark:capture_updated', {
              captureId: decision.captureId,
              status: updatedCapture?.status ?? 'queued',
              kind: 'capture',
              targetBookmarkId: updatedCapture?.targetBookmarkId ?? null,
              canonicalUrl: decision.canonicalUrl,
            });
          } else if (decision.kind === 'already_saved') {
            const saved = repository.getBookmarkById(decision.bookmarkId);
            if (saved) {
              if (decision.noteAdded) {
                deps.eventBus.emit('bookmark:updated', {
                  bookmark: saved,
                });
              }
              const card = formatBookmarkCardHtml(saved, {
                dashboardBaseUrl: deps.dashboardBaseUrl,
                headerPrefix: formatAlreadySavedHeader(saved.createdAt, decision.noteAdded),
              });
              await cardTelegram.sendMessage({
                chat_id: message.chat.id,
                text: card.html,
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                reply_parameters: {
                  message_id: message.message_id,
                  allow_sending_without_reply: true,
                },
                reply_markup: card.replyMarkup,
              });
            }
          } else if (decision.kind === 'already_queued') {
            const queuedText = decision.noteAdded
              ? `Already queued · added your note (${decision.domain})`
              : `Already queued (${decision.domain})`;
            await cardTelegram.sendMessage({
              chat_id: message.chat.id,
              text: queuedText,
              link_preview_options: { is_disabled: true },
              reply_parameters: {
                message_id: message.message_id,
                allow_sending_without_reply: true,
              },
            });
          }
        }

        if (intake.overflowCount > 0) {
          const plural = intake.overflowCount === 1 ? '' : 's';
          await ctx.telegram.sendMessage({
            chat_id: message.chat.id,
            text: `Skipped ${intake.overflowCount} additional URL${plural} (limit: ${MAX_URLS_PER_MESSAGE} unique URLs per message).`,
            link_preview_options: { is_disabled: true },
            reply_parameters: {
              message_id: message.message_id,
              allow_sending_without_reply: true,
            },
          });
        }

        if (hasNewQueuedWork && deps.autoStartWorker !== false) {
          worker.notify();
        }
      },
    },
    retryFailedCapture(captureId: number): CaptureRow | null {
      const updated = repository.retryFailedCapture(captureId, clock.now());
      if (!updated) return null;
      deps.eventBus.emit('bookmark:capture_updated', {
        captureId: updated.id,
        status: 'queued',
        kind: updated.kind,
        targetBookmarkId: updated.targetBookmarkId,
        canonicalUrl: updated.canonicalUrl,
      });
      if (deps.autoStartWorker !== false) {
        worker.notify();
      }
      return updated;
    },
    dismissFailedCapture(captureId: number): CaptureRow | null {
      const updated = repository.dismissFailedCapture(captureId, clock.now());
      if (!updated) return null;
      deps.eventBus.emit('bookmark:capture_updated', {
        captureId: updated.id,
        status: 'dismissed',
        kind: updated.kind,
        targetBookmarkId: updated.targetBookmarkId,
        canonicalUrl: updated.canonicalUrl,
      });
      return updated;
    },
    start() {
      repository.recoverInterruptedCaptures(clock.now());
      housekeeper.start();
      if (deps.autoStartWorker !== false) {
        worker.start();
      }
    },
    async stop(forceAbortSignal?: AbortSignal) {
      housekeeper.stop();
      const onForceAbort = () => {
        if (ownedPlaywright) {
          void ownedPlaywright.close();
        }
      };
      forceAbortSignal?.addEventListener('abort', onForceAbort, { once: true });
      try {
        await worker.stop(forceAbortSignal);
      } finally {
        forceAbortSignal?.removeEventListener('abort', onForceAbort);
        if (ownedPlaywright) {
          await ownedPlaywright.close();
        }
      }
    },
    getStatus() {
      const metrics = repository.getStatusMetrics();
      const alerts: CapabilityOpsAlert[] = [];
      if (consecutiveYtDlpFailures >= YTDLP_CONSECUTIVE_FAILURE_ALERT_THRESHOLD) {
        alerts.push({
          key: 'yt_dlp_consecutive_failures',
          severity: 'warning',
          title: 'yt-dlp extraction failures',
          message: `yt-dlp failed ${consecutiveYtDlpFailures} consecutive times${
            lastYtDlpError ? ` (${lastYtDlpError.slice(0, 160)})` : ''
          }`,
        });
      }

      const active = metrics.queuedCaptures;
      const summaryParts = [
        `${metrics.totalBookmarks} Bookmarks`,
        `${active} active Captures`,
        `${metrics.captures.failed} failed`,
      ];

      const detailLines: string[] = [
        `Captures: ${metrics.captures.queued} queued · ${metrics.captures.extracting} extracting · ${metrics.captures.summarizing} summarizing · ${metrics.captures.failed} failed`,
      ];
      if (metrics.lastLlmError?.code) {
        detailLines.push(
          `Last LLM error: ${metrics.lastLlmError.code} — ${metrics.lastLlmError.message.slice(0, 120)}`,
        );
      }

      return {
        ok: alerts.length === 0,
        summary: summaryParts.join(', '),
        detailLines,
        metrics: {
          ...metrics,
          consecutiveYtDlpFailures,
          lastYtDlpError,
        },
        ...(alerts.length > 0 ? { alerts } : {}),
      };
    },
  };
}
