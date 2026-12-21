// THROWAWAY PROTOTYPE (Issue #7) — Variant B: Top Tag Bar + Split Master-Detail Workbench.
// Structural focus: No sidebar — horizontal top Tag chip strip (expandable for 25+ Tags)
// over an ultra-compact left master list paired with a sticky right reading & curation pane.

import React, { useEffect, useMemo, useState } from 'react';
import {
  Search,
  ExternalLink,
  RefreshCw,
  Trash2,
  X,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ArrowLeft,
  MessageSquareText,
  CheckCircle2,
  Clock,
  Globe,
} from 'lucide-react';
import {
  DashboardProps,
  ExtractionCompleteness,
  formatRelativeDate,
  REASON_LABELS,
} from '../types';
import { TagInput } from '../components/TagInput';
import './variant-b.css';

export const VariantB: React.FC<DashboardProps> = ({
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
  onToggleTag,
  onClearTags,
  onSetTagFilterMode,
  onSetCompletenessFilter,
  onSetSearchQuery,
  onSetSortOrder,
  onSelectBookmark,
  onAddTagToBookmark,
  onRemoveTagFromBookmark,
  onDeleteBookmark,
  onReextractBookmark,
  onRetryFailedCapture,
  onDismissFailedCapture,
}) => {
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [failedOpen, setFailedOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  // Tracks whether mobile is currently drilled into detail view
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const activeBookmark = useMemo(() => {
    if (filteredBookmarks.length === 0) return null;
    return (
      filteredBookmarks.find((b) => b.id === selectedBookmarkId) ?? filteredBookmarks[0]
    );
  }, [filteredBookmarks, selectedBookmarkId]);

  // j/k keyboard navigation inside master list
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
      if (!filteredBookmarks.length) return;
      const currentIndex = activeBookmark
        ? filteredBookmarks.findIndex((b) => b.id === activeBookmark.id)
        : 0;
      if (e.key === 'j') {
        const next = filteredBookmarks[Math.min(filteredBookmarks.length - 1, currentIndex + 1)];
        if (next) onSelectBookmark(next.id);
      } else if (e.key === 'k') {
        const prev = filteredBookmarks[Math.max(0, currentIndex - 1)];
        if (prev) onSelectBookmark(prev.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filteredBookmarks, activeBookmark, onSelectBookmark]);

  // Order tags: selected first, then by frequency
  const orderedTags = useMemo(() => {
    const selectedSet = new Set(selectedTags);
    return [...allTags].sort((a, b) => {
      const aSel = selectedSet.has(a.name) ? 1 : 0;
      const bSel = selectedSet.has(b.name) ? 1 : 0;
      if (aSel !== bSel) return bSel - aSel;
      return b.count - a.count;
    });
  }, [allTags, selectedTags]);

  const visibleTopTags = tagsExpanded ? orderedTags : orderedTags.slice(0, 12);

  const selectRow = (id: number) => {
    onSelectBookmark(id);
    setConfirmDeleteId(null);
    setMobileDetailOpen(true);
  };

  return (
    <div className={`vb-shell ${mobileDetailOpen ? 'vb-mobile-detail-active' : ''}`}>
      {/* Slim Top Command Header */}
      <header className="vb-header">
        <div className="vb-header-left">
          <span className="vb-logo">Nia</span>
          <span className="vb-counter">
            {filteredBookmarks.length}/{bookmarks.length}
          </span>
        </div>

        <div className="vb-search-box">
          <Search size={14} className="vb-search-icon" />
          <input
            type="text"
            placeholder="Search Bookmarks, summaries, notes…"
            value={searchQuery}
            onChange={(e) => onSetSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button type="button" className="vb-clear-x" onClick={() => onSetSearchQuery('')}>
              <X size={13} />
            </button>
          )}
        </div>

        <div className="vb-header-controls">
          <div className="vb-segmented" role="group" aria-label="Filter by Extraction Completeness">
            {(['All', 'Full', 'Partial', 'Metadata-Only'] as const).map((level) => (
              <button
                key={level}
                type="button"
                className={completenessFilter === level ? 'is-active' : ''}
                onClick={() => onSetCompletenessFilter(level)}
              >
                {level === 'Metadata-Only' ? 'Meta' : level}
              </button>
            ))}
          </div>

          <select
            className="vb-sort"
            value={sortOrder}
            onChange={(e) => onSetSortOrder(e.target.value as DashboardProps['sortOrder'])}
            aria-label="Sort Bookmarks"
          >
            <option value="newest">Newest</option>
            <option value="oldest">Oldest</option>
            <option value="title">A–Z</option>
          </select>

          {failedCaptures.length > 0 && (
            <div className="vb-failed-wrap">
              <button
                type="button"
                className={`vb-failed-pill ${failedOpen ? 'is-open' : ''}`}
                onClick={() => setFailedOpen((o) => !o)}
              >
                <AlertTriangle size={13} />
                <span>{failedCaptures.length} Failed</span>
              </button>
              {failedOpen && (
                <div className="vb-failed-popover">
                  <div className="vb-failed-pop-title">
                    Failed Captures (pre-LLM checkpointed)
                  </div>
                  {failedCaptures.map((fc) => (
                    <div key={fc.id} className="vb-failed-card">
                      <div className="vb-failed-name">{fc.titleHint}</div>
                      <div className="vb-failed-err">{fc.error}</div>
                      <div className="vb-failed-actions">
                        <button
                          type="button"
                          className="vb-retry-btn"
                          onClick={() => onRetryFailedCapture(fc.id)}
                        >
                          <RefreshCw size={11} /> Retry
                        </button>
                        <button
                          type="button"
                          className="vb-dismiss-btn"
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
        </div>
      </header>

      {/* Horizontal Top Tag Strip */}
      <div className="vb-tagbar">
        <div className="vb-tagbar-inner">
          <div className="vb-tagbar-controls">
            <span className="vb-tagbar-label">Tags</span>
            <div className="vb-andor">
              <button
                type="button"
                className={tagFilterMode === 'AND' ? 'is-active' : ''}
                onClick={() => onSetTagFilterMode('AND')}
                title="Match ALL selected Tags"
              >
                AND
              </button>
              <button
                type="button"
                className={tagFilterMode === 'OR' ? 'is-active' : ''}
                onClick={() => onSetTagFilterMode('OR')}
                title="Match ANY selected Tag"
              >
                OR
              </button>
            </div>
          </div>

          <div className={`vb-tag-strip ${tagsExpanded ? 'is-expanded' : ''}`}>
            {visibleTopTags.map((t) => {
              const active = selectedTags.includes(t.name);
              return (
                <button
                  key={t.name}
                  type="button"
                  className={`vb-tag-chip ${active ? 'is-active' : ''}`}
                  onClick={() => onToggleTag(t.name)}
                >
                  <span>#{t.name}</span>
                  <span className="vb-tag-chip-count">{t.count}</span>
                </button>
              );
            })}

            {orderedTags.length > 12 && (
              <button
                type="button"
                className="vb-tag-more-btn"
                onClick={() => setTagsExpanded((e) => !e)}
              >
                {tagsExpanded ? (
                  <>
                    Show fewer <ChevronUp size={13} />
                  </>
                ) : (
                  <>
                    All {orderedTags.length} Tags <ChevronDown size={13} />
                  </>
                )}
              </button>
            )}

            {selectedTags.length > 0 && (
              <button type="button" className="vb-clear-tags" onClick={onClearTags}>
                Clear ({selectedTags.length})
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Split Master-Detail Workbench */}
      <div className="vb-split">
        {/* Left Master List */}
        <section className="vb-master" aria-label="Bookmark List">
          <div className="vb-master-subbar">
            <span>{filteredBookmarks.length} Bookmarks</span>
            <span className="vb-kbd-hint">j / k to navigate</span>
          </div>

          <div className="vb-list">
            {filteredBookmarks.map((b) => {
              const isSelected = activeBookmark?.id === b.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  className={`vb-row ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => selectRow(b.id)}
                >
                  <div className="vb-row-top">
                    <span className="vb-row-title">{b.title}</span>
                    <span className="vb-row-date">{formatRelativeDate(b.capturedAt)}</span>
                  </div>
                  <div className="vb-row-bottom">
                    <span className="vb-row-domain">{b.domain}</span>
                    <CompletenessBadgeB completeness={b.completeness} compact />
                    {b.userNote && (
                      <span className="vb-row-note-flag" title="Has your Telegram note">
                        <MessageSquareText size={11} />
                      </span>
                    )}
                    <div className="vb-row-tags">
                      {b.tags.slice(0, 3).map((tag) => (
                        <span key={tag} className="vb-row-tag">
                          #{tag}
                        </span>
                      ))}
                      {b.tags.length > 3 && (
                        <span className="vb-row-tag-more">+{b.tags.length - 3}</span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}

            {filteredBookmarks.length === 0 && (
              <div className="vb-empty">
                <p>No matching Bookmarks.</p>
                <button
                  type="button"
                  onClick={() => {
                    onClearTags();
                    onSetCompletenessFilter('All');
                    onSetSearchQuery('');
                  }}
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Right Reading & Curation Pane */}
        <section className="vb-detail" aria-label="Bookmark Reader">
          {activeBookmark ? (
            <div className="vb-detail-inner">
              <div className="vb-mobile-back-bar">
                <button
                  type="button"
                  className="vb-back-btn"
                  onClick={() => setMobileDetailOpen(false)}
                >
                  <ArrowLeft size={15} />
                  <span>Back to Bookmarks</span>
                </button>
              </div>

              <div className="vb-detail-meta">
                <span className="vb-detail-meta-item">
                  <Globe size={13} /> {activeBookmark.domain}
                </span>
                <span className="vb-detail-meta-item">
                  <Clock size={13} /> {formatRelativeDate(activeBookmark.capturedAt)}
                </span>
                <CompletenessBadgeB completeness={activeBookmark.completeness} />
              </div>

              <h1 className="vb-detail-title">{activeBookmark.title}</h1>

              <a
                href={activeBookmark.url}
                target="_blank"
                rel="noreferrer"
                className="vb-url-bar"
              >
                <span className="vb-url-text">{activeBookmark.url}</span>
                <ExternalLink size={13} />
              </a>

              {/* Extraction Completeness Banner */}
              {activeBookmark.completeness !== 'Full' ? (
                <div
                  className={`vb-comp-banner vb-comp-banner-${activeBookmark.completeness.toLowerCase()}`}
                >
                  <div>
                    <div className="vb-comp-banner-title">
                      {activeBookmark.completeness} Capture
                    </div>
                    <div className="vb-comp-banner-desc">
                      {activeBookmark.completenessReason
                        ? REASON_LABELS[activeBookmark.completenessReason]
                        : 'Incomplete primary source content.'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="vb-reextract-btn"
                    onClick={() => onReextractBookmark(activeBookmark.id)}
                  >
                    <RefreshCw size={12} />
                    <span>Re-extract</span>
                  </button>
                </div>
              ) : (
                <div className="vb-comp-banner vb-comp-banner-full">
                  <CheckCircle2 size={14} />
                  <span>Full source content extracted & summarized.</span>
                </div>
              )}

              {/* Summary */}
              <div className="vb-section">
                <div className="vb-section-label">Summary</div>
                <p className="vb-detail-summary">{activeBookmark.summary}</p>
                {activeBookmark.bullets.length > 0 && (
                  <ul className="vb-detail-bullets">
                    {activeBookmark.bullets.map((pt, i) => (
                      <li key={i}>{pt}</li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Verbatim User Note */}
              {activeBookmark.userNote && (
                <div className="vb-section">
                  <div className="vb-section-label">Your Telegram Note</div>
                  <div className="vb-note-card">{activeBookmark.userNote}</div>
                </div>
              )}

              {/* Inline Tag Curation */}
              <div className="vb-section">
                <div className="vb-section-label">
                  Tags ({activeBookmark.tags.length}/5) &middot; click a Tag to filter
                </div>
                <div className="vb-detail-tags">
                  {activeBookmark.tags.map((tag) => (
                    <span
                      key={tag}
                      className={`vb-detail-tag ${selectedTags.includes(tag) ? 'is-selected' : ''}`}
                    >
                      <button
                        type="button"
                        className="vb-detail-tag-btn"
                        onClick={() => onToggleTag(tag)}
                      >
                        #{tag}
                      </button>
                      <button
                        type="button"
                        className="vb-detail-tag-x"
                        onClick={() => onRemoveTagFromBookmark(activeBookmark.id, tag)}
                        title={`Remove #${tag}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <TagInput
                    existingBookmarkTags={activeBookmark.tags}
                    allTags={allTags}
                    onAdd={(raw) => onAddTagToBookmark(activeBookmark.id, raw)}
                  />
                </div>
              </div>

              {/* Curation Footer */}
              <div className="vb-detail-footer">
                {confirmDeleteId === activeBookmark.id ? (
                  <div className="vb-delete-confirm">
                    <span>Permanently delete this Bookmark?</span>
                    <button
                      type="button"
                      className="vb-del-confirm"
                      onClick={() => {
                        onDeleteBookmark(activeBookmark.id);
                        setConfirmDeleteId(null);
                        setMobileDetailOpen(false);
                      }}
                    >
                      Delete Bookmark
                    </button>
                    <button
                      type="button"
                      className="vb-del-cancel"
                      onClick={() => setConfirmDeleteId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="vb-delete-trigger"
                    onClick={() => setConfirmDeleteId(activeBookmark.id)}
                  >
                    <Trash2 size={14} />
                    <span>Delete Bookmark</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="vb-detail-empty">Select a Bookmark to read its summary.</div>
          )}
        </section>
      </div>
    </div>
  );
};

const CompletenessBadgeB: React.FC<{
  completeness: ExtractionCompleteness;
  compact?: boolean;
}> = ({ completeness, compact = false }) => (
  <span className={`vb-badge vb-badge-${completeness.toLowerCase()} ${compact ? 'is-compact' : ''}`}>
    {compact && completeness === 'Metadata-Only' ? 'Meta-Only' : completeness}
  </span>
);
