# Nia

Nia is a single-user personal assistant built as a multi-**Capability** **Assistant Shell** whose v1 ships the **Bookmark** **Capability** for capturing URLs into concise, tagged summaries for later recall and browsing.

## Language

**Assistant Shell**:
The shared single-process host that owns transport, authentication, routing, shared infrastructure, and web framing for every registered **Capability**.
_Avoid_: core, framework, runtime, host, plugin host

**Capability**:
A distinct functional domain hosted by Nia's **Assistant Shell** (v1 ships only the **Bookmark** **Capability**).
_Avoid_: plugin, skill, module, tool

**Bookmark**:
A URL saved by the user, together with its source metadata, generated summary, **Extraction Completeness**, and assigned **Tags**.
_Avoid_: link, saved URL, item, entry, summary

**Tag**:
A normalized keyword attached to one or more **Bookmarks** for grouping and filtering.
_Avoid_: label, category, topic

**Capture**:
The stateful lifecycle of turning a submitted URL into a persisted **Bookmark**, moving through visible processing stages from acceptance (`Queued`) through processing to completion at a recorded **Extraction Completeness**.
_Avoid_: ingestion, import, job, capture job

**Extraction Completeness**:
The fidelity of source content retrieved for a **Bookmark**—`Full`, `Partial`, or `Metadata-Only`—paired with a reason whenever primary content is truncated or inaccessible.
_Avoid_: scrape status, quality score, fetch result

**Tag Dashboard**:
The single-user web interface for browsing, filtering by **Tag**, curating, and reading **Bookmarks**.
_Avoid_: web app, portal, admin panel
