import { useEffect, useState } from 'react';
import { TagDashboard } from './components/TagDashboard';
import { fetchCapabilities } from './lib/api';
import type { CapabilitySummary } from './lib/types';

export function App() {
  const [capabilities, setCapabilities] = useState<CapabilitySummary[]>([]);

  useEffect(() => {
    if (window.location.pathname === '/') {
      window.history.replaceState(null, '', '/bookmarks');
    }

    let cancelled = false;
    void fetchCapabilities().then((caps) => {
      if (!cancelled) {
        setCapabilities(caps);
      }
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
      <TagDashboard />
    </div>
  );
}
