CREATE VIRTUAL TABLE `bookmarks_fts` USING fts5(
	title,
	summary,
	user_note,
	domain,
	canonical_url,
	tags_text,
	tokenize='unicode61 remove_diacritics 2',
	prefix='2 3'
);
--> statement-breakpoint
CREATE TRIGGER `trg_bookmarks_after_delete`
AFTER DELETE ON `bookmarks`
BEGIN
	DELETE FROM `bookmarks_fts` WHERE rowid = old.id;
END;
