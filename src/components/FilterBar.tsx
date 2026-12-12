import React, { useEffect, useRef, useState } from 'react';
import { ArrowUpDown, LayoutGrid, List, SlidersHorizontal, X } from 'lucide-react';
import type { FilterState, ViewMode } from '../types';
import { clearFeedFilter, defaultLibraryFilters } from '../utils/libraryFilters';

interface FilterBarProps {
  filters: FilterState;
  onFilterChange: (updates: Partial<FilterState>) => void;
  feedTitle?: string;
  availableCategories: string[];
  availableTags: string[];
  activeCount?: number;
  currentView: ViewMode;
  onViewChange: (mode: ViewMode) => void;
}

const selectClass =
  'w-full px-2.5 py-1.5 rounded-md text-xs border cursor-pointer text-slate-800 dark:text-slate-200 bg-white dark:bg-surface border-black/10 dark:border-white/10 hover:border-black/20 dark:hover:border-white/20 focus:outline-none focus:ring-1 focus:ring-accent';

export const FilterBar: React.FC<FilterBarProps> = ({
  filters,
  onFilterChange,
  feedTitle,
  availableCategories,
  availableTags,
  activeCount,
  currentView,
  onViewChange,
}) => {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  // Close the filter pop-over on an outside click or Escape
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector('select')?.focus();
    const dismissOutside = (e: Event) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        menuRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('mousedown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const chips: { key: 'feed' | 'category' | 'tag' | 'platform'; label: string; clear: Partial<FilterState> }[] = [];
  if (filters.feedId) {
    chips.push({
      key: 'feed',
      label: feedTitle ? `Feed: ${feedTitle}` : 'RSS feed',
      clear: clearFeedFilter,
    });
  }
  if (filters.category !== 'all') {
    chips.push({ key: 'category', label: filters.category, clear: { category: 'all' } });
  }
  if (filters.tag !== 'all') chips.push({ key: 'tag', label: `#${filters.tag}`, clear: { tag: 'all' } });

  if (filters.platform !== 'all') {
    chips.push({ key: 'platform', label: ({
      github: 'GitHub', reddit_post: 'Reddit', reddit_comment: 'Reddit comments', instagram_short: 'Instagram',
      youtube: 'YouTube', twitter_x: 'X / Twitter', paper: 'Papers & Docs', article: 'Articles', other: 'Other',
    })[filters.platform], clear: { platform: 'all' } });
  }
  const scoped = filters.includeArchived || filters.onlyFavorites || filters.readStatus !== 'all';
  const heading = filters.includeArchived ? 'Archived' : filters.onlyFavorites ? 'Starred'
    : filters.readStatus === 'unread' ? 'To read' : filters.readStatus === 'reading' ? 'Reading'
    : filters.readStatus === 'read' ? 'Read' : 'All links';

  return (
    <div className="@container shrink-0 px-3 sm:px-6 xl:px-8 py-3 sm:py-4 text-sm">
      <div className="flex items-center gap-1 @lg:gap-3">
        <div className="mr-auto min-w-0 flex items-baseline flex-wrap gap-x-2">
          <h1 className="text-lg @lg:text-xl font-semibold tracking-tight">{heading}</h1>
          <span role="status" className="text-xs @lg:text-sm tabular-nums text-[var(--ink-muted)]">
            {activeCount?.toLocaleString()}<span className="sr-only"> links</span>
          </span>
        </div>
        <div className="relative shrink-0" ref={menuRef}>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className={`flex items-center justify-center gap-1.5 h-9 min-w-9 @lg:px-2.5 rounded-lg border transition-colors ${
              open || chips.length > 0
                ? 'border-black/20 dark:border-white/20 text-slate-900 dark:text-ink'
                : 'border-black/10 dark:border-white/10 text-slate-600 dark:text-slate-300 hover:border-black/20 dark:hover:border-white/20'
            }`}
            aria-label="Filter"
            aria-haspopup="dialog"
            aria-expanded={open}
          >
            <SlidersHorizontal className="size-4" />
            <span className="hidden @lg:inline">Filter</span>
            {chips.length > 0 && <span className="tabular-nums text-accent font-medium">{chips.length}</span>}
          </button>

          {open && (
            <div
              role="dialog"
              aria-label="Filter links"
              className="absolute -right-28 @lg:right-0 @lg:left-auto top-full mt-1.5 z-40 w-60 max-h-[50dvh] overflow-y-auto p-3 space-y-3 rounded-lg bg-white dark:bg-surface border border-black/10 dark:border-white/10 shadow-lg"
            >
              <label className="block space-y-1">
                <span className="text-slate-500 dark:text-slate-400">Category</span>
                <select
                  aria-label="Category"
                  value={filters.category}
                  onChange={(e) => onFilterChange({ category: e.target.value })}
                  className={selectClass}
                >
                  <option value="all">Any category</option>
                  {availableCategories.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </label>
              {availableTags.length > 0 && (
                <label className="block space-y-1">
                  <span className="text-slate-500 dark:text-slate-400">Tag</span>
                  <select
                    aria-label="Tag"
                    value={filters.tag}
                    onChange={(e) => onFilterChange({ tag: e.target.value })}
                    className={selectClass}
                  >
                    <option value="all">Any tag</option>
                    {availableTags.map((tag) => (
                      <option key={tag} value={tag}>
                        #{tag}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
        </div>

        <label className="relative flex items-center h-9 min-w-9 justify-center gap-1.5 rounded-lg hover:bg-raised-hover focus-within:ring-2 focus-within:ring-accent">
          <ArrowUpDown className="size-4" />
          <span className="sr-only">Sort by</span>
          <select
            aria-label="Sort by"
            value={filters.sortBy}
            onChange={(e) =>
              onFilterChange({
                sortBy: e.target.value as FilterState['sortBy'],
              })
            }
            className="absolute inset-0 w-full opacity-0 @lg:static @lg:opacity-100 @lg:w-auto bg-transparent text-sm outline-none cursor-pointer"
          >
            <option value="newest" className="bg-white dark:bg-surface">Newest</option>
            <option value="oldest" className="bg-white dark:bg-surface">Oldest</option>
            <option value="title" className="bg-white dark:bg-surface">Title</option>
            <option value="readingTime" className="bg-white dark:bg-surface">Reading time</option>
            <option value="aiScore" className="bg-white dark:bg-surface">Relevance</option>
          </select>
        </label>
        <div role="group" aria-label="Library view" className="flex rounded-lg bg-black/5 dark:bg-white/5 p-0.5">
          {([
            ['grid', 'Grid', '1', LayoutGrid],
            ['list', 'List', '2', List],
          ] as const).map(([mode, label, shortcut, Icon]) => (
            <button
              key={mode}
              onClick={() => onViewChange(mode)}
              title={`${label} (${shortcut})`}
              aria-label={label}
              aria-pressed={mode === currentView}
              className="flex items-center justify-center h-9 min-w-9 @2xl:px-3 gap-2 rounded-md text-[var(--ink-muted)] hover:text-ink aria-pressed:text-accent aria-pressed:bg-surface aria-pressed:shadow-xs"
            >
              <Icon className="size-4" />
              <span className="hidden @2xl:inline">{label}</span>
            </button>
          ))}
        </div>
      </div>
      {(chips.length > 0 || scoped) && (
        <div className="mt-2 flex items-center gap-2 overflow-x-auto text-xs">
          {chips.map((chip) => (
            <span
              key={chip.key}
              title={chip.label}
              className="inline-flex shrink-0 items-center gap-1 min-w-0 max-w-[12rem] pl-2 pr-1 py-1 rounded-md bg-black/[0.05] dark:bg-white/[0.08] text-slate-700 dark:text-slate-200"
            >
              <span className="truncate">{chip.label}</span>
              <button
                type="button"
                onClick={() => onFilterChange(chip.clear)}
                className="shrink-0 p-0.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-slate-100"
                aria-label={chip.key === 'feed' ? 'Remove RSS feed filter' : `Remove ${chip.label} filter`}
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}

          <button
            type="button"
            onClick={() => onFilterChange(defaultLibraryFilters)}
            className="shrink-0 px-1.5 py-1 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 underline-offset-2 hover:underline"
          >
            Clear
          </button>
        </div>
      )}
    </div>
  );
};
