// THROWAWAY PROTOTYPE (Issue #7) — Floating bottom variant switcher + Seed 10 / Seed 100 controls + live State Inspector.
// Follows .agents/skills/prototype/UI.md (Step 4) & SKILL.md (Rule 5: Surface the state).

import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Database, Smartphone, Monitor, Eye, EyeOff } from 'lucide-react';
import { ExtractionCompleteness, TagFilterMode, VariantKey } from '../types';
import './PrototypeSwitcher.css';

export const VARIANT_META: Record<VariantKey, { label: string; short: string }> = {
  A: { label: 'A (Sidebar + Editorial Feed)', short: 'Sidebar + Feed' },
  B: { label: 'B (Top Tag Bar + Split Master-Detail)', short: 'Master-Detail' },
  C: { label: 'C (Tag Cloud Shelf + Expandable Index)', short: 'Expandable Index' },
};

const ORDER: VariantKey[] = ['A', 'B', 'C'];

interface PrototypeSwitcherProps {
  current: VariantKey;
  onChangeVariant: (next: VariantKey) => void;
  seedSize: 10 | 100;
  onSeed: (size: 10 | 100) => void;
  mobileFrame: boolean;
  onToggleMobileFrame: () => void;
  stateSummary: {
    totalBookmarks: number;
    filteredCount: number;
    failedCount: number;
    totalTags: number;
    selectedTags: string[];
    tagFilterMode: TagFilterMode;
    completenessFilter: ExtractionCompleteness | 'All';
    searchQuery: string;
    selectedBookmarkId: number | null;
    lastAction: string;
  };
}

export const PrototypeSwitcher: React.FC<PrototypeSwitcherProps> = ({
  current,
  onChangeVariant,
  seedSize,
  onSeed,
  mobileFrame,
  onToggleMobileFrame,
  stateSummary,
}) => {
  const [showState, setShowState] = useState(false);

  const cycle = (dir: -1 | 1) => {
    const idx = ORDER.indexOf(current);
    const next = ORDER[(idx + dir + ORDER.length) % ORDER.length];
    onChangeVariant(next);
  };

  useEffect(() => {
    if (!import.meta.env.DEV) return;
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
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        cycle(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        cycle(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current]);

  // Hide in production builds per UI.md Rule 4 (always visible in prototype dev server)
  if (!import.meta.env.DEV) {
    return null;
  }

  return (
    <div className="proto-dock-wrap" role="region" aria-label="Prototype Variant Switcher">
      {showState && (
        <div className="proto-state-popover">
          <div className="proto-state-header">
            <span>PROTOTYPE STATE INSPECTOR</span>
            <span className="proto-state-last">Last action: {stateSummary.lastAction}</span>
          </div>
          <div className="proto-state-grid">
            <div>
              <strong>Variant:</strong> {VARIANT_META[current].label}
            </div>
            <div>
              <strong>Showing:</strong> {stateSummary.filteredCount} / {stateSummary.totalBookmarks} Bookmarks ({stateSummary.totalTags} Tags, {stateSummary.failedCount} Failed Captures)
            </div>
            <div>
              <strong>Active Tags ({stateSummary.tagFilterMode}):</strong>{' '}
              {stateSummary.selectedTags.length > 0 ? stateSummary.selectedTags.join(', ') : 'none'}
            </div>
            <div>
              <strong>Completeness:</strong> {stateSummary.completenessFilter} &middot;{' '}
              <strong>Search:</strong> {stateSummary.searchQuery ? `"${stateSummary.searchQuery}"` : 'empty'} &middot;{' '}
              <strong>Selected ID:</strong> {stateSummary.selectedBookmarkId ?? 'none'}
            </div>
          </div>
        </div>
      )}

      <div className="proto-bar">
        <span className="proto-pill-tag" title="Throwaway UI prototype — never merge to main">
          PROTOTYPE
        </span>

        <div className="proto-nav-group">
          <button
            type="button"
            className="proto-icon-btn"
            onClick={() => cycle(-1)}
            aria-label="Previous variant (Left arrow)"
            title="Previous variant (←)"
          >
            <ChevronLeft size={15} />
          </button>

          <span className="proto-variant-label">{VARIANT_META[current].label}</span>

          <button
            type="button"
            className="proto-icon-btn"
            onClick={() => cycle(1)}
            aria-label="Next variant (Right arrow)"
            title="Next variant (→)"
          >
            <ChevronRight size={15} />
          </button>
        </div>

        <span className="proto-divider" />

        <div className="proto-seed-group" role="group" aria-label="Mock dataset controls">
          <Database size={13} className="proto-muted-icon" />
          <button
            type="button"
            className={`proto-seed-btn ${seedSize === 10 ? 'is-active' : ''}`}
            onClick={() => onSeed(10)}
          >
            Seed 10
          </button>
          <button
            type="button"
            className={`proto-seed-btn ${seedSize === 100 ? 'is-active' : ''}`}
            onClick={() => onSeed(100)}
          >
            Seed 100
          </button>
        </div>

        <span className="proto-divider" />

        <button
          type="button"
          className={`proto-util-btn ${mobileFrame ? 'is-active' : ''}`}
          onClick={onToggleMobileFrame}
          title="Toggle 390px phone viewport simulation"
        >
          {mobileFrame ? <Monitor size={14} /> : <Smartphone size={14} />}
          <span>{mobileFrame ? 'Desktop' : 'Mobile 390px'}</span>
        </button>

        <button
          type="button"
          className={`proto-util-btn ${showState ? 'is-active' : ''}`}
          onClick={() => setShowState((s) => !s)}
          title="Inspect shared prototype state"
        >
          {showState ? <EyeOff size={14} /> : <Eye size={14} />}
          <span>State</span>
        </button>
      </div>
    </div>
  );
};
