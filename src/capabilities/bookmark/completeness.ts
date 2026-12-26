export const EXTRACTION_COMPLETENESS_VALUES = [
  'full',
  'partial',
  'metadata_only',
] as const;

export type ExtractionCompleteness = (typeof EXTRACTION_COMPLETENESS_VALUES)[number];

export const COMPLETENESS_REASON_VALUES = [
  'paywalled',
  'no_captions',
  'thread_unexpanded',
  'preview_only',
  'login_wall',
  'bot_blocked',
  'unreachable',
  'unsupported_content_type',
  'ssrf_blocked',
] as const;

export type NonNullCompletenessReason = (typeof COMPLETENESS_REASON_VALUES)[number];
export type CompletenessReason = null | NonNullCompletenessReason;

export const COMPLETENESS_REASON_LABELS: Record<NonNullCompletenessReason, string> = {
  paywalled: 'Paywalled preview only',
  no_captions: 'Video description only (no captions)',
  thread_unexpanded: 'Single post captured (thread unexpanded)',
  preview_only: 'Public preview caption only',
  login_wall: 'Login wall — URL & note saved',
  bot_blocked: 'Bot protection blocked full fetch',
  unreachable: 'Source unreachable — URL & note saved',
  unsupported_content_type: 'Direct binary/PDF — metadata only',
  ssrf_blocked: 'Private/local URL not fetched — URL & note saved',
};

export const COMPLETENESS_RANK: Record<ExtractionCompleteness, number> = {
  metadata_only: 1,
  partial: 2,
  full: 3,
};

export function isCompletenessUpgrade(
  current: ExtractionCompleteness,
  candidate: ExtractionCompleteness,
): boolean {
  return COMPLETENESS_RANK[candidate] > COMPLETENESS_RANK[current];
}

export const BOOKMARK_PLATFORM_VALUES = [
  'x',
  'youtube',
  'medium',
  'instagram',
  'github',
  'web',
] as const;

export type BookmarkPlatform = (typeof BOOKMARK_PLATFORM_VALUES)[number];

export const CAPTURE_KIND_VALUES = ['capture', 'reextract'] as const;
export type CaptureKind = (typeof CAPTURE_KIND_VALUES)[number];

export const CAPTURE_STATUS_VALUES = [
  'queued',
  'extracting',
  'summarizing',
  'completed',
  'failed',
  'dismissed',
] as const;
export type CaptureStatus = (typeof CAPTURE_STATUS_VALUES)[number];
