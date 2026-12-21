# Throwaway UI Prototype: Tag Dashboard (Variants A / B / C)

> **THROWAWAY PRIMARY SOURCE — NEVER MERGE TO `main`.**
> Created for [Prototype: Tag Dashboard UI layout, tag filtering, and curation UX](https://github.com/maheshagodekere/nia/issues/7).

## Question Answered

What should Nia's **Tag Dashboard** look and feel like for browsing, filtering by **Tag**, reading **Bookmark** summaries, spotting `Partial` / `Metadata-Only` vs. `Full` **Extraction Completeness**, curating **Tags** inline, and using comfortably on both desktop and mobile?

## Variants Explored (`?variant=A|B|C` on `/prototype/tag-dashboard`)

- **Variant A (`Sidebar + Editorial Feed`) — WINNER:** Persistent left **Tag** sidebar (counts, sidebar search, `AND`/`OR` toggle, inline **Tag** rename/merge, **Extraction Completeness** filters, **Failed Captures** drawer) + warm single-column editorial feed where summaries, bullets, verbatim `userNote` callouts, and inline curation are readable with zero clicks; sidebar collapses to a slide-over drawer on mobile.
- **Variant B (`Top Tag Bar + Split Master-Detail`):** Horizontal top **Tag** chip bar + ultra-compact left master list paired with a sticky right Reading & Curation pane (switches to list → detail on mobile).
- **Variant C (`Tag Cloud Shelf + Expandable Index`):** Single-column frequency-weighted **Tag** cloud shelf + Pinboard-style ultra-dense expandable accordion index.

## Final Verdict & Settled Behavioral Rules

- **Layout Winner:** **Variant A (`Sidebar + Editorial Feed`)**, preserving immediate scannability of full summaries and verbatim `userNote` callouts on desktop and a clean slide-over **Tags** drawer on mobile.
- **Multi-Tag Filtering, Search, URL State & Pagination:** Multi-**Tag** filtering defaults to **`AND` (intersection)** with an explicit `OR` toggle; active filters sync to URL query params (`/bookmarks?tags=...&mode=and|or&completeness=...&q=...&sort=...`) plus `/bookmarks/:id` deep-link focus for Telegram's `Open in Dashboard` button; instant search debounces (~200 ms) against SQLite FTS5 across `title`, `summary`, `userNote`, `domain`/`url`, and **Tags**; feed uses cursor-based "Load more" pagination (30 **Bookmarks** per page, `Newest first` default) while the sidebar displays full-library **Tag** counts.
- **Extraction Completeness & Failed Captures:** Keep `Full` **Bookmarks** visually silent on cards (exception-only badges) while keeping all four filter counts (`All`, `Full`, `Partial`, `Metadata-Only`) in the left sidebar; show amber `Partial` and rose `Metadata-Only` badges with their 1-line structured reason and inline non-downgrading `Re-extract` button; show the sidebar **Failed Captures** alert box (with one-tap `Retry LLM` from pre-LLM checkpoint + `Dismiss`) only when count > 0.
- **Inline Curation & Live SSE (`/api/events`):** Limit v1 editing to inline **Tag** curation (`+ Tag` with active-**Tag** autocomplete + shared ADR-0006 kebab-case normalizer + 5-**Tag** cap, `×` instant remove with 0-**Bookmark** orphan pruning, sidebar inline **Rename / Merge** with 1-click confirmation when merging into an existing **Tag**) and two-step inline hard **Delete** (`Delete? [Confirm] [Cancel]`, no modal). Live `/api/events` SSE renders a slim non-intrusive status banner during active **Captures**, smoothly prepends newly completed **Bookmarks** at the top of an unfiltered `Newest first` view, or shows a clickable `"N new Bookmarks"` pill when scrolled or filtered.

## How to Run

```bash
cd prototypes/tag-dashboard-ui
npm install
npm run dev
```

Open `http://127.0.0.1:5179/prototype/tag-dashboard?variant=A`.
