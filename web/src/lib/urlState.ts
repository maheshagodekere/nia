import type { CompletenessFilter, SortOrder, TagFilterMode } from './types';

export interface DashboardUrlState {
  readonly focusBookmarkId: number | null;
  readonly selectedTags: readonly string[];
  readonly tagFilterMode: TagFilterMode;
  readonly completeness: CompletenessFilter;
  readonly q: string;
  readonly sort: SortOrder;
}

export function parseDashboardUrl(pathname: string, search: string): DashboardUrlState {
  const focusMatch = pathname.match(/^\/bookmarks\/(\d+)\/?$/);
  const focusBookmarkId = focusMatch ? Number(focusMatch[1]) : null;

  const params = new URLSearchParams(search);

  const rawTags = params.getAll('tags');
  const parsedTags: string[] = [];
  for (const val of rawTags) {
    for (const part of val.split(',')) {
      const cleaned = part.trim().toLowerCase().replace(/^#+/, '');
      if (cleaned) parsedTags.push(cleaned);
    }
  }
  const selectedTags = [...new Set(parsedTags)];

  const rawMode = params.get('mode')?.toLowerCase();
  const tagFilterMode: TagFilterMode = rawMode === 'or' ? 'or' : 'and';

  const rawComp = params.get('completeness')?.toLowerCase();
  const completeness: CompletenessFilter =
    rawComp === 'full' || rawComp === 'partial' || rawComp === 'metadata_only'
      ? rawComp
      : 'all';

  const rawSort = params.get('sort')?.toLowerCase();
  const sort: SortOrder =
    rawSort === 'oldest' || rawSort === 'title' ? rawSort : 'newest';

  const q = params.get('q') ?? '';

  return {
    focusBookmarkId,
    selectedTags,
    tagFilterMode,
    completeness,
    q,
    sort,
  };
}

export function buildDashboardUrl(state: DashboardUrlState): string {
  if (state.focusBookmarkId !== null) {
    return `/bookmarks/${state.focusBookmarkId}`;
  }

  const params = new URLSearchParams();
  if (state.selectedTags.length > 0) {
    params.set('tags', state.selectedTags.join(','));
  }
  if (state.tagFilterMode === 'or' || state.selectedTags.length > 0) {
    params.set('mode', state.tagFilterMode);
  }
  if (state.completeness !== 'all') {
    params.set('completeness', state.completeness);
  }
  if (state.q.trim()) {
    params.set('q', state.q.trim());
  }
  if (state.sort !== 'newest') {
    params.set('sort', state.sort);
  }

  const qs = params.toString();
  return qs ? `/bookmarks?${qs}` : '/bookmarks';
}
