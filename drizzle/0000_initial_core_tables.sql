CREATE TABLE `bookmark_tags` (
	`bookmark_id` integer NOT NULL,
	`tag_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`bookmark_id`, `tag_id`),
	FOREIGN KEY (`bookmark_id`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_bookmark_tags_tag_bookmark` ON `bookmark_tags` (`tag_id`,`bookmark_id`);--> statement-breakpoint
CREATE TABLE `bookmarks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`canonical_url` text NOT NULL,
	`raw_url` text NOT NULL,
	`resolved_url` text,
	`domain` text NOT NULL,
	`platform` text NOT NULL,
	`title` text NOT NULL,
	`summary` text NOT NULL,
	`user_note` text,
	`author` text,
	`published_at` integer,
	`completeness` text NOT NULL,
	`completeness_reason` text,
	`extractor_used` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `bookmarks_canonical_url_unique` ON `bookmarks` (`canonical_url`);--> statement-breakpoint
CREATE INDEX `idx_bookmarks_created_id` ON `bookmarks` ("created_at" DESC,"id" DESC);--> statement-breakpoint
CREATE INDEX `idx_bookmarks_completeness_created_id` ON `bookmarks` (`completeness`,"created_at" DESC,"id" DESC);--> statement-breakpoint
CREATE TABLE `captures` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`target_bookmark_id` integer,
	`telegram_chat_id` integer,
	`telegram_message_id` integer,
	`telegram_status_message_id` integer,
	`forward_origin_json` text,
	`raw_url` text NOT NULL,
	`canonical_url` text NOT NULL,
	`user_note` text,
	`status` text NOT NULL,
	`worker_id` text,
	`lease_expires_at` integer,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`next_retry_at` integer,
	`error_code` text,
	`error_message` text,
	`extracted_payload_json` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`target_bookmark_id`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_captures_active_canonical_url` ON `captures` (`canonical_url`) WHERE "captures"."status" IN ('queued', 'extracting', 'summarizing');--> statement-breakpoint
CREATE UNIQUE INDEX `idx_captures_telegram_replay` ON `captures` (`telegram_chat_id`,`telegram_message_id`,`canonical_url`) WHERE "captures"."telegram_chat_id" IS NOT NULL AND "captures"."telegram_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_captures_status_next_retry` ON `captures` (`status`,`next_retry_at`,`created_at`);--> statement-breakpoint
CREATE INDEX `idx_captures_target_bookmark` ON `captures` (`target_bookmark_id`);--> statement-breakpoint
CREATE TABLE `shell_state` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tags` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tags_name_unique` ON `tags` (`name`);