import { useEffect, useState } from 'react';

interface CapabilitySummary {
  id: string;
  name: string;
  description: string;
  routePath: string;
}

export function App() {
  const [capabilities, setCapabilities] = useState<CapabilitySummary[]>([]);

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

    return () => {
      cancelled = true;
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
        <header>
          <h1>Nia</h1>
          <p>Tag Dashboard</p>
        </header>
        <p className="nia-empty-state">
          Assistant Shell initialized. Ready for Bookmarks and Tags.
        </p>
      </main>
    </div>
  );
}
