export const MAX_BOOKMARK_TAGS = 5;

export const BANNED_FILLER_TAGS: ReadonlySet<string> = new Set([
  'article',
  'blog',
  'bookmark',
  'general',
  'interesting',
  'link',
  'misc',
  'other',
  'post',
  'read-later',
  'url',
  'video',
  'website',
]);

/**
 * Shared deterministic Tag normalizer used for both LLM auto-tagging and manual
 * Tag Dashboard curation (ADR-0006).
 */
export function normalizeTag(raw: string, existingTags: readonly string[] = []): string | null {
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

  const normalized = cleaned
    .split('-')
    .filter(Boolean)
    .slice(0, 3)
    .join('-')
    .slice(0, 32)
    .replace(/-+$/g, '');

  if (!normalized || BANNED_FILLER_TAGS.has(normalized)) return null;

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

export function normalizeTags(
  rawTags: readonly string[],
  existingTags: readonly string[] = [],
  maxTags: number = MAX_BOOKMARK_TAGS,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const vocabulary = [...existingTags];

  for (const raw of rawTags) {
    const normalized = normalizeTag(raw, vocabulary);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    vocabulary.push(normalized);
    if (result.length >= maxTags) break;
  }

  return result;
}
