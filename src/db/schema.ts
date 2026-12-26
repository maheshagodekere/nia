import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import type {
  BookmarkPlatform,
  CaptureKind,
  CaptureStatus,
  CompletenessReason,
  ExtractionCompleteness,
} from '../capabilities/bookmark/completeness.js';

/**
 * Assistant Shell operational key-value state (e.g., telegram.last_update_id, ops alert cooldowns).
 */
export const shellState = sqliteTable('shell_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * Persisted Bookmarks owned by the Bookmark Capability.
 */
export const bookmarks = sqliteTable(
  'bookmarks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    canonicalUrl: text('canonical_url').notNull().unique(),
    rawUrl: text('raw_url').notNull(),
    resolvedUrl: text('resolved_url'),
    domain: text('domain').notNull(),
    platform: text('platform').$type<BookmarkPlatform>().notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    userNote: text('user_note'),
    author: text('author'),
    publishedAt: integer('published_at'),
    completeness: text('completeness').$type<ExtractionCompleteness>().notNull(),
    completenessReason: text('completeness_reason').$type<CompletenessReason>(),
    extractorUsed: text('extractor_used').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_bookmarks_created_id').on(sql`${table.createdAt} DESC`, sql`${table.id} DESC`),
    index('idx_bookmarks_completeness_created_id').on(
      table.completeness,
      sql`${table.createdAt} DESC`,
      sql`${table.id} DESC`,
    ),
  ],
);

/**
 * Normalized kebab-case Tags owned by the Bookmark Capability.
 */
export const tags = sqliteTable('tags', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  createdAt: integer('created_at').notNull(),
});

/**
 * Many-to-many join between Bookmarks and Tags with ON DELETE CASCADE on both sides.
 */
export const bookmarkTags = sqliteTable(
  'bookmark_tags',
  {
    bookmarkId: integer('bookmark_id')
      .notNull()
      .references(() => bookmarks.id, { onDelete: 'cascade' }),
    tagId: integer('tag_id')
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.bookmarkId, table.tagId] }),
    index('idx_bookmark_tags_tag_bookmark').on(table.tagId, table.bookmarkId),
  ],
);

/**
 * Durable Capture queue owned by the Bookmark Capability (handles fresh Captures and Re-extracts).
 */
export const captures = sqliteTable(
  'captures',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    kind: text('kind').$type<CaptureKind>().notNull(),
    targetBookmarkId: integer('target_bookmark_id').references(() => bookmarks.id, {
      onDelete: 'set null',
    }),
    telegramChatId: integer('telegram_chat_id'),
    telegramMessageId: integer('telegram_message_id'),
    telegramStatusMessageId: integer('telegram_status_message_id'),
    forwardOriginJson: text('forward_origin_json'),
    rawUrl: text('raw_url').notNull(),
    canonicalUrl: text('canonical_url').notNull(),
    userNote: text('user_note'),
    status: text('status').$type<CaptureStatus>().notNull(),
    workerId: text('worker_id'),
    leaseExpiresAt: integer('lease_expires_at'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextRetryAt: integer('next_retry_at'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    extractedPayloadJson: text('extracted_payload_json'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    completedAt: integer('completed_at'),
  },
  (table) => [
    uniqueIndex('idx_captures_active_canonical_url')
      .on(table.canonicalUrl)
      .where(sql`${table.status} IN ('queued', 'extracting', 'summarizing')`),
    uniqueIndex('idx_captures_telegram_replay')
      .on(table.telegramChatId, table.telegramMessageId, table.canonicalUrl)
      .where(
        sql`${table.telegramChatId} IS NOT NULL AND ${table.telegramMessageId} IS NOT NULL`,
      ),
    index('idx_captures_status_next_retry').on(
      table.status,
      table.nextRetryAt,
      table.createdAt,
    ),
    index('idx_captures_target_bookmark').on(table.targetBookmarkId),
  ],
);

export type ShellStateRow = typeof shellState.$inferSelect;
export type BookmarkRow = typeof bookmarks.$inferSelect;
export type NewBookmarkRow = typeof bookmarks.$inferInsert;
export type TagRow = typeof tags.$inferSelect;
export type BookmarkTagRow = typeof bookmarkTags.$inferSelect;
export type CaptureRow = typeof captures.$inferSelect;
export type NewCaptureRow = typeof captures.$inferInsert;
