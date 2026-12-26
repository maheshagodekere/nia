import type Database from 'better-sqlite3';
import { Hono } from 'hono';
import type { CaptureRow } from '../../db/schema.js';
import type { NiaDatabase } from '../../db/index.js';
import type { Capability } from '../../shell/capability.js';
import { systemClock, type Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import type { LlmClient } from '../../shell/llm.js';
import {
  createTelegramStatusReplyFactory,
  type TelegramApiClient,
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
import { createBookmarkSummarizer } from './summarizer.js';
import {
  extractUrlsAndNoteFromMessage,
  formatBookmarkCardHtml,
  formatCaptureStageText,
} from './telegram-format.js';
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
  readonly clock?: Clock;
  readonly extractionPorts?: Partial<ExtractionPorts>;
  readonly platformAdapters?: Partial<Record<BookmarkPlatform, PlatformExtractorAdapter>>;
  readonly dashboardBaseUrl?: string;
  readonly autoStartWorker?: boolean;
  readonly sleep?: SleepFn;
  readonly random?: RandomFn;
}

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
  const extractor = createUrlExtractor(extractionPorts, {
    platformAdapters: deps.platformAdapters,
  });
  const summarizer = createBookmarkSummarizer({ llm: deps.llm });
  const statusReplies = deps.telegram
    ? createTelegramStatusReplyFactory(deps.telegram)
    : undefined;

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
        return intake.urls.length > 0;
      },
      async handleMessage(update, ctx) {
        const message = update.message;
        if (!message || !ctx) return;

        const intake = extractUrlsAndNoteFromMessage(message);
        if (intake.urls.length === 0) return;

        const nowMs = clock.now();
        const forwardOriginJson = message.forward_origin
          ? JSON.stringify(message.forward_origin)
          : null;

        type IntakeDecision =
          | { readonly kind: 'enqueued'; readonly captureId: number; readonly domain: string }
          | { readonly kind: 'already_saved'; readonly bookmarkId: number; readonly noteAdded: boolean }
          | { readonly kind: 'already_queued'; readonly domain: string };

        // Atomic commit: enqueue Captures + advance shell_state['telegram.last_update_id']
        // in ONE SQLite BEGIN IMMEDIATE transaction (ADR-0007).
        const decisions = ctx.commitUpdateAtomically(() => {
          const results: IntakeDecision[] = [];

          for (const urlItem of intake.urls) {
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

            const inFlight = repository.findActiveCaptureByCanonicalUrl(urlItem.canonicalUrl);
            if (inFlight) {
              results.push({ kind: 'already_queued', domain: urlItem.domain });
              continue;
            }

            // Re-forwarding a previously failed URL merges any new userNote and resets to queued (ADR-0007)
            const failed = repository.findFailedCaptureByCanonicalUrl(urlItem.canonicalUrl);
            if (failed) {
              const retried = repository.retryFailedCapture(failed.id, nowMs, intake.userNote);
              if (retried) {
                results.push({
                  kind: 'enqueued',
                  captureId: retried.id,
                  domain: urlItem.domain,
                });
                continue;
              }
            }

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
            });
          }

          return results;
        });

        const total = decisions.length;
        for (let i = 0; i < decisions.length; i++) {
          const decision = decisions[i]!;
          const index = i + 1;

          if (decision.kind === 'enqueued') {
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
            repository.setCaptureStatusMessageId(decision.captureId, handle.messageId, clock.now());
            deps.eventBus.emit('bookmark:capture_updated', {
              captureId: decision.captureId,
              status: 'queued',
            });
          } else if (decision.kind === 'already_saved') {
            const saved = repository.getBookmarkById(decision.bookmarkId);
            if (saved) {
              const card = formatBookmarkCardHtml(saved, {
                dashboardBaseUrl: deps.dashboardBaseUrl,
                headerPrefix: decision.noteAdded
                  ? 'Already saved · added your note'
                  : 'Already saved',
              });
              await ctx.telegram.sendMessage({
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
            await ctx.telegram.sendMessage({
              chat_id: message.chat.id,
              text: `Already queued (${decision.domain})`,
              link_preview_options: { is_disabled: true },
              reply_parameters: {
                message_id: message.message_id,
                allow_sending_without_reply: true,
              },
            });
          }
        }

        if (deps.autoStartWorker !== false) {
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
    async stop() {
      housekeeper.stop();
      await worker.stop();
      if (ownedPlaywright) {
        await ownedPlaywright.close();
      }
    },
    getStatus() {
      const counts = repository.getCounts();
      return {
        ok: true,
        summary: `${counts.bookmarkCount} Bookmarks, ${counts.queuedCaptures} active Captures, ${counts.failedCaptures} failed`,
        metrics: counts,
      };
    },
  };
}
