import type {
  BookmarkPlatform,
  CaptureKind,
  CaptureStatus,
  CompletenessReason,
  ExtractionCompleteness,
} from './completeness.js';

export interface BookmarkTagDto {
  readonly id: number;
  readonly name: string;
}

export interface BookmarkDto {
  readonly id: number;
  readonly canonicalUrl: string;
  readonly rawUrl: string;
  readonly resolvedUrl: string | null;
  readonly domain: string;
  readonly platform: BookmarkPlatform;
  readonly title: string;
  readonly summary: string;
  readonly userNote: string | null;
  readonly author: string | null;
  readonly publishedAt: number | null;
  readonly completeness: ExtractionCompleteness;
  readonly completenessReason: CompletenessReason;
  readonly extractorUsed: string;
  readonly tags: readonly BookmarkTagDto[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CompletenessCounts {
  readonly all: number;
  readonly full: number;
  readonly partial: number;
  readonly metadata_only: number;
}

export interface BookmarkCaptureUpdatedEvent {
  readonly captureId: number;
  readonly status: CaptureStatus;
  readonly kind: CaptureKind;
  readonly targetBookmarkId: number | null;
  readonly canonicalUrl: string;
  readonly bookmarkId?: number;
  readonly upgraded?: boolean;
  readonly errorCode?: string;
}

export interface BookmarkCreatedEvent {
  readonly bookmark: BookmarkDto;
}

export interface BookmarkUpdatedEvent {
  readonly bookmark: BookmarkDto;
  readonly upgraded?: boolean;
}

export interface BookmarkDeletedEvent {
  readonly bookmarkId: number;
}

export type BookmarkTagsUpdatedReason =
  | 'tag_renamed'
  | 'tag_merged'
  | 'tag_added'
  | 'tag_removed'
  | 'bookmark_deleted'
  | 'reextract_upgraded';

export interface BookmarkTagsUpdatedEvent {
  readonly reason: BookmarkTagsUpdatedReason;
  readonly bookmarkId?: number;
  readonly tagId?: number;
  readonly tag?: BookmarkTagDto | string;
  readonly previousName?: string;
  readonly merged?: boolean;
}

export interface BookmarkEventMap {
  'bookmark:capture_updated': BookmarkCaptureUpdatedEvent;
  'bookmark:created': BookmarkCreatedEvent;
  'bookmark:updated': BookmarkUpdatedEvent;
  'bookmark:deleted': BookmarkDeletedEvent;
  'bookmark:tags_updated': BookmarkTagsUpdatedEvent;
}

declare module '../../shell/events.js' {
  interface ShellEventMap extends BookmarkEventMap {}
}
