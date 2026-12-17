import React, { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import type { LinkItem } from '../types';

interface LinkListViewProps {
  links: LinkItem[];
  selectedIds: string[];
  onToggleSelectId: (id: string) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  onOpenDetail: (link: LinkItem) => void;
  onToggleFavorite: (id: string, current: boolean) => void;
}

const action = 'inline-flex size-9 items-center justify-center rounded-md hover:bg-raised hover:text-accent focus-visible:outline-accent';
const checkbox = 'size-4 cursor-pointer accent-accent focus-visible:outline-accent';
const statusLabels = { read: 'Read', reading: 'Reading', unread: 'Unread' };

// Keep clipboard feedback local so copying a URL doesn't redraw the entire list.
function CopyLink({ url, title }: { url: string; title: string }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  useEffect(() => {
    if (!result) return;
    const timeout = window.setTimeout(() => setResult(null), 2000);
    return () => window.clearTimeout(timeout);
  }, [result]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setResult('copied');
    } catch {
      setResult('failed');
    }
  }

  return (
    <button type="button" onClick={copy} className={result === 'copied' ? action : `${action} list-copy`} title="Copy link" aria-label={`Copy link for ${title}`}>
      {result === 'copied' ? <Check className="size-4 text-accent" /> : null}
      {result && (
        <span role="status" className={result === 'copied' ? 'sr-only' : 'absolute right-full z-10 rounded-md bg-ink px-2 py-1 whitespace-nowrap text-surface'}>
          {result === 'copied' ? 'Link copied' : 'Couldn’t copy link'}
        </span>
      )}
    </button>
  );
}

type RowActions = Pick<LinkListViewProps, 'onOpenDetail' | 'onToggleSelectId' | 'onToggleFavorite'>;
type RowProps = RowActions & { link: LinkItem; isSelected: boolean };

const BookmarkRow = memo(function BookmarkRow({
  link, isSelected, onOpenDetail, onToggleSelectId, onToggleFavorite,
}: RowProps) {
  const title = link.title || link.url;
  const status = statusLabels[link.readStatus] ?? 'Unread';
  const summary = link.summary?.tldr || link.aiSummary?.tldr || link.description || link.url;
  const tags = link.tags?.join(', ');
  return (
    <tr
      role="row"
      onClick={() => onOpenDetail(link)}
      className={isSelected ? 'cursor-pointer bg-accent/10' : 'cursor-pointer hover:bg-accent/5'}
    >
      <td role="cell" onClick={(event) => event.stopPropagation()}>
        <label className="flex h-10 cursor-pointer items-center justify-center">
          <input
            type="checkbox"
            aria-label={`Select ${title}`}
            checked={isSelected}
            onChange={() => onToggleSelectId(link.id)}
            className={checkbox}
          />
        </label>
      </td>
      <td role="cell" onClick={(event) => event.stopPropagation()}>
        <button
          type="button"
          className={`${action} list-star ${link.isFavorite ? 'text-amber-600 dark:text-amber-400' : ''}`}
          aria-label={`Star ${title}`}
          aria-pressed={!!link.isFavorite}
          title={link.isFavorite ? 'Remove star' : 'Star'}
          onClick={() => onToggleFavorite(link.id, !!link.isFavorite)}
        />
      </td>
      <td role="cell" className="py-3 pr-1 pl-1 @xl:pr-6 @xl:pl-3">
        <button
          type="button"
          title={title}
          className="line-clamp-2 min-h-6 w-full text-left text-sm font-semibold wrap-anywhere text-ink hover:text-accent focus-visible:outline-accent @xl:line-clamp-1 @xl:text-[0.9375rem]"
        >
          {title}
        </button>
        <p className="mt-0.5 truncate @xl:text-[0.8125rem]">
          <span className="@xl:hidden">{status} · </span>
          {link.feedTitle && `${link.feedTitle} · `}
          {summary}
        </p>
      </td>
      <td role="cell" className="hidden truncate pr-4 @3xl:table-cell" title={link.category}>
        {link.category || '—'}
      </td>
      <td role="cell" className="hidden truncate pr-4 @5xl:table-cell" title={tags}>
        {tags || '—'}
      </td>
      <td role="cell" className={`hidden font-medium @xl:table-cell ${link.readStatus === 'reading' ? 'text-accent' : ''}`}>
        {status}
      </td>
      <td role="cell" className="relative @md:pr-2" onClick={(event) => event.stopPropagation()}>
        <CopyLink url={link.url} title={title} />
        <a href={link.url} target="_blank" rel="noopener noreferrer" className={`${action} list-external`}
          aria-label={`Open ${title} in a new tab`} title="Open in a new tab" />
      </td>
    </tr>
  );
});

// Keep every title and control in the document for browser Find and keyboard
// navigation. Each group shares a single offscreen layout boundary.
const groupSize = 32;

export function LinkListView(props: LinkListViewProps) {
  const { links, selectedIds, onSelectAll, onClearSelection } = props;
  const selected = useMemo(() => new Set(selectedIds), [selectedIds]);
  const allSelected = links.length > 0 && selected.size === links.length;

  // App callbacks capture the current library and route. As in LinkGrid,
  // keep their identities stable while dispatching to the latest handlers.
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  const actions = useMemo<RowActions>(() => ({
    onOpenDetail: link => latest.current.onOpenDetail(link),
    onToggleSelectId: id => latest.current.onToggleSelectId(id),
    onToggleFavorite: (id, current) => latest.current.onToggleFavorite(id, current),
  }), []);

  const groups = useMemo(() => {
    const bodies = [];
    for (let start = 0; start < links.length; start += groupSize) {
      const rows = links.slice(start, start + groupSize);
      bodies.push(
        <tbody role="rowgroup" key={start} style={{ '--row-count': rows.length } as React.CSSProperties}>
          {rows.map(link => (
            <BookmarkRow key={link.id} link={link} isSelected={selected.has(link.id)} {...actions} />
          ))}
        </tbody>
      );
    }
    return bodies;
  }, [links, selected, actions]);

  return (
    <div className="@container rounded-xl border border-(--card-border) bg-surface text-xs text-(--ink-muted)">
      {/* Explicit roles preserve table semantics when rows use CSS Grid for layout. */}
      <table role="table" aria-label="Bookmarks" className="bookmark-list w-full text-left">
        <thead role="rowgroup" className="border-b border-(--card-border) [&_th]:font-medium">
          <tr role="row">
            <th role="columnheader" scope="col">
              <label className="flex h-10 cursor-pointer items-center justify-center">
                <input
                  type="checkbox"
                  aria-label="Select all bookmarks"
                  className={checkbox}
                  checked={allSelected}
                  ref={(node) => {
                    if (node) node.indeterminate = selected.size > 0 && !allSelected;
                  }}
                  onChange={allSelected ? onClearSelection : onSelectAll}
                />
              </label>
            </th>
            <th role="columnheader" scope="col" aria-label="Starred" />
            <th role="columnheader" scope="col" className="pl-1 @xl:pl-3">Title</th>
            <th role="columnheader" scope="col" className="hidden @3xl:table-cell">Category</th>
            <th role="columnheader" scope="col" className="hidden @5xl:table-cell">Tags</th>
            <th role="columnheader" scope="col" className="hidden @xl:table-cell">Status</th>
            <th role="columnheader" scope="col" className="@md:pr-3 @md:text-right">
              <span className="sr-only @md:not-sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        {groups}
      </table>
    </div>
  );
}
