import { useEffect, useState } from 'react';

interface CapabilitySummary {
  id: string;
  name: string;
  description: string;
  routePath: string;
}

interface BookmarkTagItem {
  id: number;
  name: string;
}

interface BookmarkItem {
  id: number;
  canonicalUrl: string;
  domain: string;
  title: string;
  summary: string;
  userNote: string | null;
  completeness: 'full' | 'partial' | 'metadata_only';
  completenessReason: string | null;
  tags: BookmarkTagItem[];
  createdAt: number;
}

interface BookmarksResponse {
  items: BookmarkItem[];
  totalMatching: number;
}

const COMPLETENESS_BADGE_LABELS: Record<'partial' | 'metadata_only', string> = {
  partial: 'Partial',
  metadata_only: 'Metadata-Only',
};

export function App() {
  const [capabilities, setCapabilities] = useState<CapabilitySummary[]>([]);
  const [bookmarks, setBookmarks] = useState<BookmarkItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (window.location.pathname === '/') {
      window.history.replaceState(null, '', '/bookmarks');
    }

    let cancelled = false;

    fetch('/api/capabilities')
      .then((res) => (res.ok ? res.json() : { capabilities: [] }))
      .then((data: { capabilities?: CapabilitySummary[] }) => {
        if (!cancelled && Array.isArray(data.capabilities)) {
          setCapabilities(data.capabilities);
        }
      })
      .catch(() => {
        // Keep shell resilient if API is unavailable during standalone preview
      });

    fetch('/api/bookmarks')
      .then((res) => (res.ok ? res.json() : { items: [], totalMatching: 0 }))
      .then((data: Partial<BookmarksResponse>) => {
        if (!cancelled) {
          setBookmarks(Array.isArray(data.items) ? data.items : []);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    let eventSource: EventSource | null = null;
    if (typeof EventSource !== 'undefined') {
      eventSource = new EventSource('/api/events');
      eventSource.addEventListener('bookmark:created', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent<string>).data) as {
            bookmark?: BookmarkItem;
          };
          if (parsed.bookmark) {
            const created = parsed.bookmark;
            setBookmarks((prev) => {
              if (prev.some((item) => item.id === created.id)) return prev;
              return [created, ...prev];
            });
          }
        } catch {
          // Ignore malformed SSE payloads
        }
      });
    }

    return () => {
      cancelled = true;
      eventSource?.close();
    };
  }, []);

  const showCapabilitySwitcher = capabilities.length > 1;

  return (
    <div className="nia-shell">
      {showCapabilitySwitcher && (
        <nav className="nia-capability-nav" aria-label="Capabilities">
          {capabilities.map((cap) => (
            <a key={cap.id} href={cap.routePath}>
              {cap.name}
            </a>
          ))}
        </nav>
      )}
      <main className="nia-tag-dashboard">
        <header className="nia-dashboard-header">
          <h1>Nia</h1>
          <p className="nia-dashboard-subtitle">Tag Dashboard</p>
        </header>

        {loading ? (
          <p className="nia-empty-state">Loading Bookmarks…</p>
        ) : bookmarks.length === 0 ? (
          <p className="nia-empty-state">
            No Bookmarks yet. Send a URL to Nia in Telegram to capture your first Bookmark.
          </p>
        ) : (
          <section className="nia-bookmark-feed" aria-label="Bookmarks">
            {bookmarks.map((bookmark) => (
              <article key={bookmark.id} className="nia-bookmark-card">
                <div className="nia-bookmark-meta">
                  <span className="nia-bookmark-domain">{bookmark.domain}</span>
                  {bookmark.completeness !== 'full' && (
                    <span
                      className={`nia-completeness-badge nia-completeness-${bookmark.completeness}`}
                    >
                      {COMPLETENESS_BADGE_LABELS[bookmark.completeness]}
                    </span>
                  )}
                </div>
                <h2 className="nia-bookmark-title">
                  <a href={bookmark.canonicalUrl} target="_blank" rel="noreferrer">
                    {bookmark.title}
                  </a>
                </h2>
                <p className="nia-bookmark-summary">{bookmark.summary}</p>
                {bookmark.userNote && (
                  <blockquote className="nia-bookmark-note">{bookmark.userNote}</blockquote>
                )}
                {bookmark.tags.length > 0 && (
                  <ul className="nia-bookmark-tags" aria-label="Tags">
                    {bookmark.tags.map((tag) => (
                      <li key={tag.id} className="nia-tag-pill">
                        #{tag.name}
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </section>
        )}
      </main>
    </div>
  );
}
