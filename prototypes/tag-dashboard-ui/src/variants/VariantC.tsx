// THROWAWAY PROTOTYPE (Issue #7) — Variant C: Tag Cloud Shelf + Ultra-Dense Expandable Index.
// Structural focus: Single-column high-density archival table (Pinboard-inspired) with collapsible
// frequency-ordered Tag cloud shelf and inline accordion expansion (compare multiple summaries in place, zero mobile drawers).

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  ChevronRight,
  ChevronDown,
  ExternalLink,
  RefreshCw,
  Trash2,
  X,
  AlertTriangle,
  MessageSquareText,
  Pencil,
  Check,
  ChevronsUpDown,
} from 'lucide-react';
import {
  DashboardProps,
  ExtractionCompleteness,
  formatRelativeDate,
  REASON_LABELS,
} from '../types';
import { TagInput } from '../components/TagInput';
import './variant-c.css';

export const VariantC: React.FC<DashboardProps> = ({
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
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set([1, 3]));
  const [showAllTags, setShowAllTags] = useState(false);
  const [manageTagsMode, setManageTagsMode] = useState(false);
  const [renamingTag, setRenamingTag] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [showFailed, setShowFailed] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  // `/` keyboard shortcut to focus search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const toggleRow = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allExpanded =
    filteredBookmarks.length > 0 &&
    filteredBookmarks.every((b) => expandedIds.has(b.id));

  const toggleAllExpanded = () => {
    if (allExpanded) {
      setExpandedIds(new Set());
    } else {
      setExpandedIds(new Set(filteredBookmarks.map((b) => b.id)));
    }
  };

  const maxTagCount = useMemo(
    () => Math.max(1, ...allTags.map((t) => t.count)),
    [allTags]
  );

  const visibleTags = showAllTags ? allTags : allTags.slice(0, 14);

  const commitRename = () => {
    if (renamingTag && renameDraft.trim()) {
      onRenameOrMergeTag(renamingTag, renameDraft);
    }
    setRenamingTag(null);
    setRenameDraft('');
  };

  return (
    <div className="vc-shell">
      <div className="vc-container">
        {/* Top Command Header */}
        <header className="vc-header">
          <div className="vc-title-row">
            <div className="vc-brand">
              <span className="vc-brand-name">Nia</span>
              <span className="vc-brand-slash">/</span>
              <span className="vc-brand-section">Tag Dashboard</span>
            </div>

            <div className="vc-header-stats">
              <span>{bookmarks.length} Bookmarks</span>
              <span>&middot;</span>
              <span>{allTags.length} Tags</span>
              {failedCaptures.length > 0 && (
                <>
                  <span>&middot;</span>
                  <button
                    type="button"
                    className="vc-failed-inline-btn"
                    onClick={() => setShowFailed((s) => !s)}
                  >
                    <AlertTriangle size={12} />
                    {failedCaptures.length} Failed Captures
                  </button>
                </>
              )}
            </div>
          </div>

          {showFailed && failedCaptures.length > 0 && (
            <div className="vc-failed-strip">
              {failedCaptures.map((fc) => (
                <div key={fc.id} className="vc-failed-row">
                  <div className="vc-failed-info">
                    <strong>{fc.titleHint}</strong>
                    <span> — {fc.error}</span>
                  </div>
                  <div className="vc-failed-btns">
                    <button
                      type="button"
                      className="vc-retry-btn"
                      onClick={() => onRetryFailedCapture(fc.id)}
                    >
                      <RefreshCw size={11} /> Retry
                    </button>
                    <button
                      type="button"
                      className="vc-dismiss-btn"
                      onClick={() => onDismissFailedCapture(fc.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Search + Completeness + Sort */}
          <div className="vc-toolbar">
            <div className="vc-search-wrap">
              <Search size={14} className="vc-search-icon" />
              <input
                ref={searchRef}
                type="text"
                placeholder="Filter by title, summary, note, or domain… (press /)"
                value={searchQuery}
                onChange={(e) => onSetSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="vc-search-clear"
                  onClick={() => onSetSearchQuery('')}
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <div className="vc-comp-pills">
              {(['All', 'Full', 'Partial', 'Metadata-Only'] as const).map((level) => (
                <button
                  key={level}
                  type="button"
                  className={`vc-comp-pill ${completenessFilter === level ? 'is-active' : ''}`}
                  onClick={() => onSetCompletenessFilter(level)}
                >
                  {level}
                </button>
              ))}
            </div>

            <select
              className="vc-sort"
              value={sortOrder}
              onChange={(e) => onSetSortOrder(e.target.value as DashboardProps['sortOrder'])}
            >
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
              <option value="title">Title A–Z</option>
            </select>
          </div>
        </header>

        {/* Collapsible Frequency-Weighted Tag Cloud Shelf */}
        <section className="vc-tag-shelf" aria-label="Tag Cloud">
          <div className="vc-shelf-top">
            <div className="vc-shelf-left">
              <span className="vc-shelf-label">Tag Cloud</span>
              <div className="vc-andor">
                <button
                  type="button"
                  className={tagFilterMode === 'AND' ? 'is-active' : ''}
                  onClick={() => onSetTagFilterMode('AND')}
                >
                  ALL (AND)
                </button>
                <button
                  type="button"
                  className={tagFilterMode === 'OR' ? 'is-active' : ''}
                  onClick={() => onSetTagFilterMode('OR')}
                >
                  ANY (OR)
                </button>
              </div>
              {selectedTags.length > 0 && (
                <button type="button" className="vc-clear-btn" onClick={onClearTags}>
                  Clear {selectedTags.length} selected
                </button>
              )}
            </div>

            <div className="vc-shelf-right">
              <button
                type="button"
                className={`vc-manage-btn ${manageTagsMode ? 'is-active' : ''}`}
                onClick={() => {
                  setManageTagsMode((m) => !m);
                  setRenamingTag(null);
                }}
              >
                <Pencil size={11} />
                <span>{manageTagsMode ? 'Done renaming' : 'Rename / merge'}</span>
              </button>
              {allTags.length > 14 && (
                <button
                  type="button"
                  className="vc-toggle-all-tags"
                  onClick={() => setShowAllTags((s) => !s)}
                >
                  {showAllTags ? 'Show top 14' : `Show all ${allTags.length}`}
                </button>
              )}
            </div>
          </div>

          <div className="vc-cloud">
            {visibleTags.map((t) => {
              const active = selectedTags.includes(t.name);
              const weight = t.count / maxTagCount;
              const tier = weight > 0.65 ? 'lg' : weight > 0.3 ? 'md' : 'sm';

              if (renamingTag === t.name) {
                return (
                  <form
                    key={t.name}
                    className="vc-cloud-rename"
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
                    />
                    <button type="submit" title="Rename or merge">
                      <Check size={11} />
                    </button>
                    <button type="button" onClick={() => setRenamingTag(null)}>
                      <X size={11} />
                    </button>
                  </form>
                );
              }

              return (
                <button
                  key={t.name}
                  type="button"
                  className={`vc-cloud-chip vc-tier-${tier} ${active ? 'is-active' : ''}`}
                  onClick={() => {
                    if (manageTagsMode) {
                      setRenamingTag(t.name);
                      setRenameDraft(t.name);
                    } else {
                      onToggleTag(t.name);
                    }
                  }}
                  title={
                    manageTagsMode
                      ? `Click to rename or merge #${t.name}`
                      : `Filter by #${t.name} (${t.count})`
                  }
                >
                  <span>#{t.name}</span>
                  <span className="vc-cloud-count">{t.count}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Index Controls Strip */}
        <div className="vc-index-bar">
          <span>
            <strong>{filteredBookmarks.length}</strong> Bookmarks shown
            {selectedTags.length > 0 && ` matching ${selectedTags.map((t) => `#${t}`).join(tagFilterMode === 'AND' ? ' + ' : ' | ')}`}
          </span>
          <button
            type="button"
            className="vc-expand-all-btn"
            onClick={toggleAllExpanded}
          >
            <ChevronsUpDown size={13} />
            <span>{allExpanded ? 'Collapse all' : 'Expand all'}</span>
          </button>
        </div>

        {/* Ultra-Dense Expandable Accordion Index */}
        <div className="vc-table" role="list">
          {filteredBookmarks.map((b) => {
            const isOpen = expandedIds.has(b.id);
            return (
              <div
                key={b.id}
                className={`vc-item ${isOpen ? 'is-open' : ''}`}
                role="listitem"
              >
                {/* Compact 1-to-2-line header row */}
                <div
                  className="vc-row-head"
                  onClick={() => toggleRow(b.id)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleRow(b.id);
                    }
                  }}
                >
                  <span className="vc-chevron">
                    {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>

                  <div className="vc-row-main">
                    <div className="vc-row-line1">
                      <span className="vc-row-title">{b.title}</span>
                      <span className="vc-row-domain">{b.domain}</span>
                      {b.userNote && (
                        <span className="vc-note-icon" title={`Note: ${b.userNote}`}>
                          <MessageSquareText size={12} />
                        </span>
                      )}
                    </div>

                    <div className="vc-row-line2">
                      <CompletenessBadgeC completeness={b.completeness} />
                      <div className="vc-inline-tags" onClick={(e) => e.stopPropagation()}>
                        {b.tags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className={`vc-mini-tag ${selectedTags.includes(tag) ? 'is-selected' : ''}`}
                            onClick={() => onToggleTag(tag)}
                          >
                            #{tag}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <span className="vc-row-date">{formatRelativeDate(b.capturedAt)}</span>
                </div>

                {/* Inline Expanded Summary & Curation Drawer */}
                {isOpen && (
                  <div className="vc-drawer">
                    <div className="vc-drawer-url-row">
                      <a href={b.url} target="_blank" rel="noreferrer" className="vc-drawer-link">
                        <span>{b.url}</span>
                        <ExternalLink size={12} />
                      </a>
                      {b.completeness !== 'Full' && (
                        <button
                          type="button"
                          className="vc-reextract-btn"
                          onClick={() => onReextractBookmark(b.id)}
                        >
                          <RefreshCw size={11} />
                          <span>Re-extract</span>
                        </button>
                      )}
                    </div>

                    {b.completenessReason && (
                      <div className={`vc-reason-line vc-reason-${b.completeness.toLowerCase()}`}>
                        {b.completeness}: {REASON_LABELS[b.completenessReason]}
                      </div>
                    )}

                    <p className="vc-drawer-summary">{b.summary}</p>

                    {b.bullets.length > 0 && (
                      <ul className="vc-drawer-bullets">
                        {b.bullets.map((pt, i) => (
                          <li key={i}>{pt}</li>
                        ))}
                      </ul>
                    )}

                    {b.userNote && (
                      <div className="vc-drawer-note">
                        <strong>Your note:</strong> {b.userNote}
                      </div>
                    )}

                    <div className="vc-drawer-curation">
                      <div className="vc-drawer-tags">
                        {b.tags.map((tag) => (
                          <span key={tag} className="vc-edit-tag">
                            <span>#{tag}</span>
                            <button
                              type="button"
                              onClick={() => onRemoveTagFromBookmark(b.id, tag)}
                              aria-label={`Remove #${tag}`}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                        <TagInput
                          existingBookmarkTags={b.tags}
                          allTags={allTags}
                          onAdd={(raw) => onAddTagToBookmark(b.id, raw)}
                          compact
                        />
                      </div>

                      <div className="vc-drawer-delete">
                        {confirmDeleteId === b.id ? (
                          <span className="vc-del-confirm-wrap">
                            <span>Delete?</span>
                            <button
                              type="button"
                              className="vc-del-yes"
                              onClick={() => {
                                onDeleteBookmark(b.id);
                                setConfirmDeleteId(null);
                              }}
                            >
                              Yes
                            </button>
                            <button
                              type="button"
                              className="vc-del-no"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              No
                            </button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="vc-del-btn"
                            onClick={() => setConfirmDeleteId(b.id)}
                          >
                            <Trash2 size={13} /> Delete
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {filteredBookmarks.length === 0 && (
            <div className="vc-empty">
              No Bookmarks match these filters.{' '}
              <button
                type="button"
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
    </div>
  );
};

const CompletenessBadgeC: React.FC<{ completeness: ExtractionCompleteness }> = ({
  completeness,
}) => (
  <span className={`vc-badge vc-badge-${completeness.toLowerCase()}`}>
    {completeness}
  </span>
);
