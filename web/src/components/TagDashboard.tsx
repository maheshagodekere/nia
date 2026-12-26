import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  addTagToBookmarkApi,
  deleteBookmarkApi,
  dismissFailedCaptureApi,
  fetchBookmarkById,
  fetchBookmarks,
  fetchFailedCaptures,
  fetchStatusWarnings,
  fetchTags,
  removeTagFromBookmarkApi,
  renameOrMergeTagApi,
  retryFailedCaptureApi,
  triggerReextract,
} from '../lib/api';
import {
  type BookmarkItem,
  type CompletenessCounts,
  type CompletenessFilter,
  type FailedCaptureItem,
  type OpsWarning,
  type SortOrder,
  type TagCountItem,
  type TagFilterMode,
} from '../lib/types';
import {
  buildDashboardUrl,
  parseDashboardUrl,
  type DashboardUrlState,
} from '../lib/urlState';
import { BookmarkCard } from './BookmarkCard';
import { ArrowLeftIcon, CloseIcon, SearchIcon, SlidersIcon, TagIcon } from './Icons';
import { Sidebar } from './Sidebar';

const SEARCH_DEBOUNCE_MS = 200;

const COMPLETENESS_DISPLAY: Record<CompletenessFilter, string> = {
  all: 'All',
  full: 'Full',
  partial: 'Partial',
  metadata_only: 'Metadata-Only',
};

interface ActiveCaptureBannerItem {
  readonly captureId: number;
  readonly status: string;
  readonly kind?: string;
  readonly targetBookmarkId?: number | null;
  readonly domain?: string;
}

function domainFromUrl(urlStr?: string): string | undefined {
  if (!urlStr) return undefined;
  try {
    return new URL(urlStr).hostname.replace(/^www\./, '');
  } catch {
    return undefined;
  }
}

export const TagDashboard: React.FC = () => {
  const initialUrl = parseDashboardUrl(window.location.pathname, window.location.search);

  const [focusBookmarkId, setFocusBookmarkId] = useState<number | null>(
    initialUrl.focusBookmarkId,
  );
  const [selectedTags, setSelectedTags] = useState<string[]>([...initialUrl.selectedTags]);
  const [tagFilterMode, setTagFilterMode] = useState<TagFilterMode>(initialUrl.tagFilterMode);
  const [completenessFilter, setCompletenessFilter] = useState<CompletenessFilter>(
    initialUrl.completeness,
  );
  const [searchDraft, setSearchDraft] = useState<string>(initialUrl.q);
  const [debouncedQuery, setDebouncedQuery] = useState<string>(initialUrl.q);
  const [sortOrder, setSortOrder] = useState<SortOrder>(initialUrl.sort);

  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [focusedBookmark, setFocusedBookmark] = useState<BookmarkItem | null>(null);
  const [focusNotFound, setFocusNotFound] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [totalMatching, setTotalMatching] = useState(0);
  const [completenessCounts, setCompletenessCounts] = useState<CompletenessCounts>({
    all: 0,
    full: 0,
    partial: 0,
    metadata_only: 0,
  });
  const [allTags, setAllTags] = useState<TagCountItem[]>([]);
  const [failedCaptures, setFailedCaptures] = useState<FailedCaptureItem[]>([]);
  const [opsWarnings, setOpsWarnings] = useState<OpsWarning[]>([]);

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [reextractingIds, setReextractingIds] = useState<Set<number>>(() => new Set());
  const [activeCaptures, setActiveCaptures] = useState<Map<number, ActiveCaptureBannerItem>>(
    () => new Map(),
  );
  const [pendingNewCount, setPendingNewCount] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  const editingCountRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isFirstUrlSyncRef = useRef(true);

  // Refs holding latest filter state for SSE handler without re-subscribing EventSource
  const filterStateRef = useRef({
    focusBookmarkId,
    selectedTags,
    tagFilterMode,
    completenessFilter,
    debouncedQuery,
    sortOrder,
  });
  filterStateRef.current = {
    focusBookmarkId,
    selectedTags,
    tagFilterMode,
    completenessFilter,
    debouncedQuery,
    sortOrder,
  };
  const bookmarksRef = useRef(bookmarks);
  bookmarksRef.current = bookmarks;
  const focusedBookmarkRef = useRef(focusedBookmark);
  focusedBookmarkRef.current = focusedBookmark;

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast(null);
    }, 3500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  // Debounce search input by ~200ms
  useEffect(() => {
    if (searchDraft === debouncedQuery) return;
    const timer = setTimeout(() => {
      setDebouncedQuery(searchDraft);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchDraft, debouncedQuery]);

  // Sync active filters & focus route to URL query params
  useEffect(() => {
    const nextState: DashboardUrlState = {
      focusBookmarkId,
      selectedTags,
      tagFilterMode,
      completeness: completenessFilter,
      q: debouncedQuery,
      sort: sortOrder,
    };
    const nextUrl = buildDashboardUrl(nextState);
    const currentUrl = `${window.location.pathname}${window.location.search}`;
    if (isFirstUrlSyncRef.current) {
      isFirstUrlSyncRef.current = false;
      if (window.location.pathname === '/') {
        window.history.replaceState(null, '', nextUrl);
      }
      return;
    }
    if (nextUrl !== currentUrl) {
      window.history.replaceState(null, '', nextUrl);
    }
  }, [
    focusBookmarkId,
    selectedTags,
    tagFilterMode,
    completenessFilter,
    debouncedQuery,
    sortOrder,
  ]);

  // Support browser back/forward navigation
  useEffect(() => {
    const handlePopState = () => {
      const parsed = parseDashboardUrl(window.location.pathname, window.location.search);
      setFocusBookmarkId(parsed.focusBookmarkId);
      setSelectedTags([...parsed.selectedTags]);
      setTagFilterMode(parsed.tagFilterMode);
      setCompletenessFilter(parsed.completeness);
      setSearchDraft(parsed.q);
      setDebouncedQuery(parsed.q);
      setSortOrder(parsed.sort);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Close mobile drawer on Escape
  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileDrawerOpen]);

  const refreshSidebarMeta = useCallback(async () => {
    const [tagsList, failedList] = await Promise.all([fetchTags(), fetchFailedCaptures()]);
    setAllTags(tagsList);
    setFailedCaptures(failedList);
  }, []);

  // Initial sidebar metadata + status warnings
  useEffect(() => {
    let cancelled = false;
    void refreshSidebarMeta();
    void fetchStatusWarnings().then(({ warnings }) => {
      if (!cancelled) {
        setOpsWarnings(warnings);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [refreshSidebarMeta]);

  // Load feed or deep-linked single Bookmark
  const loadFeed = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        if (focusBookmarkId !== null) {
          const item = await fetchBookmarkById(focusBookmarkId, signal);
          if (signal?.aborted) return;
          setFocusedBookmark(item);
          setFocusNotFound(item === null);
          setLoading(false);
          return;
        }

        const data = await fetchBookmarks(
          {
            tags: selectedTags,
            mode: tagFilterMode,
            completeness: completenessFilter,
            q: debouncedQuery,
            sort: sortOrder,
            limit: 30,
          },
          signal,
        );
        if (signal?.aborted) return;
        setBookmarks([...data.items]);
        setNextCursor(data.nextCursor);
        setTotalMatching(data.totalMatching);
        setCompletenessCounts(data.completenessCounts);
        setPendingNewCount(0);
        setLoading(false);
      } catch {
        if (!signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [
      focusBookmarkId,
      selectedTags,
      tagFilterMode,
      completenessFilter,
      debouncedQuery,
      sortOrder,
    ],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadFeed(controller.signal);
    return () => controller.abort();
  }, [loadFeed]);

  // Live SSE /api/events subscription
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const eventSource = new EventSource('/api/events');

    eventSource.addEventListener('bookmark:capture_updated', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          captureId?: number;
          status?: string;
          kind?: string;
          targetBookmarkId?: number | null;
          canonicalUrl?: string;
          upgraded?: boolean;
        };
        const captureId = data.captureId;
        const status = data.status;
        if (typeof captureId !== 'number' || typeof status !== 'string') return;

        if (status === 'queued' || status === 'extracting' || status === 'summarizing') {
          setActiveCaptures((prev) => {
            const next = new Map(prev);
            next.set(captureId, {
              captureId,
              status,
              kind: data.kind,
              targetBookmarkId: data.targetBookmarkId,
              domain: domainFromUrl(data.canonicalUrl),
            });
            return next;
          });
        } else {
          setActiveCaptures((prev) => {
            if (!prev.has(captureId)) return prev;
            const next = new Map(prev);
            next.delete(captureId);
            return next;
          });

          if (data.kind === 'reextract' && typeof data.targetBookmarkId === 'number') {
            const targetId = data.targetBookmarkId;
            setReextractingIds((prev) => {
              if (!prev.has(targetId)) return prev;
              const next = new Set(prev);
              next.delete(targetId);
              return next;
            });
            if (status === 'completed' && data.upgraded === false) {
              showToast('Re-extract finished — Extraction Completeness unchanged');
            }
          }

          if (status === 'failed' || status === 'dismissed') {
            void fetchFailedCaptures().then(setFailedCaptures);
          }
        }
      } catch {
        // Ignore malformed SSE payload
      }
    });

    eventSource.addEventListener('bookmark:created', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          bookmark?: BookmarkItem;
        };
        const created = data.bookmark;
        if (!created) return;

        void refreshSidebarMeta();
        setCompletenessCounts((prev) => ({
          ...prev,
          all: prev.all + 1,
          [created.completeness]: prev[created.completeness] + 1,
        }));

        const fs = filterStateRef.current;
        const isUnfilteredNewest =
          fs.focusBookmarkId === null &&
          fs.selectedTags.length === 0 &&
          fs.completenessFilter === 'all' &&
          fs.debouncedQuery.trim() === '' &&
          fs.sortOrder === 'newest';
        const isNearTop = (window.scrollY ?? 0) < 80;
        const isEditing = editingCountRef.current > 0;

        if (isUnfilteredNewest && isNearTop && !isEditing) {
          setBookmarks((prev) => {
            if (prev.some((item) => item.id === created.id)) return prev;
            return [created, ...prev];
          });
          setTotalMatching((prev) => prev + 1);
        } else if (fs.focusBookmarkId === null) {
          setPendingNewCount((prev) => prev + 1);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    });

    eventSource.addEventListener('bookmark:updated', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          bookmark?: BookmarkItem;
          upgraded?: boolean;
        };
        const updated = data.bookmark;
        if (!updated) return;

        const previous =
          bookmarksRef.current.find((item) => item.id === updated.id) ??
          (focusedBookmarkRef.current?.id === updated.id ? focusedBookmarkRef.current : null);

        if (previous && previous.completeness !== updated.completeness) {
          setCompletenessCounts((prev) => ({
            ...prev,
            [previous.completeness]: Math.max(0, prev[previous.completeness] - 1),
            [updated.completeness]: prev[updated.completeness] + 1,
          }));
        }

        setBookmarks((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        setFocusedBookmark((prev) => (prev && prev.id === updated.id ? updated : prev));
        setReextractingIds((prev) => {
          if (!prev.has(updated.id)) return prev;
          const next = new Set(prev);
          next.delete(updated.id);
          return next;
        });

        if (data.upgraded) {
          void refreshSidebarMeta();
          showToast(
            `Re-extract upgraded Bookmark to ${COMPLETENESS_DISPLAY[updated.completeness]}`,
          );
        }
      } catch {
        // Ignore malformed SSE payload
      }
    });

    eventSource.addEventListener('bookmark:deleted', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent<string>).data) as {
          bookmarkId?: number;
        };
        const deletedId = data.bookmarkId;
        if (typeof deletedId !== 'number') return;

        setBookmarks((prev) => prev.filter((item) => item.id !== deletedId));
        setFocusedBookmark((prev) => (prev && prev.id === deletedId ? null : prev));
        void refreshSidebarMeta();
      } catch {
        // Ignore malformed SSE payload
      }
    });

    eventSource.addEventListener('bookmark:tags_updated', () => {
      void fetchTags().then(setAllTags);
    });

    return () => {
      eventSource.close();
    };
  }, [refreshSidebarMeta, showToast]);

  const handleToggleTag = (tagName: string) => {
    setFocusBookmarkId(null);
    setSelectedTags((prev) =>
      prev.includes(tagName) ? prev.filter((t) => t !== tagName) : [...prev, tagName],
    );
  };

  const handleSetCompletenessFilter = (value: CompletenessFilter) => {
    setFocusBookmarkId(null);
    setCompletenessFilter(value);
  };

  const handleClearFilters = () => {
    setFocusBookmarkId(null);
    setSelectedTags([]);
    setCompletenessFilter('all');
    setSearchDraft('');
    setDebouncedQuery('');
  };

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const data = await fetchBookmarks({
        tags: selectedTags,
        mode: tagFilterMode,
        completeness: completenessFilter,
        q: debouncedQuery,
        sort: sortOrder,
        cursor: nextCursor,
        limit: 30,
      });
      setBookmarks((prev) => {
        const seen = new Set(prev.map((b) => b.id));
        const appended = data.items.filter((b) => !seen.has(b.id));
        return [...prev, ...appended];
      });
      setNextCursor(data.nextCursor);
      setTotalMatching(data.totalMatching);
      setCompletenessCounts(data.completenessCounts);
    } finally {
      setLoadingMore(false);
    }
  };

  const handleAddTag = async (bookmarkId: number, rawTag: string): Promise<string | null> => {
    const res = await addTagToBookmarkApi(bookmarkId, rawTag);
    if (!res.ok) {
      showToast(res.message);
      return null;
    }
    setBookmarks((prev) => prev.map((b) => (b.id === bookmarkId ? res.bookmark : b)));
    setFocusedBookmark((prev) => (prev && prev.id === bookmarkId ? res.bookmark : prev));
    void fetchTags().then(setAllTags);
    return res.tag;
  };

  const handleRemoveTag = async (bookmarkId: number, tagId: number): Promise<void> => {
    const updated = await removeTagFromBookmarkApi(bookmarkId, tagId);
    setBookmarks((prev) => prev.map((b) => (b.id === bookmarkId ? updated : b)));
    setFocusedBookmark((prev) => (prev && prev.id === bookmarkId ? updated : prev));
    void fetchTags().then(setAllTags);
  };

  const handleRenameOrMergeTag = async (
    tag: TagCountItem,
    targetName: string,
    confirmMerge: boolean,
  ): Promise<void> => {
    const result = await renameOrMergeTagApi(tag.id, targetName, confirmMerge);
    setSelectedTags((prev) => {
      if (!prev.includes(tag.name)) return prev;
      return [...new Set(prev.map((name) => (name === tag.name ? result.tag.name : name)))];
    });
    showToast(
      result.merged
        ? `Merged #${tag.name} into #${result.tag.name}`
        : `Renamed #${tag.name} to #${result.tag.name}`,
    );
    await Promise.all([refreshSidebarMeta(), loadFeed()]);
  };

  const handleDeleteBookmark = async (bookmarkId: number): Promise<void> => {
    const deletedItem =
      bookmarks.find((b) => b.id === bookmarkId) ??
      (focusedBookmark?.id === bookmarkId ? focusedBookmark : null);
    await deleteBookmarkApi(bookmarkId);
    setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    setTotalMatching((prev) => Math.max(0, prev - 1));
    if (deletedItem) {
      setCompletenessCounts((prev) => ({
        ...prev,
        all: Math.max(0, prev.all - 1),
        [deletedItem.completeness]: Math.max(0, prev[deletedItem.completeness] - 1),
      }));
    }
    if (focusBookmarkId === bookmarkId) {
      setFocusBookmarkId(null);
      setFocusedBookmark(null);
    }
    showToast('Bookmark deleted');
    void refreshSidebarMeta();
  };

  const handleReextract = async (bookmarkId: number): Promise<void> => {
    setReextractingIds((prev) => {
      const next = new Set(prev);
      next.add(bookmarkId);
      return next;
    });
    try {
      const res = await triggerReextract(bookmarkId);
      showToast(
        res.alreadyActive
          ? 'Re-extract already in progress'
          : 'Re-extract queued (non-downgrading)',
      );
    } catch {
      setReextractingIds((prev) => {
        const next = new Set(prev);
        next.delete(bookmarkId);
        return next;
      });
      showToast('Failed to enqueue Re-extract');
    }
  };

  const handleRetryFailedCapture = async (captureId: number): Promise<void> => {
    await retryFailedCaptureApi(captureId);
    setFailedCaptures((prev) => prev.filter((c) => c.id !== captureId));
    showToast('Retry LLM queued from checkpoint');
  };

  const handleDismissFailedCapture = async (captureId: number): Promise<void> => {
    await dismissFailedCaptureApi(captureId);
    setFailedCaptures((prev) => prev.filter((c) => c.id !== captureId));
    showToast('Failed Capture dismissed');
  };

  const handleEditingChange = useCallback((editing: boolean) => {
    editingCountRef.current = Math.max(0, editingCountRef.current + (editing ? 1 : -1));
  }, []);

  const activeFilterCount =
    selectedTags.length + (completenessFilter !== 'all' ? 1 : 0);

  const activeCapturesList = [...activeCaptures.values()];

  const sidebarElement = (
    <Sidebar
      completenessCounts={completenessCounts}
      completenessFilter={completenessFilter}
      allTags={allTags}
      selectedTags={selectedTags}
      tagFilterMode={tagFilterMode}
      failedCaptures={failedCaptures}
      opsWarnings={opsWarnings}
      onSetCompletenessFilter={handleSetCompletenessFilter}
      onToggleTag={handleToggleTag}
      onSetTagFilterMode={setTagFilterMode}
      onRenameOrMergeTag={handleRenameOrMergeTag}
      onRetryFailedCapture={handleRetryFailedCapture}
      onDismissFailedCapture={handleDismissFailedCapture}
    />
  );

  return (
    <div className="va-shell">
      {/* Desktop persistent left sidebar */}
      <aside className="va-sidebar" aria-label="Tag and filter sidebar">
        {sidebarElement}
      </aside>

      {/* Mobile slide-over Tags drawer */}
      {mobileDrawerOpen && (
        <div
          className="va-drawer-backdrop"
          onClick={() => setMobileDrawerOpen(false)}
        >
          <div
            className="va-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Browse and filter Tags"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="va-drawer-top">
              <span>Browse &amp; Filter</span>
              <button
                type="button"
                className="va-drawer-close"
                aria-label="Close Tags drawer"
                onClick={() => setMobileDrawerOpen(false)}
              >
                <CloseIcon size={16} />
              </button>
            </div>
            {sidebarElement}
          </div>
        </div>
      )}

      {/* Main Editorial Reading Feed */}
      <main className="va-main">
        <header className="va-topbar">
          <button
            type="button"
            className="va-mobile-filter-btn"
            aria-label="Open Tags drawer"
            onClick={() => setMobileDrawerOpen(true)}
          >
            <TagIcon size={14} />
            <span>Tags</span>
            {activeFilterCount > 0 && (
              <span className="va-mobile-badge">{activeFilterCount}</span>
            )}
            {(failedCaptures.length > 0 || opsWarnings.length > 0) && (
              <span
                className="va-mobile-failed-dot"
                title={
                  failedCaptures.length > 0
                    ? `${failedCaptures.length} Failed Captures`
                    : `${opsWarnings.length} health warnings`
                }
              />
            )}
          </button>

          <div className="va-search-wrap">
            <SearchIcon size={15} className="va-search-icon" />
            <input
              type="text"
              className="va-search-input"
              placeholder="Search Bookmarks, summaries, notes, or domains…"
              value={searchDraft}
              onChange={(e) => {
                setFocusBookmarkId(null);
                setSearchDraft(e.target.value);
              }}
            />
            {searchDraft && (
              <button
                type="button"
                className="va-search-clear"
                onClick={() => {
                  setSearchDraft('');
                  setDebouncedQuery('');
                }}
                aria-label="Clear search"
              >
                <CloseIcon size={14} />
              </button>
            )}
          </div>

          <div className="va-sort-wrap">
            <SlidersIcon size={13} />
            <select
              value={sortOrder}
              onChange={(e) => setSortOrder(e.target.value as SortOrder)}
              aria-label="Sort Bookmarks"
            >
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="title">Title A–Z</option>
            </select>
          </div>
        </header>

        {/* Non-disruptive slim live status banner during active Captures */}
        {activeCapturesList.length > 0 && (
          <div className="va-live-banner" role="status" aria-live="polite">
            <span className="va-live-pulse" />
            <span>
              {activeCapturesList.length === 1
                ? `${
                    activeCapturesList[0]!.kind === 'reextract'
                      ? 'Re-extracting'
                      : 'Capturing'
                  }${activeCapturesList[0]!.domain ? ` ${activeCapturesList[0]!.domain}` : ''} · ${
                    activeCapturesList[0]!.status === 'summarizing'
                      ? 'Summarizing & tagging'
                      : activeCapturesList[0]!.status === 'extracting'
                        ? 'Extracting'
                        : 'Queued'
                  }…`
                : `Processing ${activeCapturesList.length} active Captures…`}
            </span>
          </div>
        )}

        <div className="va-feed-wrap">
          {/* Non-disruptive "N new Bookmarks" pill when scrolled down, filtered, or editing inline */}
          {pendingNewCount > 0 && focusBookmarkId === null && (
            <div className="va-new-pill-wrap">
              <button
                type="button"
                className="va-new-pill"
                onClick={() => {
                  setPendingNewCount(0);
                  window.scrollTo?.({ top: 0, behavior: 'smooth' });
                  void loadFeed();
                }}
              >
                {pendingNewCount} new {pendingNewCount === 1 ? 'Bookmark' : 'Bookmarks'}
              </button>
            </div>
          )}

          {/* Deep-link single-Bookmark focus view (/bookmarks/:id) */}
          {focusBookmarkId !== null ? (
            <div className="va-focus-view">
              <div className="va-focus-bar">
                <button
                  type="button"
                  className="va-back-btn"
                  onClick={() => {
                    setFocusBookmarkId(null);
                    setFocusedBookmark(null);
                    setFocusNotFound(false);
                  }}
                >
                  <ArrowLeftIcon size={14} />
                  <span>Back to all Bookmarks</span>
                </button>
              </div>
              {loading ? (
                <div className="va-empty-state">Loading Bookmark…</div>
              ) : focusNotFound || !focusedBookmark ? (
                <div className="va-empty-state">
                  <p>Bookmark #{focusBookmarkId} was not found.</p>
                  <button
                    type="button"
                    className="va-reset-btn"
                    onClick={() => setFocusBookmarkId(null)}
                  >
                    View all Bookmarks
                  </button>
                </div>
              ) : (
                <div className="va-cards">
                  <BookmarkCard
                    bookmark={focusedBookmark}
                    allTags={allTags}
                    selectedTags={selectedTags}
                    isReextracting={reextractingIds.has(focusedBookmark.id)}
                    isFocused
                    onToggleTag={handleToggleTag}
                    onAddTag={handleAddTag}
                    onRemoveTag={handleRemoveTag}
                    onDelete={handleDeleteBookmark}
                    onReextract={handleReextract}
                    onEditingChange={handleEditingChange}
                  />
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Active filter summary bar */}
              <div className="va-results-meta">
                <span>
                  Showing <strong>{bookmarks.length}</strong> of {totalMatching}{' '}
                  {totalMatching === 1 ? 'Bookmark' : 'Bookmarks'}
                </span>
                {(selectedTags.length > 0 ||
                  completenessFilter !== 'all' ||
                  debouncedQuery.trim() !== '') && (
                  <div className="va-active-chips">
                    {completenessFilter !== 'all' && (
                      <button
                        type="button"
                        className="va-active-chip"
                        onClick={() => setCompletenessFilter('all')}
                      >
                        {COMPLETENESS_DISPLAY[completenessFilter]} <CloseIcon size={11} />
                      </button>
                    )}
                    {selectedTags.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="va-active-chip"
                        onClick={() => handleToggleTag(tag)}
                      >
                        #{tag} <CloseIcon size={11} />
                      </button>
                    ))}
                    {selectedTags.length > 1 && (
                      <button
                        type="button"
                        className="va-active-mode-pill"
                        onClick={() =>
                          setTagFilterMode(tagFilterMode === 'and' ? 'or' : 'and')
                        }
                        title="Click to switch AND/OR matching"
                      >
                        Match: {tagFilterMode.toUpperCase()}
                      </button>
                    )}
                    <button
                      type="button"
                      className="va-clear-link"
                      onClick={handleClearFilters}
                    >
                      Clear all
                    </button>
                  </div>
                )}
              </div>

              {loading ? (
                <div className="va-empty-state">Loading Bookmarks…</div>
              ) : bookmarks.length === 0 ? (
                <div className="va-empty-state">
                  {completenessCounts.all === 0 &&
                  selectedTags.length === 0 &&
                  completenessFilter === 'all' &&
                  !debouncedQuery.trim() ? (
                    <p>
                      No Bookmarks yet. Send a URL to Nia in Telegram to capture your first
                      Bookmark.
                    </p>
                  ) : (
                    <>
                      <p>No Bookmarks match your current filters.</p>
                      <button
                        type="button"
                        className="va-reset-btn"
                        onClick={handleClearFilters}
                      >
                        Reset filters
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <>
                  <section className="va-cards" aria-label="Bookmarks">
                    {bookmarks.map((bookmark) => (
                      <BookmarkCard
                        key={bookmark.id}
                        bookmark={bookmark}
                        allTags={allTags}
                        selectedTags={selectedTags}
                        isReextracting={reextractingIds.has(bookmark.id)}
                        onToggleTag={handleToggleTag}
                        onAddTag={handleAddTag}
                        onRemoveTag={handleRemoveTag}
                        onDelete={handleDeleteBookmark}
                        onReextract={handleReextract}
                        onEditingChange={handleEditingChange}
                      />
                    ))}
                  </section>

                  {nextCursor && (
                    <div className="va-load-more-wrap">
                      <button
                        type="button"
                        className="va-load-more-btn"
                        disabled={loadingMore}
                        onClick={() => void handleLoadMore()}
                      >
                        {loadingMore ? 'Loading…' : 'Load more'}
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </main>

      {toast && (
        <div className="nia-toast" role="status" aria-live="polite">
          <span>{toast}</span>
        </div>
      )}
    </div>
  );
};
