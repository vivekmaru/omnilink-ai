import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, RefreshCw } from 'lucide-react';
import { ApiService } from '../services/api';
import { useRoute } from '../hooks/useRoute';
import { linkPath } from '../utils/route';
import { MarkdownRenderer } from './MarkdownRenderer';

export function OfflineReader({ onReconnect }: { onReconnect: () => void }) {
  const [articles, setArticles] = useState(() => ApiService.offlineArticles());
  const [error, setError] = useState(false);
  const enabled = ApiService.isOfflineReadingEnabled();
  const { route, navigate } = useRoute();
  const current = route.name === 'link' ? articles.find(article => article.id === route.id) : undefined;
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
  }, [current?.id]);

  useEffect(() => {
    const refresh = () => setArticles(ApiService.offlineArticles());
    refresh();
    window.addEventListener('online', onReconnect);
    window.addEventListener('storage', refresh);
    window.addEventListener('pageshow', refresh);
    return () => {
      window.removeEventListener('online', onReconnect);
      window.removeEventListener('storage', refresh);
      window.removeEventListener('pageshow', refresh);
    };
  }, [onReconnect]);

  return (
    <main className="min-h-screen bg-[var(--bg)] px-5 sm:px-8 pb-16 text-ink [overflow-wrap:anywhere]">
      <div className="max-w-2xl mx-auto">
        <header className="flex justify-between items-center py-4 mb-6 border-b border-ink/10 text-sm">
          <span className="font-medium">OmniLink · Offline</span>
          <button onClick={onReconnect} className="flex items-center gap-2 py-2 text-accent">
            <RefreshCw className="size-4" /> Reconnect
          </button>
        </header>
        {current ? (
          <article>
            <button onClick={() => navigate('/', { replace: true })} className="flex items-center gap-2 py-2 text-sm text-accent">
              <ArrowLeft className="size-4" /> Offline articles
            </button>
            <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold my-5 outline-none">{current.title}</h1>
            <MarkdownRenderer content={current.markdown} variant="article" offline />
          </article>
        ) : (
          <>
            <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold outline-none">Offline articles</h1>
            <p className="my-3 text-sm text-[var(--ink-muted)]">
              {!enabled
                ? 'Offline reading is turned off. Reconnect to open OmniLink.'
                : articles.length > 0
                  ? 'Read-only copies on this device. Reconnect for the latest versions.'
                  : 'No articles are cached on this device. Reconnect and open a saved article to keep a copy.'}
            </p>
            <ul className="divide-y divide-ink/10">
              {articles.map(article => (
                <li key={article.id}>
                  <button className="text-left py-4 w-full font-medium hover:text-accent" onClick={() => navigate(linkPath(article.id))}>
                    {article.title}
                  </button>
                </li>
              ))}
            </ul>
            {enabled && (
              <button
                className="mt-6 py-3 text-sm text-accent"
                onClick={() => {
                  if (ApiService.disableOfflineReading()) setArticles([]);
                  else setError(true);
                }}
              >
                Turn off offline reading
              </button>
            )}
            {error && enabled && <p role="alert">Couldn’t change this preference. Check browser storage.</p>}
          </>
        )}
      </div>
    </main>
  );
}
