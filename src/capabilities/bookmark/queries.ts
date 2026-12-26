import type Database from 'better-sqlite3';
import type {
  BookmarkPlatform,
  CaptureKind,
  CompletenessReason,
  ExtractionCompleteness,
} from './completeness.js';
import { compileFts5Query } from './fts-query.js';
import type {
  BookmarkDto,
  BookmarkTagDto,
  CompletenessCounts,
  ListBookmarksResult,
} from './repository.js';

export type TagFilterMode = 'and' | 'or';
export type BookmarkSortOrder = 'newest' | 'oldest' | 'title';
export type CompletenessFilter = 'all' | ExtractionCompleteness;

export interface ListBookmarksQueryOptions {
  readonly tags?: readonly string[];
  readonly mode?: TagFilterMode;
  readonly completeness?: CompletenessFilter;
  readonly q?: string;
  readonly sort?: BookmarkSortOrder;
  readonly cursor?: string | null;
  readonly limit?: number;
}

interface RawBookmarkSqlRow {
  id: number;
  canonical_url: string;
  raw_url: string;
  resolved_url: string | null;
  domain: string;
  platform: BookmarkPlatform;
  title: string;
  summary: string;
  user_note: string | null;
  author: string | null;
  published_at: number | null;
  completeness: ExtractionCompleteness;
  completeness_reason: CompletenessReason;
  extractor_used: string;
  created_at: number;
  updated_at: number;
}

interface ParsedNewestCursor {
  readonly kind: 'newest';
  readonly createdAt: number;
  readonly id: number;
}

interface ParsedOldestCursor {
  readonly kind: 'oldest';
  readonly createdAt: number;
  readonly id: number;
}

interface ParsedTitleCursor {
  readonly kind: 'title';
  readonly lowerTitle: string;
  readonly id: number;
}

interface ParsedOffsetCursor {
  readonly kind: 'offset';
  readonly offset: number;
}

type ParsedCursor =
  | ParsedNewestCursor
  | ParsedOldestCursor
  | ParsedTitleCursor
  | ParsedOffsetCursor;

function parseCursor(raw: string | null | undefined): ParsedCursor | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('o:')) {
    const offset = Number.parseInt(trimmed.slice(2), 10);
    if (Number.isInteger(offset) && offset >= 0) {
      return { kind: 'offset', offset };
    }
    return null;
  }

  if (trimmed.startsWith('t:')) {
    const rest = trimmed.slice(2);
    const sep = rest.lastIndexOf(':');
    if (sep <= 0) return null;
    const encodedTitle = rest.slice(0, sep);
    const id = Number.parseInt(rest.slice(sep + 1), 10);
    if (!Number.isInteger(id) || id <= 0) return null;
    try {
      const lowerTitle = Buffer.from(encodedTitle, 'base64url').toString('utf8');
      return { kind: 'title', lowerTitle, id };
    } catch {
      return null;
    }
  }

  if (trimmed.startsWith('n:') || trimmed.startsWith('a:')) {
    const prefix = trimmed[0];
    const parts = trimmed.slice(2).split(':');
    if (parts.length !== 2) return null;
    const createdAt = Number.parseInt(parts[0]!, 10);
    const id = Number.parseInt(parts[1]!, 10);
    if (!Number.isFinite(createdAt) || !Number.isInteger(id) || id <= 0) return null;
    return { kind: prefix === 'a' ? 'oldest' : 'newest', createdAt, id };
  }

  // Legacy `<createdAt>:<id>` format for newest sort
  const parts = trimmed.split(':');
  if (parts.length === 2) {
    const createdAt = Number.parseInt(parts[0]!, 10);
    const id = Number.parseInt(parts[1]!, 10);
    if (Number.isFinite(createdAt) && Number.isInteger(id) && id > 0) {
      return { kind: 'newest', createdAt, id };
    }
  }

  return null;
}

function encodeNewestCursor(createdAt: number, id: number): string {
  return `n:${createdAt}:${id}`;
}

function encodeOldestCursor(createdAt: number, id: number): string {
  return `a:${createdAt}:${id}`;
}

function encodeTitleCursor(title: string, id: number): string {
  const encoded = Buffer.from(title.toLowerCase(), 'utf8').toString('base64url');
  return `t:${encoded}:${id}`;
}

function encodeOffsetCursor(offset: number): string {
  return `o:${offset}`;
}

function attachTagsSql(
  sqlite: Database.Database,
  rows: readonly RawBookmarkSqlRow[],
): BookmarkDto[] {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(', ');
  const tagRows = sqlite
    .prepare(
      `SELECT bt.bookmark_id AS bookmarkId, t.id AS tagId, t.name AS tagName
       FROM bookmark_tags bt
       INNER JOIN tags t ON t.id = bt.tag_id
       WHERE bt.bookmark_id IN (${placeholders})
       ORDER BY t.name ASC`,
    )
    .all(...ids) as Array<{ bookmarkId: number; tagId: number; tagName: string }>;

  const byBookmark = new Map<number, BookmarkTagDto[]>();
  for (const tr of tagRows) {
    const list = byBookmark.get(tr.bookmarkId) ?? [];
    list.push({ id: tr.tagId, name: tr.tagName });
    byBookmark.set(tr.bookmarkId, list);
  }

  return rows.map((row) => ({
    id: row.id,
    canonicalUrl: row.canonical_url,
    rawUrl: row.raw_url,
    resolvedUrl: row.resolved_url,
    domain: row.domain,
    platform: row.platform,
    title: row.title,
    summary: row.summary,
    userNote: row.user_note,
    author: row.author,
    publishedAt: row.published_at,
    completeness: row.completeness,
    completenessReason: row.completeness_reason,
    extractorUsed: row.extractor_used,
    tags: byBookmark.get(row.id) ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export interface TagWithCountDto {
  readonly id: number;
  readonly name: string;
  readonly count: number;
}

export function listTagsWithCounts(sqlite: Database.Database): TagWithCountDto[] {
  const rows = sqlite
    .prepare(
      `SELECT t.id AS id, t.name AS name, COUNT(bt.bookmark_id) AS count
       FROM tags t
       INNER JOIN bookmark_tags bt ON bt.tag_id = t.id
       GROUP BY t.id
       HAVING COUNT(bt.bookmark_id) > 0
       ORDER BY count DESC, t.name ASC`,
    )
    .all() as Array<{ id: number; name: string; count: number }>;

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    count: Number(row.count),
  }));
}

export interface FailedCaptureDto {
  readonly id: number;
  readonly kind: CaptureKind;
  readonly targetBookmarkId: number | null;
  readonly rawUrl: string;
  readonly canonicalUrl: string;
  readonly domain: string;
  readonly titleHint: string;
  readonly userNote: string | null;
  readonly completenessPreview: ExtractionCompleteness | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly attemptCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RawFailedCaptureRow {
  id: number;
  kind: CaptureKind;
  target_bookmark_id: number | null;
  raw_url: string;
  canonical_url: string;
  user_note: string | null;
  error_code: string | null;
  error_message: string | null;
  extracted_payload_json: string | null;
  attempt_count: number;
  created_at: number;
  updated_at: number;
}

function parseHostname(urlStr: string): string {
  try {
    return new URL(urlStr).hostname.replace(/^www\./, '');
  } catch {
    return urlStr;
  }
}

export function listFailedCaptures(sqlite: Database.Database): FailedCaptureDto[] {
  const rows = sqlite
    .prepare(
      `SELECT id, kind, target_bookmark_id, raw_url, canonical_url, user_note,
              error_code, error_message, extracted_payload_json, attempt_count,
              created_at, updated_at
       FROM captures
       WHERE status = 'failed'
       ORDER BY updated_at DESC, id DESC`,
    )
    .all() as RawFailedCaptureRow[];

  return rows.map((row) => {
    let titleHint = parseHostname(row.canonical_url);
    let domain = parseHostname(row.canonical_url);
    let completenessPreview: ExtractionCompleteness | null = null;

    if (row.extracted_payload_json) {
      try {
        const payload = JSON.parse(row.extracted_payload_json) as {
          title?: unknown;
          domain?: unknown;
          completeness?: unknown;
        };
        if (typeof payload.domain === 'string' && payload.domain.trim()) {
          domain = payload.domain.trim();
        }
        if (typeof payload.title === 'string' && payload.title.trim()) {
          titleHint = payload.title.trim();
        }
        if (
          payload.completeness === 'full' ||
          payload.completeness === 'partial' ||
          payload.completeness === 'metadata_only'
        ) {
          completenessPreview = payload.completeness;
        }
      } catch {
        // Fallback to URL hostname hint
      }
    }

    return {
      id: row.id,
      kind: row.kind,
      targetBookmarkId: row.target_bookmark_id,
      rawUrl: row.raw_url,
      canonicalUrl: row.canonical_url,
      domain,
      titleHint,
      userNote: row.user_note,
      completenessPreview,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      attemptCount: row.attempt_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

export function getLibraryCompletenessCounts(sqlite: Database.Database): CompletenessCounts {
  const rows = sqlite
    .prepare('SELECT completeness, COUNT(*) AS count FROM bookmarks GROUP BY completeness')
    .all() as Array<{ completeness: ExtractionCompleteness; count: number }>;

  let full = 0;
  let partial = 0;
  let metadataOnly = 0;
  for (const row of rows) {
    const count = Number(row.count);
    if (row.completeness === 'full') full = count;
    else if (row.completeness === 'partial') partial = count;
    else if (row.completeness === 'metadata_only') metadataOnly = count;
  }
  return {
    all: full + partial + metadataOnly,
    full,
    partial,
    metadata_only: metadataOnly,
  };
}

export function queryBookmarks(
  sqlite: Database.Database,
  options: ListBookmarksQueryOptions = {},
): ListBookmarksResult {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const mode: TagFilterMode = options.mode === 'or' ? 'or' : 'and';
  const sort: BookmarkSortOrder =
    options.sort === 'oldest' || options.sort === 'title' ? options.sort : 'newest';
  const completeness: CompletenessFilter =
    options.completeness === 'full' ||
    options.completeness === 'partial' ||
    options.completeness === 'metadata_only'
      ? options.completeness
      : 'all';

  const normalizedTags = [
    ...new Set(
      (options.tags ?? [])
        .map((t) => t.trim().toLowerCase().replace(/^#+/, ''))
        .filter(Boolean),
    ),
  ];

  const compiledFts = options.q ? compileFts5Query(options.q) : null;
  const parsedCursor = parseCursor(options.cursor);

  const joins: string[] = [];
  const whereClauses: string[] = [];
  const filterParams: unknown[] = [];

  if (compiledFts) {
    joins.push('INNER JOIN bookmarks_fts ON bookmarks_fts.rowid = b.id');
    whereClauses.push('bookmarks_fts MATCH ?');
    filterParams.push(compiledFts);
  }

  if (completeness !== 'all') {
    whereClauses.push('b.completeness = ?');
    filterParams.push(completeness);
  }

  if (normalizedTags.length > 0) {
    const placeholders = normalizedTags.map(() => '?').join(', ');
    if (mode === 'or') {
      whereClauses.push(
        `EXISTS (
          SELECT 1
          FROM bookmark_tags bt
          INNER JOIN tags t ON t.id = bt.tag_id
          WHERE bt.bookmark_id = b.id AND t.name IN (${placeholders})
        )`,
      );
      filterParams.push(...normalizedTags);
    } else {
      whereClauses.push(
        `(
          SELECT COUNT(DISTINCT t.id)
          FROM bookmark_tags bt
          INNER JOIN tags t ON t.id = bt.tag_id
          WHERE bt.bookmark_id = b.id AND t.name IN (${placeholders})
        ) = ?`,
      );
      filterParams.push(...normalizedTags, normalizedTags.length);
    }
  }

  const joinSql = joins.join(' ');
  const baseWhereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const totalRow = sqlite
    .prepare(`SELECT COUNT(*) AS count FROM bookmarks b ${joinSql} ${baseWhereSql}`)
    .get(...filterParams) as { count: number } | undefined;
  const totalMatching = Number(totalRow?.count ?? 0);

  const completenessCounts = getLibraryCompletenessCounts(sqlite);

  const pageWhereClauses = [...whereClauses];
  const pageParams = [...filterParams];

  let orderBySql: string;
  let offsetSql = '';
  let currentOffset = 0;

  if (compiledFts) {
    // Weighted BM25 ranking (ADR-0007): title 5.0, summary 2.0, user_note 2.0, domain 1.5, canonical_url 1.0, tags_text 4.0
    orderBySql =
      'ORDER BY bm25(bookmarks_fts, 5.0, 2.0, 2.0, 1.5, 1.0, 4.0) ASC, b.created_at DESC, b.id DESC';
    if (parsedCursor?.kind === 'offset') {
      currentOffset = parsedCursor.offset;
      offsetSql = 'OFFSET ?';
    }
  } else if (sort === 'oldest') {
    orderBySql = 'ORDER BY b.created_at ASC, b.id ASC';
    if (parsedCursor?.kind === 'oldest') {
      pageWhereClauses.push('(b.created_at > ? OR (b.created_at = ? AND b.id > ?))');
      pageParams.push(parsedCursor.createdAt, parsedCursor.createdAt, parsedCursor.id);
    }
  } else if (sort === 'title') {
    orderBySql = 'ORDER BY LOWER(b.title) ASC, b.id ASC';
    if (parsedCursor?.kind === 'title') {
      pageWhereClauses.push('(LOWER(b.title) > ? OR (LOWER(b.title) = ? AND b.id > ?))');
      pageParams.push(parsedCursor.lowerTitle, parsedCursor.lowerTitle, parsedCursor.id);
    }
  } else {
    orderBySql = 'ORDER BY b.created_at DESC, b.id DESC';
    if (parsedCursor?.kind === 'newest') {
      pageWhereClauses.push('(b.created_at < ? OR (b.created_at = ? AND b.id < ?))');
      pageParams.push(parsedCursor.createdAt, parsedCursor.createdAt, parsedCursor.id);
    }
  }

  const pageWhereSql =
    pageWhereClauses.length > 0 ? `WHERE ${pageWhereClauses.join(' AND ')}` : '';
  const limitParams = offsetSql ? [limit + 1, currentOffset] : [limit + 1];

  const rows = sqlite
    .prepare(
      `SELECT b.*
       FROM bookmarks b
       ${joinSql}
       ${pageWhereSql}
       ${orderBySql}
       LIMIT ? ${offsetSql}`,
    )
    .all(...pageParams, ...limitParams) as RawBookmarkSqlRow[];

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = attachTagsSql(sqlite, pageRows);

  let nextCursor: string | null = null;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1]!;
    if (compiledFts) {
      nextCursor = encodeOffsetCursor(currentOffset + pageRows.length);
    } else if (sort === 'oldest') {
      nextCursor = encodeOldestCursor(last.created_at, last.id);
    } else if (sort === 'title') {
      nextCursor = encodeTitleCursor(last.title, last.id);
    } else {
      nextCursor = encodeNewestCursor(last.created_at, last.id);
    }
  }

  return {
    items,
    nextCursor,
    totalMatching,
    completenessCounts,
  };
}
