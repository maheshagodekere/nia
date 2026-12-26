import React, { useMemo, useState } from 'react';
import {
  normalizeTag,
  type CompletenessCounts,
  type CompletenessFilter,
  type FailedCaptureItem,
  type OpsWarning,
  type TagCountItem,
  type TagFilterMode,
} from '../lib/types';
import { AlertIcon, CheckIcon, CloseIcon, PencilIcon, RefreshIcon } from './Icons';

interface SidebarProps {
  readonly completenessCounts: CompletenessCounts;
  readonly completenessFilter: CompletenessFilter;
  readonly allTags: readonly TagCountItem[];
  readonly selectedTags: readonly string[];
  readonly tagFilterMode: TagFilterMode;
  readonly failedCaptures: readonly FailedCaptureItem[];
  readonly opsWarnings: readonly OpsWarning[];
  readonly onSetCompletenessFilter: (value: CompletenessFilter) => void;
  readonly onToggleTag: (tagName: string) => void;
  readonly onSetTagFilterMode: (mode: TagFilterMode) => void;
  readonly onRenameOrMergeTag: (
    tag: TagCountItem,
    targetName: string,
    confirmMerge: boolean,
  ) => Promise<void>;
  readonly onRetryFailedCapture: (captureId: number) => Promise<void>;
  readonly onDismissFailedCapture: (captureId: number) => Promise<void>;
}

const COMPLETENESS_ROWS: ReadonlyArray<{
  readonly key: CompletenessFilter;
  readonly label: string;
  readonly dotClass?: string;
}> = [
  { key: 'all', label: 'All' },
  { key: 'full', label: 'Full', dotClass: 'va-dot-full' },
  { key: 'partial', label: 'Partial', dotClass: 'va-dot-partial' },
  { key: 'metadata_only', label: 'Metadata-Only', dotClass: 'va-dot-metadata-only' },
];

export const Sidebar: React.FC<SidebarProps> = ({
  completenessCounts,
  completenessFilter,
  allTags,
  selectedTags,
  tagFilterMode,
  failedCaptures,
  opsWarnings,
  onSetCompletenessFilter,
  onToggleTag,
  onSetTagFilterMode,
  onRenameOrMergeTag,
  onRetryFailedCapture,
  onDismissFailedCapture,
}) => {
  const [tagSearch, setTagSearch] = useState('');
  const [showFailedPanel, setShowFailedPanel] = useState(false);
  const [renamingTag, setRenamingTag] = useState<TagCountItem | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [pendingMergeTarget, setPendingMergeTarget] = useState<TagCountItem | null>(null);
  const [busyTagId, setBusyTagId] = useState<number | null>(null);

  const visibleSidebarTags = useMemo(() => {
    const q = tagSearch.trim().toLowerCase().replace(/^#+/, '');
    return q ? allTags.filter((t) => t.name.includes(q)) : allTags;
  }, [allTags, tagSearch]);

  const startRename = (tag: TagCountItem) => {
    setRenamingTag(tag);
    setRenameDraft(tag.name);
    setRenameError(null);
    setPendingMergeTarget(null);
  };

  const cancelRename = () => {
    setRenamingTag(null);
    setRenameDraft('');
    setRenameError(null);
    setPendingMergeTarget(null);
  };

  const handleRenameSubmit = async () => {
    if (!renamingTag || busyTagId !== null) return;
    const normalized = normalizeTag(renameDraft, []);
    if (!normalized) {
      setRenameError('Invalid or filler Tag');
      return;
    }
    if (normalized === renamingTag.name) {
      cancelRename();
      return;
    }

    const existingTarget = allTags.find(
      (t) => t.name === normalized && t.id !== renamingTag.id,
    );
    if (existingTarget && (!pendingMergeTarget || pendingMergeTarget.id !== existingTarget.id)) {
      setPendingMergeTarget(existingTarget);
      setRenameError(null);
      return;
    }

    setBusyTagId(renamingTag.id);
    try {
      await onRenameOrMergeTag(renamingTag, normalized, Boolean(existingTarget));
      cancelRename();
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : 'Rename failed');
    } finally {
      setBusyTagId(null);
    }
  };

  return (
    <div className="va-sidebar-inner">
      <div className="va-brand">
        <div className="va-brand-mark">Nia</div>
        <div className="va-brand-sub">
          Tag Dashboard &middot; {completenessCounts.all} Bookmarks
        </div>
      </div>

      {/* Extraction Completeness 4-row filter */}
      <div className="va-side-section">
        <div className="va-side-label">Extraction Completeness</div>
        <div className="va-completeness-stack">
          {COMPLETENESS_ROWS.map((row) => (
            <button
              key={row.key}
              type="button"
              className={`va-comp-row ${completenessFilter === row.key ? 'is-active' : ''}`}
              aria-pressed={completenessFilter === row.key}
              onClick={() => onSetCompletenessFilter(row.key)}
            >
              <span className="va-comp-row-left">
                {row.dotClass && <span className={`va-dot ${row.dotClass}`} />}
                <span>{row.label}</span>
              </span>{' '}
              <span className="va-count-num">{completenessCounts[row.key]}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Conditional Failed Captures alert box — rendered ONLY when count > 0 */}
      {failedCaptures.length > 0 && (
        <div className="va-failed-box" data-testid="failed-captures-box">
          <button
            type="button"
            className="va-failed-toggle"
            aria-expanded={showFailedPanel}
            onClick={() => setShowFailedPanel((open) => !open)}
          >
            <AlertIcon size={14} />
            <span>
              {failedCaptures.length} Failed{' '}
              {failedCaptures.length === 1 ? 'Capture' : 'Captures'}
            </span>
            <span className="va-failed-action">{showFailedPanel ? 'Hide' : 'Review'}</span>
          </button>
          {showFailedPanel && (
            <div className="va-failed-list">
              {failedCaptures.map((fc) => (
                <div key={fc.id} className="va-failed-item">
                  <div className="va-failed-title">{fc.titleHint}</div>
                  <div className="va-failed-domain">{fc.domain}</div>
                  <div className="va-failed-err">
                    {fc.errorMessage ?? fc.errorCode ?? 'LLM summarization failed'}
                  </div>
                  <div className="va-failed-btns">
                    <button
                      type="button"
                      className="va-btn-retry"
                      onClick={() => void onRetryFailedCapture(fc.id)}
                    >
                      <RefreshIcon size={11} /> Retry LLM
                    </button>
                    <button
                      type="button"
                      className="va-btn-dismiss"
                      onClick={() => void onDismissFailedCapture(fc.id)}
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

      {/* Subtle ops health warnings slot (e.g. stale backup, low disk) */}
      {opsWarnings.length > 0 && (
        <div className="va-ops-warnings" role="status" data-testid="ops-warnings">
          {opsWarnings.map((w) => (
            <div key={w.id} className="va-ops-warning-item">
              <AlertIcon size={13} />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Full-library Tags list with AND/OR toggle and inline Rename/Merge */}
      <div className="va-side-section va-side-tags-section">
        <div className="va-side-label-row">
          <span className="va-side-label">Tags ({allTags.length})</span>
          <div className="va-mode-toggle" role="group" aria-label="Multi-tag filter logic">
            <button
              type="button"
              className={tagFilterMode === 'and' ? 'is-active' : ''}
              aria-pressed={tagFilterMode === 'and'}
              onClick={() => onSetTagFilterMode('and')}
              title="Bookmark must have ALL selected Tags"
            >
              AND
            </button>
            <button
              type="button"
              className={tagFilterMode === 'or' ? 'is-active' : ''}
              aria-pressed={tagFilterMode === 'or'}
              onClick={() => onSetTagFilterMode('or')}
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
          aria-label="Filter tags"
          value={tagSearch}
          onChange={(e) => setTagSearch(e.target.value)}
        />

        <div className="va-tag-list">
          {visibleSidebarTags.map((tag) => {
            const active = selectedTags.includes(tag.name);
            const isRenaming = renamingTag?.id === tag.id;

            if (isRenaming) {
              return (
                <div key={tag.id} className="va-tag-rename-wrap">
                  <form
                    className="va-tag-rename-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleRenameSubmit();
                    }}
                  >
                    <input
                      type="text"
                      value={renameDraft}
                      autoFocus
                      aria-label={`Rename tag ${tag.name}`}
                      onChange={(e) => {
                        setRenameDraft(e.target.value);
                        setRenameError(null);
                        setPendingMergeTarget(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') cancelRename();
                      }}
                      placeholder="Rename or merge…"
                    />
                    <button type="submit" title="Save rename or merge" aria-label="Save tag rename">
                      <CheckIcon size={12} />
                    </button>
                    <button
                      type="button"
                      onClick={cancelRename}
                      title="Cancel"
                      aria-label="Cancel tag rename"
                    >
                      <CloseIcon size={12} />
                    </button>
                  </form>
                  {renameError && <div className="va-tag-rename-error">{renameError}</div>}
                  {pendingMergeTarget && (
                    <div className="va-merge-confirm">
                      <span>
                        Merge <strong>#{tag.name}</strong> into{' '}
                        <strong>#{pendingMergeTarget.name}</strong>?
                      </span>
                      <div className="va-merge-confirm-btns">
                        <button
                          type="button"
                          className="va-merge-yes"
                          disabled={busyTagId === tag.id}
                          onClick={() => void handleRenameSubmit()}
                        >
                          Confirm Merge
                        </button>
                        <button
                          type="button"
                          className="va-merge-no"
                          onClick={() => setPendingMergeTarget(null)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            }

            return (
              <div key={tag.id} className={`va-tag-row ${active ? 'is-active' : ''}`}>
                <button
                  type="button"
                  className="va-tag-select-btn"
                  aria-pressed={active}
                  onClick={() => onToggleTag(tag.name)}
                >
                  <span className="va-tag-name">#{tag.name}</span>{' '}
                  <span className="va-count-num">{tag.count}</span>
                </button>
                <button
                  type="button"
                  className="va-tag-rename-btn"
                  onClick={() => startRename(tag)}
                  aria-label={`Rename or merge #${tag.name}`}
                  title={`Rename or merge #${tag.name}`}
                >
                  <PencilIcon size={11} />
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
};
