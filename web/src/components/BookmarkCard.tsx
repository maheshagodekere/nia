import React, { useState } from 'react';
import {
  formatRelativeDate,
  getCompletenessReasonLabel,
  parseSummary,
  type BookmarkItem,
  type TagCountItem,
} from '../lib/types';
import { ExternalLinkIcon, NoteIcon, RefreshIcon, TrashIcon } from './Icons';
import { TagInput } from './TagInput';

interface BookmarkCardProps {
  readonly bookmark: BookmarkItem;
  readonly allTags: readonly TagCountItem[];
  readonly selectedTags: readonly string[];
  readonly isReextracting: boolean;
  readonly isFocused?: boolean;
  readonly onToggleTag: (tagName: string) => void;
  readonly onAddTag: (bookmarkId: number, rawTag: string) => Promise<string | null>;
  readonly onRemoveTag: (bookmarkId: number, tagId: number) => Promise<void>;
  readonly onDelete: (bookmarkId: number) => Promise<void>;
  readonly onReextract: (bookmarkId: number) => Promise<void>;
  readonly onEditingChange?: (editing: boolean) => void;
}

const BADGE_LABELS: Record<'partial' | 'metadata_only', string> = {
  partial: 'Partial',
  metadata_only: 'Metadata-Only',
};

export const BookmarkCard: React.FC<BookmarkCardProps> = ({
  bookmark,
  allTags,
  selectedTags,
  isReextracting,
  isFocused = false,
  onToggleTag,
  onAddTag,
  onRemoveTag,
  onDelete,
  onReextract,
  onEditingChange,
}) => {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const { lead, bullets } = parseSummary(bookmark.summary);
  const reasonLabel = getCompletenessReasonLabel(bookmark.completenessReason);
  const isNonFull = bookmark.completeness !== 'full';

  return (
    <article
      className={`va-card ${isFocused ? 'is-focused' : ''}`}
      data-bookmark-id={bookmark.id}
    >
      <div className="va-card-meta-row">
        <div className="va-card-source">
          <span className="va-domain">{bookmark.domain}</span>
          <span className="va-sep">&middot;</span>
          <span className="va-date">{formatRelativeDate(bookmark.createdAt)}</span>
        </div>

        {/* Full cards remain visually quiet; only Partial & Metadata-Only show exception badges + Re-extract */}
        {isNonFull && (
          <div className="va-card-badges">
            <span
              className={`va-badge va-badge-${bookmark.completeness}`}
              title={reasonLabel ?? undefined}
            >
              <span
                className={`va-dot va-dot-${
                  bookmark.completeness === 'metadata_only' ? 'metadata-only' : 'partial'
                }`}
              />
              {BADGE_LABELS[bookmark.completeness]}
            </span>
            <button
              type="button"
              className={`va-reextract-btn ${isReextracting ? 'is-spinning' : ''}`}
              disabled={isReextracting}
              onClick={() => void onReextract(bookmark.id)}
              title="Attempt non-downgrading Re-extract"
            >
              <RefreshIcon size={11} className={isReextracting ? 'va-spin' : undefined} />
              <span>{isReextracting ? 'Re-extracting…' : 'Re-extract'}</span>
            </button>
          </div>
        )}
      </div>

      <h2 className="va-card-title">
        <a href={bookmark.canonicalUrl} target="_blank" rel="noreferrer">
          {bookmark.title}
          <ExternalLinkIcon size={13} className="va-ext-icon" />
        </a>
      </h2>

      {isNonFull && reasonLabel && (
        <div
          className={`va-reason-note va-reason-${
            bookmark.completeness === 'metadata_only' ? 'metadata-only' : 'partial'
          }`}
        >
          {reasonLabel}
        </div>
      )}

      {lead && <p className="va-summary">{lead}</p>}

      {bullets.length > 0 && (
        <ul className="va-bullets">
          {bullets.map((point, idx) => (
            <li key={idx}>{point}</li>
          ))}
        </ul>
      )}

      {bookmark.userNote && (
        <blockquote className="va-user-note">
          <NoteIcon size={13} />
          <div className="va-user-note-body">
            <span className="va-user-note-label">Your note:</span> {bookmark.userNote}
          </div>
        </blockquote>
      )}

      <div className="va-card-footer">
        <div className="va-card-tags" aria-label="Tags">
          {bookmark.tags.map((tag) => (
            <span
              key={tag.id}
              className={`va-tag-pill ${selectedTags.includes(tag.name) ? 'is-selected' : ''}`}
            >
              <button
                type="button"
                className="va-tag-pill-filter"
                onClick={() => onToggleTag(tag.name)}
              >
                #{tag.name}
              </button>
              <button
                type="button"
                className="va-tag-pill-remove"
                onClick={() => void onRemoveTag(bookmark.id, tag.id)}
                aria-label={`Remove tag ${tag.name}`}
                title={`Remove #${tag.name}`}
              >
                ×
              </button>
            </span>
          ))}
          <TagInput
            existingBookmarkTags={bookmark.tags.map((t) => t.name)}
            allTags={allTags}
            onAdd={(raw) => onAddTag(bookmark.id, raw)}
            onEditingChange={onEditingChange}
          />
        </div>

        <div className="va-card-actions">
          {confirmingDelete ? (
            <div className="va-delete-confirm">
              <span>Delete?</span>
              <button
                type="button"
                className="va-del-yes"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await onDelete(bookmark.id);
                    setConfirmingDelete(false);
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                Confirm
              </button>
              <button
                type="button"
                className="va-del-no"
                onClick={() => setConfirmingDelete(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="va-delete-btn"
              onClick={() => setConfirmingDelete(true)}
              aria-label="Delete Bookmark"
              title="Delete Bookmark"
            >
              <TrashIcon size={14} />
            </button>
          )}
        </div>
      </div>
    </article>
  );
};
