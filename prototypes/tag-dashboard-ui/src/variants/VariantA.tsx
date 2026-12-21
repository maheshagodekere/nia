// THROWAWAY PROTOTYPE (Issue #7) — Variant A: Sidebar + Editorial Reading Feed.
// Structural focus: Persistent left Tag sidebar with counts + inline Tag rename/merge,
// paired with a generous single-column editorial reading feed where summaries & notes are immediately readable.

import React, { useMemo, useState } from 'react';
import {
  Search,
  ExternalLink,
  RefreshCw,
  Trash2,
  X,
  SlidersHorizontal,
  AlertTriangle,
  Pencil,
  Check,
  MessageSquareText,
  Tag as TagIcon,
} from 'lucide-react';
import {
  DashboardProps,
  ExtractionCompleteness,
  formatRelativeDate,
  REASON_LABELS,
} from '../types';
import { TagInput } from '../components/TagInput';
import './variant-a.css';

export const VariantA: React.FC<DashboardProps> = ({
  bookmarks,
  filteredBookmarks,
  allTags,
  failedCaptures,
  selectedTags,
  tagFilterMode,
  completenessFilter,
  searchQuery,
  sortOrder,
  onToggleTag,
  onClearTags,
  onSetTagFilterMode,
  onSetCompletenessFilter,
  onSetSearchQuery,
  onSetSortOrder,
  onAddTagToBookmark,
  onRemoveTagFromBookmark,
  onRenameOrMergeTag,
  onDeleteBookmark,
  onReextractBookmark,
  onRetryFailedCapture,
  onDismissFailedCapture,
}) => {
  const [tagSearch, setTagSearch] = useState('');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [renamingTag, setRenamingTag] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [showFailedPanel, setShowFailedPanel] = useState(false);

  const visibleSidebarTags = useMemo(() => {
    const q = tagSearch.trim().toLowerCase();
    return q ? allTags.filter((t) => t.name.includes(q)) : allTags;
  }, [allTags, tagSearch]);

  const countsByCompleteness = useMemo(() => {
    const counts = { All: bookmarks.length, Full: 0, Partial: 0, 'Metadata-Only': 0 };
    for (const b of bookmarks) counts[b.completeness] += 1;
    return counts;
  }, [bookmarks]);

  const startRename = (tag: string) => {
    setRenamingTag(tag);
    setRenameDraft(tag);
  };

  const commitRename = () => {
    if (renamingTag && renameDraft.trim()) {
      onRenameOrMergeTag(renamingTag, renameDraft);
    }
    setRenamingTag(null);
    setRenameDraft('');
  };

  const sidebarContent = (
    <div className="va-sidebar-inner">
      <div className="va-brand">
        <div className="va-brand-mark">Nia</div>
        <div className="va-brand-sub">Tag Dashboard &middot; {bookmarks.length} Bookmarks</div>
      </div>

      {/* Extraction Completeness quick filter */}
      <div className="va-side-section">
        <div className="va-side-label">Extraction Completeness</div>
        <div className="va-completeness-stack">
          {(['All', 'Full', 'Partial', 'Metadata-Only'] as const).map((level) => (
            <button
              key={level}
              type="button"
              className={`va-comp-row ${completenessFilter === level ? 'is-active' : ''}`}
              onClick={() => onSetCompletenessFilter(level)}
            >
              <span className="va-comp-row-left">
                {level !== 'All' && (
                  <span className={`va-dot va-dot-${level.toLowerCase()}`} />
                )}
                <span>{level}</span>
              </span>
              <span className="va-count-num">{countsByCompleteness[level]}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Failed Captures alert (ADR-0006 pre-LLM checkpointed) */}
      {failedCaptures.length > 0 && (
        <div className="va-failed-box">
          <button
            type="button"
            className="va-failed-toggle"
            onClick={() => setShowFailedPanel((s) => !s)}
          >
            <AlertTriangle size={14} />
            <span>{failedCaptures.length} Failed Captures</span>
            <span className="va-failed-action">{showFailedPanel ? 'Hide' : 'Review'}</span>
          </button>
          {showFailedPanel && (
            <div className="va-failed-list">
              {failedCaptures.map((fc) => (
                <div key={fc.id} className="va-failed-item">
                  <div className="va-failed-title">{fc.titleHint}</div>
                  <div className="va-failed-err">{fc.error}</div>
                  <div className="va-failed-btns">
                    <button
                      type="button"
                      className="va-btn-retry"
                      onClick={() => onRetryFailedCapture(fc.id)}
                    >
                      <RefreshCw size={11} /> Retry LLM
                    </button>
                    <button
                      type="button"
                      className="va-btn-dismiss"
                      onClick={() => onDismissFailedCapture(fc.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tags list */}
      <div className="va-side-section va-side-tags-section">
        <div className="va-side-label-row">
          <span className="va-side-label">Tags ({allTags.length})</span>
          <div className="va-mode-toggle" role="group" aria-label="Multi-tag filter logic">
            <button
              type="button"
              className={tagFilterMode === 'AND' ? 'is-active' : ''}
              onClick={() => onSetTagFilterMode('AND')}
              title="Bookmark must have ALL selected Tags"
            >
              AND
            </button>
            <button
              type="button"
              className={tagFilterMode === 'OR' ? 'is-active' : ''}
              onClick={() => onSetTagFilterMode('OR')}
              title="Bookmark can have ANY selected Tag"
            >
              OR
            </button>
          </div>
        </div>

        <input
          type="text"
          className="va-tag-search"
          placeholder="Filter tags…"
          value={tagSearch}
          onChange={(e) => setTagSearch(e.target.value)}
        />

        <div className="va-tag-list">
          {visibleSidebarTags.map((t) => {
            const active = selectedTags.includes(t.name);
            const isRenaming = renamingTag === t.name;

            if (isRenaming) {
              return (
                <form
                  key={t.name}
                  className="va-tag-rename-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    commitRename();
                  }}
                >
                  <input
                    type="text"
                    value={renameDraft}
                    autoFocus
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setRenamingTag(null);
                    }}
                    placeholder="Rename or merge…"
                  />
                  <button type="submit" title="Save rename/merge">
                    <Check size={12} />
                  </button>
                  <button type="button" onClick={() => setRenamingTag(null)} title="Cancel">
                    <X size={12} />
                  </button>
                </form>
              );
            }

            return (
              <div key={t.name} className={`va-tag-row ${active ? 'is-active' : ''}`}>
                <button
                  type="button"
                  className="va-tag-select-btn"
                  onClick={() => onToggleTag(t.name)}
                >
                  <span className="va-tag-name">#{t.name}</span>
                  <span className="va-count-num">{t.count}</span>
                </button>
                <button
                  type="button"
                  className="va-tag-rename-btn"
                  onClick={() => startRename(t.name)}
                  title={`Rename or merge #${t.name}`}
                >
                  <Pencil size={11} />
                </button>
              </div>
            );
          })}
          {visibleSidebarTags.length === 0 && (
            <div className="va-empty-tags">No matching Tags</div>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="va-shell">
      {/* Desktop sidebar */}
      <aside className="va-sidebar">{sidebarContent}</aside>

      {/* Mobile slide-over drawer */}
      {mobileDrawerOpen && (
        <div className="va-drawer-backdrop" onClick={() => setMobileDrawerOpen(false)}>
          <div className="va-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="va-drawer-top">
              <span>Browse & Filter</span>
              <button
                type="button"
                className="va-drawer-close"
                onClick={() => setMobileDrawerOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            {sidebarContent}
          </div>
        </div>
      )}

      {/* Main Editorial Reading Feed */}
      <main className="va-main">
        <header className="va-topbar">
          <button
            type="button"
            className="va-mobile-filter-btn"
            onClick={() => setMobileDrawerOpen(true)}
          >
            <TagIcon size={14} />
            <span>Tags</span>
            {(selectedTags.length > 0 || completenessFilter !== 'All') && (
              <span className="va-mobile-badge">
                {selectedTags.length + (completenessFilter !== 'All' ? 1 : 0)}
              </span>
            )}
          </button>

          <div className="va-search-wrap">
            <Search size={15} className="va-search-icon" />
            <input
              type="text"
              className="va-search-input"
              placeholder="Search Bookmarks, summaries, notes, or domains…"
              value={searchQuery}
              onChange={(e) => onSetSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="va-search-clear"
                onClick={() => onSetSearchQuery('')}
                aria-label="Clear search"
              >
                <X size={14} />
              </button>
            )}
          </div>

          <div className="va-sort-wrap">
            <SlidersHorizontal size={13} />
            <select
              value={sortOrder}
              onChange={(e) => onSetSortOrder(e.target.value as DashboardProps['sortOrder'])}
              aria-label="Sort Bookmarks"
            >
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
              <option value="title">Title A–Z</option>
            </select>
          </div>
        </header>

        {/* Active filter bar */}
        <div className="va-feed-wrap">
          <div className="va-results-meta">
            <span>
              Showing <strong>{filteredBookmarks.length}</strong> of {bookmarks.length} Bookmarks
            </span>
            {(selectedTags.length > 0 || completenessFilter !== 'All' || searchQuery) && (
              <div className="va-active-chips">
                {completenessFilter !== 'All' && (
                  <button
                    type="button"
                    className="va-active-chip"
                    onClick={() => onSetCompletenessFilter('All')}
                  >
                    {completenessFilter} <X size={11} />
                  </button>
                )}
                {selectedTags.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="va-active-chip"
                    onClick={() => onToggleTag(tag)}
                  >
                    #{tag} <X size={11} />
                  </button>
                ))}
                {selectedTags.length > 1 && (
                  <button
                    type="button"
                    className="va-active-mode-pill"
                    onClick={() => onSetTagFilterMode(tagFilterMode === 'AND' ? 'OR' : 'AND')}
                    title="Click to switch AND/OR matching"
                  >
                    Match: {tagFilterMode}
                  </button>
                )}
                <button
                  type="button"
                  className="va-clear-link"
                  onClick={() => {
                    onClearTags();
                    onSetCompletenessFilter('All');
                    onSetSearchQuery('');
                  }}
                >
                  Clear all
                </button>
              </div>
            )}
          </div>

          {/* Editorial Bookmark Cards */}
          <div className="va-cards">
            {filteredBookmarks.map((b) => (
              <article key={b.id} className="va-card">
                <div className="va-card-meta-row">
                  <div className="va-card-source">
                    <span className="va-domain">{b.domain}</span>
                    <span className="va-sep">&middot;</span>
                    <span className="va-date">{formatRelativeDate(b.capturedAt)}</span>
                  </div>

                  <div className="va-card-badges">
                    <CompletenessBadgeA
                      completeness={b.completeness}
                      reason={b.completenessReason}
                    />
                    {b.completeness !== 'Full' && (
                      <button
                        type="button"
                        className="va-reextract-btn"
                        onClick={() => onReextractBookmark(b.id)}
                        title="Attempt non-downgrading Re-extract"
                      >
                        <RefreshCw size={11} />
                        <span>Re-extract</span>
                      </button>
                    )}
                  </div>
                </div>

                <h2 className="va-card-title">
                  <a href={b.url} target="_blank" rel="noreferrer">
                    {b.title}
                    <ExternalLink size={13} className="va-ext-icon" />
                  </a>
                </h2>

                {b.completenessReason && (
                  <div className={`va-reason-note va-reason-${b.completeness.toLowerCase()}`}>
                    {REASON_LABELS[b.completenessReason]}
                  </div>
                )}

                <p className="va-summary">{b.summary}</p>

                {b.bullets.length > 0 && (
                  <ul className="va-bullets">
                    {b.bullets.map((pt, idx) => (
                      <li key={idx}>{pt}</li>
                    ))}
                  </ul>
                )}

                {b.userNote && (
                  <div className="va-user-note">
                    <MessageSquareText size={13} />
                    <div>
                      <span className="va-user-note-label">Your note:</span> {b.userNote}
                    </div>
                  </div>
                )}

                <div className="va-card-footer">
                  <div className="va-card-tags">
                    {b.tags.map((tag) => (
                      <span
                        key={tag}
                        className={`va-tag-pill ${selectedTags.includes(tag) ? 'is-selected' : ''}`}
                      >
                        <button
                          type="button"
                          className="va-tag-pill-filter"
                          onClick={() => onToggleTag(tag)}
                        >
                          #{tag}
                        </button>
                        <button
                          type="button"
                          className="va-tag-pill-remove"
                          onClick={() => onRemoveTagFromBookmark(b.id, tag)}
                          aria-label={`Remove tag ${tag}`}
                          title={`Remove #${tag}`}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                    <TagInput
                      existingBookmarkTags={b.tags}
                      allTags={allTags}
                      onAdd={(raw) => onAddTagToBookmark(b.id, raw)}
                    />
                  </div>

                  <div className="va-card-actions">
                    {confirmDeleteId === b.id ? (
                      <div className="va-delete-confirm">
                        <span>Delete?</span>
                        <button
                          type="button"
                          className="va-del-yes"
                          onClick={() => {
                            onDeleteBookmark(b.id);
                            setConfirmDeleteId(null);
                          }}
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          className="va-del-no"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="va-delete-btn"
                        onClick={() => setConfirmDeleteId(b.id)}
                        title="Delete Bookmark"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </article>
            ))}

            {filteredBookmarks.length === 0 && (
              <div className="va-empty-state">
                <p>No Bookmarks match your current filters.</p>
                <button
                  type="button"
                  className="va-reset-btn"
                  onClick={() => {
                    onClearTags();
                    onSetCompletenessFilter('All');
                    onSetSearchQuery('');
                  }}
                >
                  Reset filters
                </button>
              </div>
            )}
          </div>
        </div>
      </main>
    </div>
  );
};

const CompletenessBadgeA: React.FC<{
  completeness: ExtractionCompleteness;
  reason: DashboardProps['bookmarks'][number]['completenessReason'];
}> = ({ completeness, reason }) => (
  <span
    className={`va-badge va-badge-${completeness.toLowerCase()}`}
    title={reason ? REASON_LABELS[reason] : 'Full source content extracted'}
  >
    <span className={`va-dot va-dot-${completeness.toLowerCase()}`} />
    {completeness}
  </span>
);
