import type Database from 'better-sqlite3';
import { desc, eq, sql } from 'drizzle-orm';
import type { NiaDatabase } from '../../db/index.js';
import { bookmarks, bookmarkTags, tags } from '../../db/schema.js';
import type { Clock } from '../../shell/clock.js';
import type { ShellEventBus } from '../../shell/events.js';
import {
  isTelegramNotModifiedError,
  type TelegramDispatchContext,
  type TelegramInlineKeyboardButton,
  type TelegramInlineKeyboardMarkup,
  type TelegramUpdate,
} from '../../shell/telegram.js';
import { compileFts5Query } from './fts-query.js';
import type { CaptureStatus } from './completeness.js';
import type { BookmarkDto, BookmarkRepository } from './repository.js';
import { reconcileStatusReplyAfterOpen } from './status-sync.js';
import { normalizeTag } from './tags.js';
import {
  buildDashboardBookmarkUrl,
  escapeHtml,
  formatBookmarkCardHtml,
  formatCaptureStageText,
  MAX_TELEGRAM_CARD_CHARS,
} from './telegram-format.js';
import type { CaptureWorker } from './worker.js';

export const TAGS_PAGE_SIZE = 10;
export const BOOKMARKS_PAGE_SIZE = 5;
export const MAX_CALLBACK_DATA_BYTES = 64;

export interface TagWithCount {
  readonly id: number;
  readonly name: string;
  readonly count: number;
}

export interface PagedResult<T> {
  readonly items: readonly T[];
  readonly page: number;
  readonly totalPages: number;
  readonly totalCount: number;
}

export function assertCallbackData(data: string): string {
  if (Buffer.byteLength(data, 'utf8') > MAX_CALLBACK_DATA_BYTES) {
    throw new Error(`Telegram callback_data exceeds 64 UTF-8 bytes: "${data}"`);
  }
  return data;
}

export { compileFts5Query as compileFtsQuery };

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

class EphemeralSearchStore {
  private readonly entries = new Map<number, string>();
  private nextId = 1;
  private readonly maxEntries: number;

  constructor(maxEntries = 200) {
    this.maxEntries = maxEntries;
  }

  put(query: string): number {
    const id = this.nextId++;
    this.entries.set(id, query);
    if (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    return id;
  }

  get(id: number): string | null {
    return this.entries.get(id) ?? null;
  }
}

export interface BookmarkTelegramRecallDeps {
  readonly db: NiaDatabase;
  readonly sqlite: Database.Database;
  readonly repository: BookmarkRepository;
  readonly worker: CaptureWorker;
  readonly eventBus: ShellEventBus;
  readonly clock: Clock;
  readonly dashboardBaseUrl?: string;
  readonly autoStartWorker?: boolean;
}

export interface BookmarkTelegramRecallHandler {
  handleCommand(
    command: string,
    args: string,
    update: TelegramUpdate,
    ctx: TelegramDispatchContext,
  ): Promise<void>;
  handleBareTagShortcut(
    tagName: string,
    update: TelegramUpdate,
    ctx: TelegramDispatchContext,
  ): Promise<void>;
  handleCallback(
    callbackData: string,
    update: TelegramUpdate,
    ctx: TelegramDispatchContext,
  ): Promise<void>;
}

function clampPage(requestedPage: number, totalPages: number): number {
  const safeTotal = Math.max(1, totalPages);
  if (!Number.isFinite(requestedPage) || requestedPage < 1) return 1;
  return Math.min(Math.floor(requestedPage), safeTotal);
}

function truncateInline(raw: string, maxChars: number): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function createBookmarkTelegramRecall(
  deps: BookmarkTelegramRecallDeps,
): BookmarkTelegramRecallHandler {
  const searchStore = new EphemeralSearchStore();

  function listTagsPaged(requestedPage: number): PagedResult<TagWithCount> {
    const allRows = deps.db
      .select({
        id: tags.id,
        name: tags.name,
        count: sql<number>`COUNT(${bookmarkTags.bookmarkId})`,
      })
      .from(tags)
      .innerJoin(bookmarkTags, eq(tags.id, bookmarkTags.tagId))
      .groupBy(tags.id)
      .orderBy(desc(sql`COUNT(${bookmarkTags.bookmarkId})`), tags.name)
      .all();

    const totalCount = allRows.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / TAGS_PAGE_SIZE));
    const page = clampPage(requestedPage, totalPages);
    const start = (page - 1) * TAGS_PAGE_SIZE;
    const items: TagWithCount[] = allRows.slice(start, start + TAGS_PAGE_SIZE).map((r) => ({
      id: r.id,
      name: r.name,
      count: Number(r.count),
    }));

    return { items, page, totalPages, totalCount };
  }

  function listAllActiveTags(): TagWithCount[] {
    return deps.db
      .select({
        id: tags.id,
        name: tags.name,
        count: sql<number>`COUNT(${bookmarkTags.bookmarkId})`,
      })
      .from(tags)
      .innerJoin(bookmarkTags, eq(tags.id, bookmarkTags.tagId))
      .groupBy(tags.id)
      .orderBy(desc(sql`COUNT(${bookmarkTags.bookmarkId})`), tags.name)
      .all()
      .map((r) => ({ id: r.id, name: r.name, count: Number(r.count) }));
  }

  function findActiveTagByName(rawName: string): TagWithCount | null {
    const cleaned = rawName.trim().replace(/^#+/, '').toLowerCase();
    if (!cleaned) return null;
    const all = listAllActiveTags();
    const exact = all.find((t) => t.name.toLowerCase() === cleaned);
    if (exact) return exact;
    const normalized = normalizeTag(
      cleaned,
      all.map((t) => t.name),
    );
    if (!normalized) return null;
    return all.find((t) => t.name === normalized) ?? null;
  }

  function findClosestActiveTags(rawName: string, limit = 5): TagWithCount[] {
    const needle = rawName.trim().replace(/^#+/, '').toLowerCase();
    if (!needle) return [];
    const all = listAllActiveTags();
    const scored = all
      .map((tag) => {
        const lower = tag.name.toLowerCase();
        const isPrefix = lower.startsWith(needle) || needle.startsWith(lower);
        const isSubstring = lower.includes(needle) || needle.includes(lower);
        const dist = levenshteinDistance(needle, lower);
        const score = (isPrefix ? 0 : isSubstring ? 1 : 2) * 100 + dist;
        return { tag, isPrefix, isSubstring, dist, score };
      })
      .filter((entry) => entry.isPrefix || entry.isSubstring || entry.dist <= Math.max(2, Math.floor(needle.length / 2) + 1))
      .sort((a, b) => a.score - b.score || b.tag.count - a.tag.count || a.tag.name.localeCompare(b.tag.name));

    return scored.slice(0, limit).map((s) => s.tag);
  }

  function fetchBookmarksByIdsPreservingOrder(ids: readonly number[]): BookmarkDto[] {
    if (ids.length === 0) return [];
    const results: BookmarkDto[] = [];
    for (const id of ids) {
      const bm = deps.repository.getBookmarkById(id);
      if (bm) results.push(bm);
    }
    return results;
  }

  function listBookmarksForTag(
    tagId: number,
    requestedPage: number,
  ): { tag: TagWithCount | null; paged: PagedResult<BookmarkDto> } {
    const tagRow = deps.db
      .select({
        id: tags.id,
        name: tags.name,
        count: sql<number>`COUNT(${bookmarkTags.bookmarkId})`,
      })
      .from(tags)
      .innerJoin(bookmarkTags, eq(tags.id, bookmarkTags.tagId))
      .where(eq(tags.id, tagId))
      .groupBy(tags.id)
      .get();

    if (!tagRow) {
      return {
        tag: null,
        paged: { items: [], page: 1, totalPages: 1, totalCount: 0 },
      };
    }

    const totalCount = Number(tagRow.count);
    const totalPages = Math.max(1, Math.ceil(totalCount / BOOKMARKS_PAGE_SIZE));
    const page = clampPage(requestedPage, totalPages);
    const offset = (page - 1) * BOOKMARKS_PAGE_SIZE;

    const idRows = deps.db
      .select({ id: bookmarks.id })
      .from(bookmarks)
      .innerJoin(bookmarkTags, eq(bookmarks.id, bookmarkTags.bookmarkId))
      .where(eq(bookmarkTags.tagId, tagId))
      .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
      .limit(BOOKMARKS_PAGE_SIZE)
      .offset(offset)
      .all();

    return {
      tag: { id: tagRow.id, name: tagRow.name, count: totalCount },
      paged: {
        items: fetchBookmarksByIdsPreservingOrder(idRows.map((r) => r.id)),
        page,
        totalPages,
        totalCount,
      },
    };
  }

  function listRecentPaged(requestedPage: number): PagedResult<BookmarkDto> {
    const countRow = deps.db
      .select({ count: sql<number>`COUNT(*)` })
      .from(bookmarks)
      .get();
    const totalCount = Number(countRow?.count ?? 0);
    const totalPages = Math.max(1, Math.ceil(totalCount / BOOKMARKS_PAGE_SIZE));
    const page = clampPage(requestedPage, totalPages);
    const offset = (page - 1) * BOOKMARKS_PAGE_SIZE;

    const idRows = deps.db
      .select({ id: bookmarks.id })
      .from(bookmarks)
      .orderBy(desc(bookmarks.createdAt), desc(bookmarks.id))
      .limit(BOOKMARKS_PAGE_SIZE)
      .offset(offset)
      .all();

    return {
      items: fetchBookmarksByIdsPreservingOrder(idRows.map((r) => r.id)),
      page,
      totalPages,
      totalCount,
    };
  }

  function searchBookmarksPaged(query: string, requestedPage: number): PagedResult<BookmarkDto> {
    const matchExpr = compileFts5Query(query);
    if (!matchExpr) {
      return { items: [], page: 1, totalPages: 1, totalCount: 0 };
    }

    const countStmt = deps.sqlite.prepare(
      'SELECT COUNT(*) AS count FROM bookmarks_fts WHERE bookmarks_fts MATCH ?',
    );
    const countRow = countStmt.get(matchExpr) as { count: number } | undefined;
    const totalCount = Number(countRow?.count ?? 0);
    if (totalCount === 0) {
      return { items: [], page: 1, totalPages: 1, totalCount: 0 };
    }

    const totalPages = Math.max(1, Math.ceil(totalCount / BOOKMARKS_PAGE_SIZE));
    const page = clampPage(requestedPage, totalPages);
    const offset = (page - 1) * BOOKMARKS_PAGE_SIZE;

    const rowsStmt = deps.sqlite.prepare(`
      SELECT b.id AS id
      FROM bookmarks_fts f
      JOIN bookmarks b ON b.id = f.rowid
      WHERE bookmarks_fts MATCH ?
      ORDER BY bm25(bookmarks_fts, 5.0, 2.0, 2.0, 1.5, 1.0, 4.0) ASC, b.created_at DESC, b.id DESC
      LIMIT ? OFFSET ?
    `);
    const idRows = rowsStmt.all(matchExpr, BOOKMARKS_PAGE_SIZE, offset) as Array<{ id: number }>;

    return {
      items: fetchBookmarksByIdsPreservingOrder(idRows.map((r) => r.id)),
      page,
      totalPages,
      totalCount,
    };
  }

  function buildPaginationRow(
    page: number,
    totalPages: number,
    pageCallback: (targetPage: number) => string,
  ): TelegramInlineKeyboardButton[] | null {
    if (totalPages <= 1) return null;
    const row: TelegramInlineKeyboardButton[] = [];
    if (page > 1) {
      row.push({ text: '← Prev', callback_data: assertCallbackData(pageCallback(page - 1)) });
    }
    row.push({ text: `${page}/${totalPages}`, callback_data: assertCallbackData('bm:noop') });
    if (page < totalPages) {
      row.push({ text: 'Next →', callback_data: assertCallbackData(pageCallback(page + 1)) });
    }
    return row;
  }

  function renderTagsListView(page: number): {
    readonly html: string;
    readonly replyMarkup?: TelegramInlineKeyboardMarkup;
  } {
    const paged = listTagsPaged(page);
    if (paged.totalCount === 0) {
      return {
        html: 'No saved Tags yet. Send any http(s) URL to save your first Bookmark.',
      };
    }

    const lines = [
      `<b>Tags</b> (${paged.totalCount} total · page ${paged.page}/${paged.totalPages})`,
      '',
      ...paged.items.map(
        (tag) => `• <b>#${escapeHtml(tag.name)}</b> (${tag.count})`,
      ),
    ];

    const rows: TelegramInlineKeyboardButton[][] = [];
    for (let i = 0; i < paged.items.length; i += 2) {
      const pair = paged.items.slice(i, i + 2);
      rows.push(
        pair.map((tag) => ({
          text: `#${tag.name} (${tag.count})`,
          callback_data: assertCallbackData(`bm:tb:${tag.id}:1`),
        })),
      );
    }

    const paginationRow = buildPaginationRow(
      paged.page,
      paged.totalPages,
      (p) => `bm:tl:${p}`,
    );
    if (paginationRow) {
      rows.push(paginationRow);
    }

    const dashboardUrl = buildDashboardBookmarkUrl(deps.dashboardBaseUrl);
    if (dashboardUrl) {
      rows.push([{ text: 'Open in Dashboard', url: dashboardUrl }]);
    }

    return {
      html: lines.join('\n').slice(0, MAX_TELEGRAM_CARD_CHARS),
      replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : undefined,
    };
  }

  function renderBookmarkListView(options: {
    readonly heading: string;
    readonly emptyText: string;
    readonly paged: PagedResult<BookmarkDto>;
    readonly backToken: string;
    readonly pageCallback: (targetPage: number) => string;
    readonly includeAllTagsButton?: boolean;
  }): {
    readonly html: string;
    readonly replyMarkup?: TelegramInlineKeyboardMarkup;
  } {
    if (options.paged.totalCount === 0) {
      const rows: TelegramInlineKeyboardButton[][] = [];
      if (options.includeAllTagsButton) {
        rows.push([{ text: '← All Tags', callback_data: assertCallbackData('bm:tl:1') }]);
      }
      return {
        html: options.emptyText,
        replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : undefined,
      };
    }

    const header = `<b>${escapeHtml(truncateInline(options.heading, 120))}</b> (${options.paged.totalCount} · page ${options.paged.page}/${options.paged.totalPages})`;
    const entryLines = options.paged.items.map((bm, idx) => {
      const num = idx + 1;
      const badge =
        bm.completeness === 'partial'
          ? ' [Partial]'
          : bm.completeness === 'metadata_only'
            ? ' [Metadata-Only]'
            : '';
      const titleLink = `<b><a href="${escapeHtml(bm.canonicalUrl)}">${escapeHtml(truncateInline(bm.title, 90))}</a></b>`;
      const snippet = truncateInline(bm.summary, 140);
      const tagStr = bm.tags.length > 0 ? ` · ${bm.tags.map((t) => `#${escapeHtml(t.name)}`).join(' ')}` : '';
      return `${num}. ${titleLink}${escapeHtml(badge)}\n   <i>${escapeHtml(bm.domain)}</i>${tagStr}\n   ${escapeHtml(snippet)}`;
    });

    // Assemble entries without ever slicing inside an HTML tag
    let html = header;
    for (const entry of entryLines) {
      if (html.length + 2 + entry.length <= MAX_TELEGRAM_CARD_CHARS) {
        html += `\n\n${entry}`;
      }
    }

    const rows: TelegramInlineKeyboardButton[][] = [];

    // Numbered drill-down buttons 1–5
    const numberButtons: TelegramInlineKeyboardButton[] = options.paged.items.map((bm, idx) => ({
      text: String(idx + 1),
      callback_data: assertCallbackData(`bm:d:${bm.id}:${options.backToken}`),
    }));
    if (numberButtons.length > 0) {
      rows.push(numberButtons);
    }

    // Pagination row
    const paginationRow = buildPaginationRow(
      options.paged.page,
      options.paged.totalPages,
      options.pageCallback,
    );
    if (paginationRow) {
      rows.push(paginationRow);
    }

    // Navigation / Dashboard row
    const navRow: TelegramInlineKeyboardButton[] = [];
    if (options.includeAllTagsButton) {
      navRow.push({ text: '← All Tags', callback_data: assertCallbackData('bm:tl:1') });
    }
    const dashboardUrl = buildDashboardBookmarkUrl(deps.dashboardBaseUrl);
    if (dashboardUrl) {
      navRow.push({ text: 'Open in Dashboard', url: dashboardUrl });
    }
    if (navRow.length > 0) {
      rows.push(navRow);
    }

    return {
      html,
      replyMarkup: rows.length > 0 ? { inline_keyboard: rows } : undefined,
    };
  }

  async function sendHtmlReply(
    chatId: number,
    html: string,
    replyMarkup: TelegramInlineKeyboardMarkup | undefined,
    ctx: TelegramDispatchContext,
  ): Promise<void> {
    await ctx.telegram.sendMessage({
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: replyMarkup,
    });
  }

  async function editHtmlInPlace(
    chatId: number,
    messageId: number,
    html: string,
    replyMarkup: TelegramInlineKeyboardMarkup | undefined,
    ctx: TelegramDispatchContext,
  ): Promise<void> {
    await ctx.telegram.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: replyMarkup,
    });
  }

  async function showTagByName(
    rawName: string,
    chatId: number,
    ctx: TelegramDispatchContext,
  ): Promise<void> {
    const cleaned = rawName.trim().replace(/^#+/, '');
    if (!cleaned) {
      await ctx.telegram.sendMessage({
        chat_id: chatId,
        text: 'Usage: /tag <name> — or send /tags to browse all saved Tags.',
        link_preview_options: { is_disabled: true },
      });
      return;
    }

    const found = findActiveTagByName(cleaned);
    if (!found) {
      const suggestions = findClosestActiveTags(cleaned, 5);
      const rows: TelegramInlineKeyboardButton[][] = [];
      for (let i = 0; i < suggestions.length; i += 2) {
        rows.push(
          suggestions.slice(i, i + 2).map((tag) => ({
            text: `#${tag.name} (${tag.count})`,
            callback_data: assertCallbackData(`bm:tb:${tag.id}:1`),
          })),
        );
      }
      rows.push([{ text: '← All Tags', callback_data: assertCallbackData('bm:tl:1') }]);

      const text =
        suggestions.length > 0
          ? `No Tag matching <b>#${escapeHtml(cleaned)}</b>. Closest matches:`
          : `No Tag matching <b>#${escapeHtml(cleaned)}</b>.`;

      await sendHtmlReply(chatId, text, { inline_keyboard: rows }, ctx);
      return;
    }

    const { tag, paged } = listBookmarksForTag(found.id, 1);
    const view = renderBookmarkListView({
      heading: `#${tag?.name ?? found.name}`,
      emptyText: `No Bookmarks tagged #${escapeHtml(found.name)}.`,
      paged,
      backToken: `tb:${found.id}:${paged.page}`,
      pageCallback: (p) => `bm:tb:${found.id}:${p}`,
      includeAllTagsButton: true,
    });
    await sendHtmlReply(chatId, view.html, view.replyMarkup, ctx);
  }

  return {
    async handleCommand(command, args, update, ctx) {
      const chatId = update.message?.chat.id;
      if (chatId === undefined) return;

      if (command === 'tags') {
        const view = renderTagsListView(1);
        await sendHtmlReply(chatId, view.html, view.replyMarkup, ctx);
        return;
      }

      if (command === 'tag') {
        await showTagByName(args, chatId, ctx);
        return;
      }

      if (command === 'recent') {
        const paged = listRecentPaged(1);
        const view = renderBookmarkListView({
          heading: 'Recent Bookmarks',
          emptyText: 'No Bookmarks saved yet. Send any http(s) URL to save one.',
          paged,
          backToken: `br:${paged.page}`,
          pageCallback: (p) => `bm:br:${p}`,
        });
        await sendHtmlReply(chatId, view.html, view.replyMarkup, ctx);
        return;
      }

      if (command === 'find') {
        const query = args.trim();
        if (!query) {
          await ctx.telegram.sendMessage({
            chat_id: chatId,
            text: 'Usage: /find <query> — search Bookmarks by title, summary, note, domain, or Tag.',
            link_preview_options: { is_disabled: true },
          });
          return;
        }
        const paged = searchBookmarksPaged(query, 1);
        if (paged.totalCount === 0) {
          await sendHtmlReply(
            chatId,
            `No Bookmarks matching <b>${escapeHtml(query)}</b>.`,
            undefined,
            ctx,
          );
          return;
        }
        const sid = searchStore.put(query);
        const view = renderBookmarkListView({
          heading: `Search: ${query}`,
          emptyText: `No Bookmarks matching "${escapeHtml(query)}".`,
          paged,
          backToken: `fs:${sid}:${paged.page}`,
          pageCallback: (p) => `bm:fs:${sid}:${p}`,
        });
        await sendHtmlReply(chatId, view.html, view.replyMarkup, ctx);
      }
    },

    async handleBareTagShortcut(tagName, update, ctx) {
      const chatId = update.message?.chat.id;
      if (chatId === undefined) return;
      await showTagByName(tagName, chatId, ctx);
    },

    async handleCallback(callbackData, update, ctx) {
      const query = update.callback_query;
      if (!query) return;

      const chatId = query.message?.chat.id;
      const messageId = query.message?.message_id;

      // bm:noop -> immediate ack, zero edits
      if (callbackData === 'bm:noop') {
        await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
        return;
      }

      // bm:tl:<page> -> Tags list pagination
      const tlMatch = /^bm:tl:(\d+)$/.exec(callbackData);
      if (tlMatch && chatId !== undefined && messageId !== undefined) {
        await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
        const page = Number.parseInt(tlMatch[1]!, 10);
        const view = renderTagsListView(page);
        await editHtmlInPlace(chatId, messageId, view.html, view.replyMarkup, ctx);
        return;
      }

      // bm:tb:<tag_id>:<page> -> Tag Bookmarks pagination
      const tbMatch = /^bm:tb:(\d+):(\d+)$/.exec(callbackData);
      if (tbMatch && chatId !== undefined && messageId !== undefined) {
        await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
        const tagId = Number.parseInt(tbMatch[1]!, 10);
        const page = Number.parseInt(tbMatch[2]!, 10);
        const { tag, paged } = listBookmarksForTag(tagId, page);
        if (!tag) {
          const fallback = renderTagsListView(1);
          await editHtmlInPlace(chatId, messageId, fallback.html, fallback.replyMarkup, ctx);
          return;
        }
        const view = renderBookmarkListView({
          heading: `#${tag.name}`,
          emptyText: `No Bookmarks tagged #${escapeHtml(tag.name)}.`,
          paged,
          backToken: `tb:${tag.id}:${paged.page}`,
          pageCallback: (p) => `bm:tb:${tag.id}:${p}`,
          includeAllTagsButton: true,
        });
        await editHtmlInPlace(chatId, messageId, view.html, view.replyMarkup, ctx);
        return;
      }

      // bm:br:<page> -> Recent Bookmarks pagination
      const brMatch = /^bm:br:(\d+)$/.exec(callbackData);
      if (brMatch && chatId !== undefined && messageId !== undefined) {
        await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
        const page = Number.parseInt(brMatch[1]!, 10);
        const paged = listRecentPaged(page);
        const view = renderBookmarkListView({
          heading: 'Recent Bookmarks',
          emptyText: 'No Bookmarks saved yet. Send any http(s) URL to save one.',
          paged,
          backToken: `br:${paged.page}`,
          pageCallback: (p) => `bm:br:${p}`,
        });
        await editHtmlInPlace(chatId, messageId, view.html, view.replyMarkup, ctx);
        return;
      }

      // bm:fs:<sid>:<page> -> Find search pagination
      const fsMatch = /^bm:fs:(\d+):(\d+)$/.exec(callbackData);
      if (fsMatch && chatId !== undefined && messageId !== undefined) {
        const sid = Number.parseInt(fsMatch[1]!, 10);
        const page = Number.parseInt(fsMatch[2]!, 10);
        const storedQuery = searchStore.get(sid);
        if (!storedQuery) {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: 'Search expired. Run /find again.',
          });
          return;
        }
        await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
        const paged = searchBookmarksPaged(storedQuery, page);
        const view = renderBookmarkListView({
          heading: `Search: ${storedQuery}`,
          emptyText: `No Bookmarks matching "${escapeHtml(storedQuery)}".`,
          paged,
          backToken: `fs:${sid}:${paged.page}`,
          pageCallback: (p) => `bm:fs:${sid}:${p}`,
        });
        await editHtmlInPlace(chatId, messageId, view.html, view.replyMarkup, ctx);
        return;
      }

      // bm:d:<id>:<back> -> Full-card drill-down
      const detailMatch = /^bm:d:(\d+):([a-z]+(?::\d+)+)$/.exec(callbackData);
      if (detailMatch && chatId !== undefined && messageId !== undefined) {
        const bookmarkId = Number.parseInt(detailMatch[1]!, 10);
        const backToken = detailMatch[2]!;
        const backCallback = assertCallbackData(`bm:${backToken}`);
        const navRow: TelegramInlineKeyboardButton[] = [
          { text: '← Back', callback_data: backCallback },
        ];
        if (backToken.startsWith('tb:')) {
          navRow.push({ text: '← All Tags', callback_data: assertCallbackData('bm:tl:1') });
        }

        const bookmark = deps.repository.getBookmarkById(bookmarkId);
        if (!bookmark) {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: 'Bookmark no longer exists.',
          });
          await editHtmlInPlace(
            chatId,
            messageId,
            '<i>This Bookmark was deleted.</i>',
            { inline_keyboard: [navRow] },
            ctx,
          );
          return;
        }

        await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
        const card = formatBookmarkCardHtml(bookmark, {
          dashboardBaseUrl: deps.dashboardBaseUrl,
          extraButtonRows: [navRow],
        });
        await editHtmlInPlace(chatId, messageId, card.html, card.replyMarkup, ctx);
        return;
      }

      // bm:re:<id> -> Manual non-downgrading Re-extract
      const reextractMatch = /^bm:re:(\d+)$/.exec(callbackData);
      if (reextractMatch) {
        const bookmarkId = Number.parseInt(reextractMatch[1]!, 10);
        const bookmark = deps.repository.getBookmarkById(bookmarkId);
        if (!bookmark) {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: 'Bookmark not found.',
          });
          return;
        }
        if (bookmark.completeness === 'full') {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: 'Bookmark is already Full.',
          });
          return;
        }
        const existingActive = deps.repository.findActiveCaptureByCanonicalUrl(
          bookmark.canonicalUrl,
        );
        if (existingActive) {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: 'Already queued for extraction.',
          });
          return;
        }

        await ctx.telegram.answerCallbackQuery({
          callback_query_id: query.id,
          text: 'Queued for re-extraction.',
        });

        const nowMs = deps.clock.now();
        const capture = ctx.commitUpdateAtomically(() =>
          deps.repository.enqueueCapture({
            kind: 'reextract',
            targetBookmarkId: bookmark.id,
            telegramChatId: chatId ?? null,
            telegramMessageId: null,
            rawUrl: bookmark.rawUrl,
            canonicalUrl: bookmark.canonicalUrl,
            userNote: bookmark.userNote,
            nowMs,
          }),
        );

        let latestStatus: CaptureStatus = 'queued';
        if (chatId !== undefined) {
          const handle = await ctx.statusReplies.openStatusReply(
            chatId,
            messageId,
            formatCaptureStageText('queued', { domain: bookmark.domain }),
          );
          const updatedCapture = deps.repository.setCaptureStatusMessageId(
            capture.id,
            handle.messageId,
            deps.clock.now(),
          );
          latestStatus = updatedCapture?.status ?? 'queued';
          await reconcileStatusReplyAfterOpen({
            capture: updatedCapture,
            handle,
            repository: deps.repository,
            domain: bookmark.domain,
            dashboardBaseUrl: deps.dashboardBaseUrl,
          });
        }

        deps.eventBus.emit('bookmark:capture_updated', {
          captureId: capture.id,
          status: latestStatus,
          kind: 'reextract',
          targetBookmarkId: bookmark.id,
          bookmarkId: bookmark.id,
          canonicalUrl: bookmark.canonicalUrl,
        });

        if (deps.autoStartWorker !== false) {
          deps.worker.notify();
        }
        return;
      }

      // bm:rt:<capture_id> -> Retry LLM from checkpoint
      const retryMatch = /^bm:rt:(\d+)$/.exec(callbackData);
      if (retryMatch) {
        const captureId = Number.parseInt(retryMatch[1]!, 10);
        const existing = deps.repository.getCaptureById(captureId);
        if (!existing) {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: 'Capture not found.',
          });
          return;
        }
        if (existing.status !== 'failed') {
          await ctx.telegram.answerCallbackQuery({
            callback_query_id: query.id,
            text: `Capture is already ${existing.status}.`,
          });
          return;
        }

        await ctx.telegram.answerCallbackQuery({
          callback_query_id: query.id,
          text: 'Retrying LLM summarization…',
        });

        // Edit the failed bubble to `Queued` BEFORE committing status='queued' so a fast worker
        // can never have its Extracting/Summarizing/Done edits overwritten by a Tier-1 Queued edit.
        if (chatId !== undefined && messageId !== undefined) {
          const domain = (() => {
            try {
              return new URL(existing.canonicalUrl).hostname.replace(/^www\./, '');
            } catch {
              return undefined;
            }
          })();
          try {
            await ctx.telegram.editMessageText({
              chat_id: chatId,
              message_id: messageId,
              text: formatCaptureStageText('queued', { domain }),
              link_preview_options: { is_disabled: true },
            });
          } catch (error) {
            if (!isTelegramNotModifiedError(error)) {
              throw error;
            }
          }
        }

        const nowMs = deps.clock.now();
        const requeued = ctx.commitUpdateAtomically(() =>
          deps.repository.requeueFailedCapture(captureId, {
            nowMs,
            ...(chatId !== undefined && messageId !== undefined
              ? { telegramChatId: chatId, telegramStatusMessageId: messageId }
              : {}),
          }),
        );

        if (requeued) {
          deps.eventBus.emit('bookmark:capture_updated', {
            captureId: requeued.id,
            status: 'queued',
            kind: requeued.kind,
            targetBookmarkId: requeued.targetBookmarkId,
            bookmarkId: requeued.targetBookmarkId ?? undefined,
            canonicalUrl: requeued.canonicalUrl,
          });
        }

        if (deps.autoStartWorker !== false) {
          deps.worker.notify();
        }
        return;
      }

      // Unknown bm: callback -> still ack cleanly
      await ctx.telegram.answerCallbackQuery({ callback_query_id: query.id });
    },
  };
}
