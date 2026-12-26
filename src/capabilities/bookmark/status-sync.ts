import type { CaptureRow } from '../../db/schema.js';
import type { TelegramStatusReplyHandle } from '../../shell/telegram.js';
import type { BookmarkRepository } from './repository.js';
import {
  formatAlreadySavedHeader,
  formatBookmarkCardHtml,
  formatCaptureStageText,
  formatFailedCaptureCardHtml,
} from './telegram-format.js';

/**
 * Reconciles a newly opened Telegram status bubble if a background Capture worker already
 * transitioned or finalized the Capture while `openStatusReply()` was waiting on the pacer.
 *
 * Linearized with SQLite `BEGIN IMMEDIATE` via `setCaptureStatusMessageId()` returning the
 * post-update Capture row:
 * - If non-terminal (`extracting`/`summarizing`): immediately push the current stage text.
 * - If terminal (`completed`/`failed`/`dismissed`): the worker saw `telegramStatusMessageId === null`
 *   and skipped editing, so this call owns editing the bubble to its final card.
 */
export async function reconcileStatusReplyAfterOpen(params: {
  readonly capture: CaptureRow | null;
  readonly handle: TelegramStatusReplyHandle;
  readonly repository: BookmarkRepository;
  readonly domain?: string;
  readonly dashboardBaseUrl?: string;
}): Promise<void> {
  const { capture, handle, repository, domain, dashboardBaseUrl } = params;
  if (!capture || capture.status === 'queued') {
    return;
  }

  if (capture.status === 'extracting' || capture.status === 'summarizing') {
    await handle.update(formatCaptureStageText(capture.status, { domain }));
    return;
  }

  if (capture.status === 'dismissed') {
    await handle.finish('Re-extract dismissed: Bookmark was deleted.');
    return;
  }

  if (capture.status === 'failed') {
    const card = formatFailedCaptureCardHtml({
      captureId: capture.id,
      domain,
      errorCode: capture.errorCode ?? 'llm_unavailable',
      errorMessage: capture.errorMessage ?? 'LLM summarization failed. Tap Retry LLM to try again.',
    });
    await handle.finish(card.html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: card.replyMarkup,
    });
    return;
  }

  if (capture.status === 'completed') {
    const bookmark =
      capture.targetBookmarkId !== null
        ? repository.getBookmarkById(capture.targetBookmarkId)
        : repository.findBookmarkByCanonicalUrl(capture.canonicalUrl);
    if (!bookmark) return;

    let headerPrefix: string | undefined;
    if (capture.kind === 'reextract') {
      const upgraded =
        capture.completedAt !== null && bookmark.updatedAt === capture.completedAt;
      headerPrefix = upgraded ? 'Re-extracted & upgraded' : 'Re-extract · no improvement';
    } else if (capture.completedAt !== null && bookmark.createdAt < capture.createdAt) {
      const noteAdded = bookmark.updatedAt === capture.completedAt;
      headerPrefix = formatAlreadySavedHeader(bookmark.createdAt, noteAdded);
    }

    const card = formatBookmarkCardHtml(bookmark, {
      dashboardBaseUrl,
      headerPrefix,
    });
    await handle.finish(card.html, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: card.replyMarkup,
    });
  }
}
