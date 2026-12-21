// THROWAWAY PROTOTYPE (Issue #7) — Lightweight inline Tag input using ADR-0006 normalization & active-Tag autocomplete.

import React, { useMemo, useState } from 'react';
import { Plus } from 'lucide-react';
import { normalizeTag, TagCount } from '../types';

interface TagInputProps {
  existingBookmarkTags: string[];
  allTags: TagCount[];
  onAdd: (rawTag: string) => string | null;
  compact?: boolean;
}

export const TagInput: React.FC<TagInputProps> = ({
  existingBookmarkTags,
  allTags,
  onAdd,
  compact = false,
}) => {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [hint, setHint] = useState<string | null>(null);

  const activeNames = useMemo(() => allTags.map((t) => t.name), [allTags]);
  const preview = useMemo(() => (value.trim() ? normalizeTag(value, activeNames) : null), [value, activeNames]);

  const suggestions = useMemo(() => {
    const q = value.trim().toLowerCase().replace(/^#/, '');
    return allTags
      .filter(
        (t) =>
          !existingBookmarkTags.includes(t.name) &&
          (!q || t.name.includes(q))
      )
      .slice(0, 5);
  }, [allTags, existingBookmarkTags, value]);

  const submit = (raw: string) => {
    if (existingBookmarkTags.length >= 5) {
      setHint('Max 5 Tags per Bookmark');
      return;
    }
    const added = onAdd(raw);
    if (!added) {
      setHint('Invalid or filler Tag');
      return;
    }
    setValue('');
    setHint(null);
    setOpen(false);
  };

  if (!open) {
    return (
      <button
        type="button"
        className={`nia-add-tag-trigger ${compact ? 'is-compact' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen(true);
          setHint(null);
        }}
        disabled={existingBookmarkTags.length >= 5}
        title={existingBookmarkTags.length >= 5 ? 'Max 5 Tags per Bookmark (ADR-0006)' : 'Add Tag'}
      >
        <Plus size={12} />
        <span>Tag</span>
      </button>
    );
  }

  return (
    <div
      className="nia-add-tag-box"
      onClick={(e) => e.stopPropagation()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(value);
        }}
        className="nia-add-tag-form"
      >
        <input
          type="text"
          value={value}
          autoFocus
          placeholder="new-tag…"
          onChange={(e) => {
            setValue(e.target.value);
            setHint(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setOpen(false);
              setValue('');
              setHint(null);
            }
          }}
          className="nia-add-tag-input"
        />
        <button type="submit" className="nia-add-tag-save">
          Add
        </button>
        <button
          type="button"
          className="nia-add-tag-cancel"
          onClick={() => {
            setOpen(false);
            setValue('');
            setHint(null);
          }}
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
                  key={s.name}
                  type="button"
                  className="nia-add-tag-sugg-btn"
                  onClick={() => submit(s.name)}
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
