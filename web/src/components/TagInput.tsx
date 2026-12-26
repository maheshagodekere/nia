import React, { useMemo, useState } from 'react';
import { MAX_BOOKMARK_TAGS, normalizeTag, type TagCountItem } from '../lib/types';
import { PlusIcon } from './Icons';

interface TagInputProps {
  readonly existingBookmarkTags: readonly string[];
  readonly allTags: readonly TagCountItem[];
  readonly onAdd: (rawTag: string) => Promise<string | null>;
  readonly onEditingChange?: (editing: boolean) => void;
}

export const TagInput: React.FC<TagInputProps> = ({
  existingBookmarkTags,
  allTags,
  onAdd,
  onEditingChange,
}) => {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const activeNames = useMemo(() => allTags.map((t) => t.name), [allTags]);
  const preview = useMemo(
    () => (value.trim() ? normalizeTag(value, activeNames) : null),
    [value, activeNames],
  );

  const suggestions = useMemo(() => {
    const q = value.trim().toLowerCase().replace(/^#+/, '');
    return allTags
      .filter((t) => !existingBookmarkTags.includes(t.name) && (!q || t.name.includes(q)))
      .slice(0, 5);
  }, [allTags, existingBookmarkTags, value]);

  const setOpenState = (next: boolean) => {
    setOpen(next);
    onEditingChange?.(next);
  };

  const closeInput = () => {
    setOpenState(false);
    setValue('');
    setHint(null);
  };

  const submit = async (raw: string) => {
    if (submitting) return;
    if (existingBookmarkTags.length >= MAX_BOOKMARK_TAGS) {
      setHint(`Max ${MAX_BOOKMARK_TAGS} Tags per Bookmark`);
      return;
    }
    const localNormalized = normalizeTag(raw, activeNames);
    if (!localNormalized) {
      setHint('Invalid or filler Tag');
      return;
    }

    setSubmitting(true);
    try {
      const added = await onAdd(raw);
      if (!added) {
        setHint('Invalid or filler Tag');
        return;
      }
      closeInput();
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) {
    const atLimit = existingBookmarkTags.length >= MAX_BOOKMARK_TAGS;
    return (
      <button
        type="button"
        className="nia-add-tag-trigger"
        onClick={(e) => {
          e.stopPropagation();
          setOpenState(true);
          setHint(null);
        }}
        disabled={atLimit}
        title={atLimit ? `Max ${MAX_BOOKMARK_TAGS} Tags per Bookmark` : 'Add Tag'}
      >
        <PlusIcon size={12} />
        <span>Tag</span>
      </button>
    );
  }

  return (
    <div className="nia-add-tag-box" onClick={(e) => e.stopPropagation()}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(value);
        }}
        className="nia-add-tag-form"
      >
        <input
          type="text"
          value={value}
          autoFocus
          placeholder="new-tag…"
          aria-label="Add Tag name"
          onChange={(e) => {
            setValue(e.target.value);
            setHint(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              closeInput();
            }
          }}
          className="nia-add-tag-input"
        />
        <button type="submit" className="nia-add-tag-save" disabled={submitting}>
          Add
        </button>
        <button
          type="button"
          className="nia-add-tag-cancel"
          aria-label="Cancel add Tag"
          onClick={closeInput}
        >
          ×
        </button>
      </form>
      {(preview || hint || suggestions.length > 0) && (
        <div className="nia-add-tag-dropdown">
          {hint && <div className="nia-add-tag-error">{hint}</div>}
          {preview && !hint && (
            <div className="nia-add-tag-preview">
              Normalized: <code>#{preview}</code>
              {activeNames.includes(preview) ? ' (reuses existing)' : ' (new)'}
            </div>
          )}
          {suggestions.length > 0 && (
            <div className="nia-add-tag-suggestions">
              {suggestions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className="nia-add-tag-sugg-btn"
                  onClick={() => void submit(s.name)}
                >
                  <span>#{s.name}</span>
                  <span className="nia-add-tag-sugg-count">{s.count}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
