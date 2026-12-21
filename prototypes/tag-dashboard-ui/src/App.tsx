/**
 * THROWAWAY UI PROTOTYPE (Issue #7) — NEVER merge to main.
 * Plan: Three structurally distinct variants of Nia's Tag Dashboard (A: Sidebar + Editorial Feed,
 * B: Top Tag Bar + Split Master-Detail, C: Tag Cloud Shelf + Expandable Index), switchable via
 * ?variant=A|B|C on /prototype/tag-dashboard, sharing in-memory Seed 10 / Seed 100 mock Bookmarks.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  ExtractionCompleteness,
  FailedCapture,
  normalizeTag,
  SortOrder,
  TagCount,
  TagFilterMode,
  VariantKey,
} from './types';
import {
  generateSeed100,
  INITIAL_FAILED_CAPTURES,
  SEED_10_BOOKMARKS,
} from './mockData';
import { VariantA } from './variants/VariantA';
import { VariantB } from './variants/VariantB';
import { VariantC } from './variants/VariantC';
import { PrototypeSwitcher } from './components/PrototypeSwitcher';

function parseVariantFromUrl(): VariantKey {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('variant')?.toUpperCase();
  if (raw === 'A' || raw === 'B' || raw === 'C') return raw;
  return 'A';
}

export const App: React.FC = () => {
  const [variant, setVariant] = useState<VariantKey>(parseVariantFromUrl);
  const [seedSize, setSeedSize] = useState<10 | 100>(10);
  const [bookmarks, setBookmarks] = useState<Bookmark[]>(() => SEED_10_BOOKMARKS);
  const [failedCaptures, setFailedCaptures] = useState<FailedCapture[]>(
    () => INITIAL_FAILED_CAPTURES
  );
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagFilterMode, setTagFilterMode] = useState<TagFilterMode>('AND');
  const [completenessFilter, setCompletenessFilter] = useState<ExtractionCompleteness | 'All'>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState<SortOrder>('newest');
  const [selectedBookmarkId, setSelectedBookmarkId] = useState<number | null>(1);
  const [mobileFrame, setMobileFrame] = useState(false);
  const [lastAction, setLastAction] = useState('Initialized Seed 10');
  const [toast, setToast] = useState<{ message: string; undo?: () => void } | null>(null);

  // Ensure throwaway route + ?variant= stays canonical and reload-stable
  useEffect(() => {
    const url = new URL(window.location.href);
    const needsPath = url.pathname !== '/prototype/tag-dashboard';
    const needsParam = url.searchParams.get('variant') !== variant;
    if (needsPath || needsParam) {
      url.pathname = '/prototype/tag-dashboard';
      url.searchParams.set('variant', variant);
      window.history.replaceState(null, '', url.toString());
    }
  }, [variant]);

  // Listen for browser back/forward
  useEffect(() => {
    const onPopState = () => setVariant(parseVariantFromUrl());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const showToast = (message: string, undo?: () => void) => {
    setToast({ message, undo });
  };

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(t);
  }, [toast]);

  const handleChangeVariant = (next: VariantKey) => {
    setVariant(next);
    setLastAction(`Switched to Variant ${next}`);
  };

  const handleSeed = (size: 10 | 100) => {
    setSeedSize(size);
    const nextList = size === 10 ? SEED_10_BOOKMARKS : generateSeed100();
    setBookmarks(nextList);
    setFailedCaptures(INITIAL_FAILED_CAPTURES);
    setSelectedTags([]);
    setCompletenessFilter('All');
    setSearchQuery('');
    setSelectedBookmarkId(nextList[0]?.id ?? null);
    setLastAction(`Seeded ${size} mock Bookmarks`);
    showToast(`Loaded ${size} mock Bookmarks (Full, Partial, Metadata-Only)`);
  };

  // Derive active Tag counts directly from Bookmarks (0-Bookmark orphan Tags prune automatically per ADR-0006)
  const allTags = useMemo<TagCount[]>(() => {
    const counts = new Map<string, number>();
    for (const b of bookmarks) {
      for (const tag of b.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [bookmarks]);

  // Keep selectedTags clean if a tag gets pruned
  useEffect(() => {
    const activeSet = new Set(allTags.map((t) => t.name));
    setSelectedTags((prev) => {
      const next = prev.filter((t) => activeSet.has(t));
      return next.length === prev.length ? prev : next;
    });
  }, [allTags]);

  const filteredBookmarks = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = bookmarks.filter((b) => {
      if (completenessFilter !== 'All' && b.completeness !== completenessFilter) {
        return false;
      }
      if (selectedTags.length > 0) {
        if (tagFilterMode === 'AND') {
          if (!selectedTags.every((t) => b.tags.includes(t))) return false;
        } else {
          if (!selectedTags.some((t) => b.tags.includes(t))) return false;
        }
      }
      if (q) {
        const hay = [
          b.title,
          b.summary,
          b.bullets.join(' '),
          b.domain,
          b.url,
          b.userNote ?? '',
          b.tags.join(' '),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortOrder === 'title') return a.title.localeCompare(b.title);
      const diff = new Date(b.capturedAt).getTime() - new Date(a.capturedAt).getTime();
      return sortOrder === 'newest' ? diff : -diff;
    });
  }, [bookmarks, completenessFilter, selectedTags, tagFilterMode, searchQuery, sortOrder]);

  const handleToggleTag = (tag: string) => {
    setSelectedTags((prev) => {
      const exists = prev.includes(tag);
      const next = exists ? prev.filter((t) => t !== tag) : [...prev, tag];
      setLastAction(`${exists ? 'Removed' : 'Added'} #${tag} filter`);
      return next;
    });
  };

  const handleAddTagToBookmark = (bookmarkId: number, rawTag: string): string | null => {
    const existingVocab = allTags.map((t) => t.name);
    const normalized = normalizeTag(rawTag, existingVocab);
    if (!normalized) return null;

    setBookmarks((prev) =>
      prev.map((b) => {
        if (b.id !== bookmarkId) return b;
        if (b.tags.includes(normalized) || b.tags.length >= 5) return b;
        return { ...b, tags: [...b.tags, normalized] };
      })
    );
    setLastAction(`Added #${normalized} to Bookmark #${bookmarkId}`);
    return normalized;
  };

  const handleRemoveTagFromBookmark = (bookmarkId: number, tag: string) => {
    setBookmarks((prev) =>
      prev.map((b) =>
        b.id === bookmarkId ? { ...b, tags: b.tags.filter((t) => t !== tag) } : b
      )
    );
    setLastAction(`Removed #${tag} from Bookmark #${bookmarkId} (orphans auto-pruned)`);
  };

  const handleRenameOrMergeTag = (fromTag: string, toRawTag: string) => {
    const existingVocab = allTags.map((t) => t.name).filter((t) => t !== fromTag);
    const target = normalizeTag(toRawTag, existingVocab);
    if (!target || target === fromTag) return;

    const isMerge = allTags.some((t) => t.name === target);
    setBookmarks((prev) =>
      prev.map((b) => {
        if (!b.tags.includes(fromTag)) return b;
        const nextTags = Array.from(new Set(b.tags.map((t) => (t === fromTag ? target : t))));
        return { ...b, tags: nextTags };
      })
    );
    setSelectedTags((prev) =>
      Array.from(new Set(prev.map((t) => (t === fromTag ? target : t))))
    );
    const msg = isMerge
      ? `Merged #${fromTag} into #${target} (orphan #${fromTag} pruned)`
      : `Renamed #${fromTag} → #${target}`;
    setLastAction(msg);
    showToast(msg);
  };

  const handleDeleteBookmark = (bookmarkId: number) => {
    const deleted = bookmarks.find((b) => b.id === bookmarkId);
    if (!deleted) return;
    setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
    setLastAction(`Deleted Bookmark #${bookmarkId}`);
    showToast(`Deleted "${deleted.title.slice(0, 42)}…"`, () => {
      setBookmarks((prev) => [deleted, ...prev]);
      setLastAction(`Restored Bookmark #${bookmarkId}`);
    });
  };

  const handleReextractBookmark = (bookmarkId: number) => {
    const target = bookmarks.find((b) => b.id === bookmarkId);
    if (!target) return;
    // Simulate non-downgrading Re-extract outcome (ADR-0002)
    if (target.completeness === 'Partial' && target.completenessReason === 'no_captions') {
      setBookmarks((prev) =>
        prev.map((b) =>
          b.id === bookmarkId
            ? {
                ...b,
                completeness: 'Full',
                completenessReason: null,
                summary:
                  'Re-extracted after manual captions were published: explores calm interface typography, low-noise visual hierarchy, and fast multi-tag filtering.',
                bullets: [
                  'Prioritize scannable signal over decorative badges.',
                  'Keep curation inline so tagging takes under 2 seconds.',
                ],
              }
            : b
        )
      );
      setLastAction(`Re-extracted #${bookmarkId}: Partial → Full`);
      showToast('Re-extract succeeded: upgraded Partial → Full');
    } else {
      setLastAction(`Re-extracted #${bookmarkId}: source unchanged (kept existing)`);
      showToast(
        `Source still ${target.completeness} (${target.completenessReason ?? 'unchanged'}) — existing Bookmark preserved`
      );
    }
  };

  const handleRetryFailedCapture = (captureId: number) => {
    const fc = failedCaptures.find((f) => f.id === captureId);
    if (!fc) return;
    const promoted: Bookmark = {
      id: Date.now(),
      title: fc.titleHint,
      url: fc.url,
      domain: fc.domain,
      platform: 'web',
      summary:
        'Retried directly from pre-LLM SQLite checkpoint (skipped re-scraping): summarizes core implementation patterns and operational trade-offs.',
      bullets: [
        'Resumed directly at Summarizing & tagging without re-fetching source HTML.',
        'Promoted cleanly from Failed Capture into a tagged Bookmark.',
      ],
      tags: ['systems-design', 'architecture'],
      completeness: fc.completenessPreview,
      completenessReason: null,
      userNote: fc.userNote,
      capturedAt: new Date().toISOString(),
    };
    setFailedCaptures((prev) => prev.filter((f) => f.id !== captureId));
    setBookmarks((prev) => [promoted, ...prev]);
    setSelectedBookmarkId(promoted.id);
    setLastAction(`Retried Failed Capture "${fc.titleHint}" → saved Bookmark`);
    showToast(`Retry succeeded — "${fc.titleHint}" added to Bookmarks`);
  };

  const handleDismissFailedCapture = (captureId: number) => {
    setFailedCaptures((prev) => prev.filter((f) => f.id !== captureId));
    setLastAction(`Dismissed Failed Capture #${captureId}`);
  };

  const sharedProps = {
    bookmarks,
    filteredBookmarks,
    allTags,
    failedCaptures,
    selectedTags,
    tagFilterMode,
    completenessFilter,
    searchQuery,
    sortOrder,
    selectedBookmarkId,
    onToggleTag: handleToggleTag,
    onClearTags: () => {
      setSelectedTags([]);
      setLastAction('Cleared Tag filters');
    },
    onSetTagFilterMode: (mode: TagFilterMode) => {
      setTagFilterMode(mode);
      setLastAction(`Tag filter mode → ${mode}`);
    },
    onSetCompletenessFilter: (val: ExtractionCompleteness | 'All') => {
      setCompletenessFilter(val);
      setLastAction(`Completeness filter → ${val}`);
    },
    onSetSearchQuery: (q: string) => {
      setSearchQuery(q);
      setLastAction(q ? `Search → "${q}"` : 'Cleared search');
    },
    onSetSortOrder: (sort: SortOrder) => {
      setSortOrder(sort);
      setLastAction(`Sort → ${sort}`);
    },
    onSelectBookmark: (id: number | null) => {
      setSelectedBookmarkId(id);
      if (id !== null) setLastAction(`Selected Bookmark #${id}`);
    },
    onAddTagToBookmark: handleAddTagToBookmark,
    onRemoveTagFromBookmark: handleRemoveTagFromBookmark,
    onRenameOrMergeTag: handleRenameOrMergeTag,
    onDeleteBookmark: handleDeleteBookmark,
    onReextractBookmark: handleReextractBookmark,
    onRetryFailedCapture: handleRetryFailedCapture,
    onDismissFailedCapture: handleDismissFailedCapture,
  };

  const content = (
    <>
      {variant === 'A' && <VariantA {...sharedProps} />}
      {variant === 'B' && <VariantB {...sharedProps} />}
      {variant === 'C' && <VariantC {...sharedProps} />}
    </>
  );

  return (
    <div className={mobileFrame ? 'proto-mobile-stage' : ''}>
      {mobileFrame ? (
        <div className="proto-mobile-frame">
          <div className="proto-mobile-notch">390px Mobile Preview</div>
          <div className="proto-mobile-viewport">{content}</div>
        </div>
      ) : (
        content
      )}

      {toast && (
        <div className="proto-toast" role="status">
          <span>{toast.message}</span>
          {toast.undo && (
            <button
              type="button"
              className="proto-toast-undo"
              onClick={() => {
                toast.undo?.();
                setToast(null);
              }}
            >
              Undo
            </button>
          )}
        </div>
      )}

      <PrototypeSwitcher
        current={variant}
        onChangeVariant={handleChangeVariant}
        seedSize={seedSize}
        onSeed={handleSeed}
        mobileFrame={mobileFrame}
        onToggleMobileFrame={() => {
          setMobileFrame((m) => !m);
          setLastAction(!mobileFrame ? 'Switched to Mobile 390px preview' : 'Switched to Desktop viewport');
        }}
        stateSummary={{
          totalBookmarks: bookmarks.length,
          filteredCount: filteredBookmarks.length,
          failedCount: failedCaptures.length,
          totalTags: allTags.length,
          selectedTags,
          tagFilterMode,
          completenessFilter,
          searchQuery,
          selectedBookmarkId,
          lastAction,
        }}
      />
    </div>
  );
};
