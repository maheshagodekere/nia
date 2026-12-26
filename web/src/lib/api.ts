import type {
  BookmarkItem,
  BookmarksResponse,
  CapabilitySummary,
  CompletenessFilter,
  FailedCaptureItem,
  OpsWarning,
  SortOrder,
  TagCountItem,
  TagFilterMode,
} from './types';

export interface FetchBookmarksParams {
  readonly tags?: readonly string[];
  readonly mode?: TagFilterMode;
  readonly completeness?: CompletenessFilter;
  readonly q?: string;
  readonly sort?: SortOrder;
  readonly cursor?: string | null;
  readonly limit?: number;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

export async function fetchCapabilities(): Promise<CapabilitySummary[]> {
  try {
    const res = await fetch('/api/capabilities');
    if (!res.ok) return [];
    const data = (await res.json()) as { capabilities?: CapabilitySummary[] };
    return Array.isArray(data.capabilities) ? data.capabilities : [];
  } catch {
    return [];
  }
}

export async function fetchStatusWarnings(): Promise<{
  readonly warnings: OpsWarning[];
  readonly queuedCaptures: number;
}> {
  try {
    const res = await fetch('/api/status');
    if (!res.ok) return { warnings: [], queuedCaptures: 0 };
    const data = (await res.json()) as {
      warnings?: Array<{ id?: string; message?: string } | string>;
      capabilities?: {
        bookmarks?: {
          metrics?: { queuedCaptures?: number };
        };
      };
    };

    const warnings: OpsWarning[] = [];
    if (Array.isArray(data.warnings)) {
      data.warnings.forEach((w, idx) => {
        if (typeof w === 'string' && w.trim()) {
          warnings.push({ id: `warn-${idx}`, message: w.trim() });
        } else if (w && typeof w === 'object' && typeof w.message === 'string' && w.message.trim()) {
          warnings.push({ id: w.id ?? `warn-${idx}`, message: w.message.trim() });
        }
      });
    }

    const queuedCaptures = Number(data.capabilities?.bookmarks?.metrics?.queuedCaptures ?? 0);
    return { warnings, queuedCaptures: Number.isFinite(queuedCaptures) ? queuedCaptures : 0 };
  } catch {
    return { warnings: [], queuedCaptures: 0 };
  }
}

export async function fetchBookmarks(
  params: FetchBookmarksParams = {},
  signal?: AbortSignal,
): Promise<BookmarksResponse> {
  const qs = new URLSearchParams();
  if (params.tags && params.tags.length > 0) {
    qs.set('tags', params.tags.join(','));
  }
  if (params.mode === 'or') {
    qs.set('mode', 'or');
  } else if (params.tags && params.tags.length > 0) {
    qs.set('mode', 'and');
  }
  if (params.completeness && params.completeness !== 'all') {
    qs.set('completeness', params.completeness);
  }
  if (params.q && params.q.trim()) {
    qs.set('q', params.q.trim());
  }
  if (params.sort && params.sort !== 'newest') {
    qs.set('sort', params.sort);
  }
  if (params.cursor) {
    qs.set('cursor', params.cursor);
  }
  if (params.limit && params.limit !== 30) {
    qs.set('limit', String(params.limit));
  }

  const queryStr = qs.toString();
  const url = queryStr ? `/api/bookmarks?${queryStr}` : '/api/bookmarks';
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`Failed to fetch Bookmarks (${res.status})`);
  }
  const data = (await res.json()) as Partial<BookmarksResponse>;
  return {
    items: Array.isArray(data.items) ? data.items : [],
    nextCursor: typeof data.nextCursor === 'string' ? data.nextCursor : null,
    totalMatching: typeof data.totalMatching === 'number' ? data.totalMatching : 0,
    completenessCounts: data.completenessCounts ?? {
      all: Array.isArray(data.items) ? data.items.length : 0,
      full: 0,
      partial: 0,
      metadata_only: 0,
    },
  };
}

export async function fetchBookmarkById(
  id: number,
  signal?: AbortSignal,
): Promise<BookmarkItem | null> {
  const res = await fetch(`/api/bookmarks/${id}`, { signal });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`Failed to fetch Bookmark #${id} (${res.status})`);
  }
  const data = (await res.json()) as { bookmark?: BookmarkItem };
  return data.bookmark ?? null;
}

export async function fetchTags(): Promise<TagCountItem[]> {
  try {
    const res = await fetch('/api/bookmarks/tags');
    if (!res.ok) return [];
    const data = (await res.json()) as { tags?: TagCountItem[] };
    return Array.isArray(data.tags) ? data.tags : [];
  } catch {
    return [];
  }
}

export async function fetchFailedCaptures(): Promise<FailedCaptureItem[]> {
  try {
    const res = await fetch('/api/bookmarks/captures/failed');
    if (!res.ok) return [];
    const data = (await res.json()) as { captures?: FailedCaptureItem[] };
    return Array.isArray(data.captures) ? data.captures : [];
  } catch {
    return [];
  }
}

export async function triggerReextract(
  bookmarkId: number,
): Promise<{ readonly captureId: number; readonly alreadyActive: boolean }> {
  const res = await fetch(`/api/bookmarks/${bookmarkId}/reextract`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new Error(`Re-extract failed (${res.status})`);
  }
  const data = (await res.json()) as {
    capture: { id: number };
    alreadyActive: boolean;
  };
  return { captureId: data.capture.id, alreadyActive: Boolean(data.alreadyActive) };
}

export async function addTagToBookmarkApi(
  bookmarkId: number,
  name: string,
): Promise<{ readonly ok: true; readonly bookmark: BookmarkItem; readonly tag: string } | { readonly ok: false; readonly message: string }> {
  const res = await fetch(`/api/bookmarks/${bookmarkId}/tags`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    bookmark?: BookmarkItem;
    tag?: string;
    message?: string;
  };
  if (!res.ok || !data.bookmark || !data.tag) {
    return { ok: false, message: data.message ?? 'Could not add Tag' };
  }
  return { ok: true, bookmark: data.bookmark, tag: data.tag };
}

export async function removeTagFromBookmarkApi(
  bookmarkId: number,
  tagId: number,
): Promise<BookmarkItem> {
  const res = await fetch(`/api/bookmarks/${bookmarkId}/tags/${tagId}`, {
    method: 'DELETE',
    headers: JSON_HEADERS,
  });
  if (!res.ok) {
    throw new Error(`Failed to remove Tag (${res.status})`);
  }
  const data = (await res.json()) as { bookmark: BookmarkItem };
  return data.bookmark;
}

export async function renameOrMergeTagApi(
  tagId: number,
  name: string,
  confirmMerge: boolean,
): Promise<{
  readonly tag: { readonly id: number; readonly name: string };
  readonly merged: boolean;
}> {
  const res = await fetch(`/api/bookmarks/tags/${tagId}`, {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name, confirmMerge }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(err.message ?? `Failed to update Tag (${res.status})`);
  }
  return (await res.json()) as {
    tag: { id: number; name: string };
    merged: boolean;
  };
}

export async function deleteBookmarkApi(bookmarkId: number): Promise<void> {
  const res = await fetch(`/api/bookmarks/${bookmarkId}`, {
    method: 'DELETE',
    headers: JSON_HEADERS,
  });
  if (!res.ok) {
    throw new Error(`Failed to delete Bookmark (${res.status})`);
  }
}

export async function retryFailedCaptureApi(captureId: number): Promise<void> {
  const res = await fetch(`/api/bookmarks/captures/${captureId}/retry`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new Error(`Failed to retry Capture (${res.status})`);
  }
}

export async function dismissFailedCaptureApi(captureId: number): Promise<void> {
  const res = await fetch(`/api/bookmarks/captures/${captureId}/dismiss`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new Error(`Failed to dismiss Capture (${res.status})`);
  }
}
