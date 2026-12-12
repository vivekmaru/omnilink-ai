import type { FilterState, LinkItem } from '../types';

export const clearFeedFilter = { feedId: undefined, readStatus: 'all' } as const;

export const defaultLibraryFilters: Omit<FilterState, 'sortBy'> = {
  ...clearFeedFilter,
  searchQuery: '',
  platform: 'all',
  category: 'all',
  tag: 'all',
  onlyFavorites: false,
  includeArchived: false,
};

export function hasLibraryFilters(filters: FilterState): boolean {
  return Boolean(
    filters.feedId ||
    filters.readStatus !== 'all' ||
    filters.category !== 'all' ||
    filters.tag !== 'all' ||
    filters.platform !== 'all' ||
    filters.onlyFavorites ||
    filters.includeArchived ||
    filters.searchQuery.trim(),
  );
}

export function matchesLinkFilters(link: LinkItem, filters: FilterState): boolean {
  return (
    Boolean(link.isArchived) === filters.includeArchived &&
    (!filters.feedId || link.feedId === filters.feedId) &&
    (filters.platform === 'all' || link.platform === filters.platform) &&
    (filters.category === 'all' || link.category === filters.category) &&
    (filters.tag === 'all' || link.tags.includes(filters.tag)) &&
    (filters.readStatus === 'all' || link.readStatus === filters.readStatus) &&
    (!filters.onlyFavorites || link.isFavorite)
  );
}

// Keep the same reference when every selection is visible so unrelated
// updates and sorting don't invalidate the memoized grid.
export function visibleSelection(ids: string[], results: Pick<LinkItem, 'id'>[]): string[] {
  if (!ids.length) return ids;
  const visible = new Set(results.map(({ id }) => id));
  const remaining = ids.filter((id) => visible.has(id));
  return remaining.length === ids.length ? ids : remaining;
}
