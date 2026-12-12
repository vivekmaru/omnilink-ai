import React, { useLayoutEffect, useRef, useState } from 'react';
import { ExternalLink, Star, FileText, Copy, Check, CheckSquare, Trash2, Archive, RotateCw } from 'lucide-react';
import type { LinkItem, PlatformType } from '../types';

interface LinkCardProps {
  link: LinkItem;
  isSelected?: boolean;
  onToggleSelect: (id: string) => void;
  onSelect: (link: LinkItem) => void;
  onToggleFavorite: (id: string, current: boolean) => void;
  onToggleArchive: (id: string, current: boolean) => void;
  onDelete: (id: string) => void;
  onReExtractAI?: (id: string) => void;
  onExportMarkdown?: (link: LinkItem) => void;
}

const sources: Partial<Record<PlatformType, string>> = {
  github: 'GitHub', reddit_post: 'Reddit', reddit_comment: 'Reddit', instagram_short: 'Instagram',
  youtube: 'YouTube', twitter_x: 'X / Twitter', paper: 'Paper',
};

function sourceName(link: LinkItem) {
  const label = link.feedTitle || sources[link.platform];
  if (label) return label;
  try {
    return new URL(link.url).hostname.replace(/^www[.]/, '') || 'Article';
  } catch {
    return 'Article';
  }
}

// Keep menu state, listeners and icons out of the thousands of closed cards.
function CardMenu({
  link, isSelected, onToggleSelect, onToggleFavorite, onToggleArchive, onDelete,
  onReExtractAI, onExportMarkdown, setMenuOpen,
}: LinkCardProps & { setMenuOpen: (open: boolean) => void }) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [copyLabel, setCopyLabel] = useState('Copy link');

  useLayoutEffect(() => {
    const menu = menuRef.current!;
    const trigger = menu.previousElementSibling as HTMLButtonElement;
    const bounds = trigger.getBoundingClientRect();
    const pane = menu.closest('.bookmark-grid')?.parentElement?.getBoundingClientRect();
    const above = bounds.top - (pane?.top ?? 0) - 8;
    const below = (pane?.bottom ?? window.innerHeight) - bounds.bottom - 8;
    const flip = below < menu.scrollHeight && above > below;
    menu.style.maxHeight = Math.max(0, flip ? above : below) + 'px';
    menu.style.top = (trigger.offsetTop + (flip ? -menu.offsetHeight : trigger.offsetHeight)) + 'px';
    menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });

    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!menu.contains(target) && !trigger.contains(target)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [setMenuOpen]);

  function close() {
    (menuRef.current?.previousElementSibling as HTMLElement | null)?.focus({ preventScroll: true });
    setMenuOpen(false);
  }

  function run(action: () => void) {
    close();
    action();
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link.url);
      setCopyLabel('Copied');
    } catch {
      setCopyLabel('Copy failed. Retry');
    }
  }

  function navigate(event: React.KeyboardEvent<HTMLDivElement>) {
    const items: HTMLElement[] = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    const index = items.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case 'Escape': close(); break;
      case 'ArrowDown': items[(index + 1) % items.length].focus(); break;
      case 'ArrowUp': items[(index + items.length - 1) % items.length].focus(); break;
      case 'Home': items[0].focus(); break;
      case 'End': items[items.length - 1].focus(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const menuItemClass =
    'w-full px-3 py-2 flex items-center gap-2 hover:bg-black/5 dark:hover:bg-white/5 focus-visible:bg-black/5 dark:focus-visible:bg-white/5';

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={link.title || link.url}
      className="absolute right-2 w-48 overflow-y-auto py-1 rounded-xl bg-surface border border-black/10 dark:border-white/10 shadow-xl text-sm cursor-default"
      onKeyDown={navigate}
      onClick={(e) => e.stopPropagation()}
    >
      <a
        role="menuitem"
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => close()}
        className={menuItemClass}
      >
        <ExternalLink className="w-3.5 h-3.5" />
        <span>Open original</span>
      </a>
      <button type="button" role="menuitem" onClick={copy} className={menuItemClass}>
        {copyLabel === 'Copied' ? (
          <Check className="w-3.5 h-3.5 text-emerald-500" />
        ) : (
          <Copy className="w-3.5 h-3.5" />
        )}
        <span aria-live="polite">{copyLabel}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => run(() => onToggleFavorite(link.id, !!link.isFavorite))}
        className={menuItemClass}
      >
        <Star className="w-3.5 h-3.5" />
        <span>{link.isFavorite ? 'Remove star' : 'Star'}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        onClick={() => run(() => onToggleSelect(link.id))}
        className={menuItemClass}
      >
        <CheckSquare className="w-3.5 h-3.5" />
        <span>{isSelected ? 'Deselect' : 'Select'}</span>
      </button>
      <div className="my-1 border-t border-slate-100 dark:border-white/5" />
      <button type="button" role="menuitem" onClick={() => run(() => onToggleArchive(link.id, !!link.isArchived))} className={menuItemClass}>
        <Archive className="w-3.5 h-3.5" />
        <span>{link.isArchived ? 'Unarchive' : 'Archive'}</span>
      </button>
      {onExportMarkdown && (
        <button
          type="button"
          role="menuitem"
          onClick={() => run(() => onExportMarkdown(link))}
          className={menuItemClass}
        >
          <FileText className="w-3.5 h-3.5" />
          <span>Export Markdown</span>
        </button>
      )}
      {onReExtractAI && (
        <button type="button" role="menuitem" onClick={() => run(() => onReExtractAI(link.id))} className={menuItemClass}>
          <RotateCw className="w-3.5 h-3.5" />
          <span>Re-extract AI</span>
        </button>
      )}
      <div className="my-1 border-t border-slate-100 dark:border-white/5" />
      <button
        type="button"
        role="menuitem"
        onClick={() => run(() => onDelete(link.id))}
        className="w-full px-3 py-1.5 flex items-center gap-2 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/20 transition-colors"
      >
        <Trash2 className="w-3.5 h-3.5" />
        <span>Delete</span>
      </button>
    </div>
  );
}

export function LinkCard(props: LinkCardProps) {
  const { link, isSelected, onSelect, onToggleSelect, onToggleFavorite } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const summary = link.summary?.tldr || link.aiSummary?.tldr || link.description;
  const minutes = link.aiSummary?.estimatedReadTimeMinutes || link.readerSnapshot?.readingTimeMinutes;
  const status = link.readStatus === 'read' ? 'Read' : link.readStatus === 'reading' ? 'Reading' : '';
  const metadata = [sourceName(link), minutes && minutes > 0 && `${minutes} min read`, status].filter(Boolean).join('  ·  ');

  return (
    <article
      id={`link-card-${link.id}`}
      onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
      onClick={(e) => {
        if (e.shiftKey || e.metaKey || e.ctrlKey) onToggleSelect(link.id);
        else onSelect(link);
      }}
      className={`bookmark-card animate-card-entrance ${isSelected ? 'is-selected' : ''} ${menuOpen ? 'z-30' : ''}`}
    >
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onToggleSelect(link.id); }}
        className="bookmark-toggle"
        aria-label={isSelected ? 'Deselect' : 'Select'}
      >
        {isSelected && <Check className="size-3 stroke-[3]" />}
      </button>
      <h3 className="flex-1 min-w-0 font-semibold leading-snug">
        <button type="button" className="text-left line-clamp-2 [overflow-wrap:anywhere]">{link.title || link.url}</button>
      </h3>
      {link.isFavorite && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onToggleFavorite(link.id, true); }}
          className="bookmark-icon text-amber-700 dark:text-amber-400"
          aria-label="Remove star"
          title="Remove star"
        >
          <Star className="size-4 fill-current" />
        </button>
      )}
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); setMenuOpen(!menuOpen); }}
        className="bookmark-icon bookmark-actions"
        title="Actions"
        aria-label="Actions"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
      />
      {menuOpen && <CardMenu {...props} setMenuOpen={setMenuOpen} />}
      {summary && <p className="w-full line-clamp-2 [overflow-wrap:anywhere] text-sm leading-relaxed">{summary}</p>}
      <footer className="w-full truncate text-xs tabular-nums" title={metadata}>{metadata}</footer>
    </article>
  );
}
