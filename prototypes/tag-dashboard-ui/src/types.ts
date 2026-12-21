// THROWAWAY PROTOTYPE (Issue #7) — Shared domain types matching GLOSSARY.md & ADRs 0002–0006.

export type ExtractionCompleteness = 'Full' | 'Partial' | 'Metadata-Only';

export type CompletenessReason =
  | null
  | 'paywall_preview'
  | 'preview_only'
  | 'no_captions'
  | 'login_wall'
  | 'binary_content'
  | 'unreachable';

export type SourcePlatform =
  | 'web'
  | 'youtube'
  | 'x'
  | 'medium'
  | 'instagram'
  | 'github';

export interface Bookmark {
  id: number;
  title: string;
  url: string;
  domain: string;
  platform: SourcePlatform;
  /** Concise proportional summary (TL;DR + optional bullets for rich Full; 1–3 sentences for short/Partial/Metadata-Only). */
  summary: string;
  bullets: string[];
  tags: string[];
  completeness: ExtractionCompleteness;
  completenessReason: CompletenessReason;
  /** Verbatim note captured from the Telegram message/caption, if any. */
  userNote: string | null;
  capturedAt: string; // ISO timestamp
}

export interface FailedCapture {
  id: number;
  url: string;
  domain: string;
  titleHint: string;
  stage: 'Summarizing & tagging';
  error: string;
  completenessPreview: ExtractionCompleteness;
  userNote: string | null;
  failedAt: string;
}

export type TagFilterMode = 'AND' | 'OR';
export type SortOrder = 'newest' | 'oldest' | 'title';
export type VariantKey = 'A' | 'B' | 'C';

export interface TagCount {
  name: string;
  count: number;
}

export interface DashboardProps {
  bookmarks: Bookmark[];
  filteredBookmarks: Bookmark[];
  allTags: TagCount[];
  failedCaptures: FailedCapture[];
  selectedTags: string[];
  tagFilterMode: TagFilterMode;
  completenessFilter: ExtractionCompleteness | 'All';
  searchQuery: string;
  sortOrder: SortOrder;
  selectedBookmarkId: number | null;
  onToggleTag: (tag: string) => void;
  onClearTags: () => void;
  onSetTagFilterMode: (mode: TagFilterMode) => void;
  onSetCompletenessFilter: (value: ExtractionCompleteness | 'All') => void;
  onSetSearchQuery: (q: string) => void;
  onSetSortOrder: (sort: SortOrder) => void;
  onSelectBookmark: (id: number | null) => void;
  onAddTagToBookmark: (bookmarkId: number, rawTag: string) => string | null;
  onRemoveTagFromBookmark: (bookmarkId: number, tag: string) => void;
  onRenameOrMergeTag: (fromTag: string, toRawTag: string) => void;
  onDeleteBookmark: (bookmarkId: number) => void;
  onReextractBookmark: (bookmarkId: number) => void;
  onRetryFailedCapture: (captureId: number) => void;
  onDismissFailedCapture: (captureId: number) => void;
}

export const REASON_LABELS: Record<Exclude<CompletenessReason, null>, string> = {
  paywall_preview: 'Paywalled preview only',
  preview_only: 'Public preview caption only',
  no_captions: 'Video description only (no captions)',
  login_wall: 'Login wall — URL & note saved',
  binary_content: 'Direct binary/PDF — metadata only',
  unreachable: 'Source unreachable — URL & note saved',
};

const BANNED_FILLER_TAGS = new Set([
  'article',
  'blog',
  'link',
  'bookmark',
  'video',
  'post',
  'misc',
  'general',
  'interesting',
  'read-later',
  'website',
]);

/**
 * Shared Tag normalizer matching ADR-0006:
 * lowercase ASCII kebab-case, NFKD accent strip, # removed, max 3 words / 32 chars,
 * trivial singular/plural snap against active vocabulary.
 */
export function normalizeTag(raw: string, existingTags: string[] = []): string | null {
  const cleaned = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[\s_/]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (!cleaned) return null;

  const words = cleaned.split('-').filter(Boolean).slice(0, 3);
  let normalized = words.join('-').slice(0, 32).replace(/-+$/g, '');
  if (!normalized || BANNED_FILLER_TAGS.has(normalized)) return null;

  // Trivial singular/plural or hyphen snap to active vocabulary
  const existingSet = new Set(existingTags);
  if (existingSet.has(normalized)) return normalized;
  if (existingSet.has(`${normalized}s`)) return `${normalized}s`;
  if (normalized.endsWith('s') && existingSet.has(normalized.slice(0, -1))) {
    return normalized.slice(0, -1);
  }
  const compact = normalized.replace(/-/g, '');
  for (const tag of existingTags) {
    if (tag.replace(/-/g, '') === compact) return tag;
  }

  return normalized;
}

export function formatRelativeDate(iso: string): string {
  const date = new Date(iso);
  const now = new Date('2026-12-21T21:45:00+05:30');
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 60) return `${Math.max(1, diffMins)}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
