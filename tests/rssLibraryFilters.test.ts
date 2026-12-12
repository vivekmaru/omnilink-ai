import { describe, expect, it } from 'vitest';
import type { FilterState, LinkItem } from '../src/types';
import { defaultLibraryFilters, hasLibraryFilters, matchesLinkFilters } from '../src/utils/libraryFilters';

describe('RSS library filter', () => {
  it('scopes unread results by feed ID and shows both feeds after clearing', () => {
    const firstPost: LinkItem = {
      id: 'first',
      title: 'New release',
      url: 'https://first.example/release',
      feedId: 'feed-a',
      feedTitle: 'Engineering updates',
      isRssFeedItem: true,
      platform: 'article',
      category: 'Engineering',
      tags: [],
      summary: { tldr: '' },
      isFavorite: false,
      isArchived: false,
      readStatus: 'unread',
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:00:00Z',
    };
    const links: LinkItem[] = [
      firstPost,
      { ...firstPost, id: 'second', url: 'https://second.example/release', feedId: 'feed-b' },
      { ...firstPost, id: 'read', readStatus: 'read' },
      { ...firstPost, id: 'archived', isArchived: true },
    ];
    const selected: FilterState = { ...defaultLibraryFilters, sortBy: 'newest', feedId: 'feed-a', readStatus: 'unread' };
    const cleared = { ...selected, ...defaultLibraryFilters };

    expect(links.filter((link) => matchesLinkFilters(link, selected)).map((link) => link.id)).toEqual(['first']);
    expect(links.filter((link) => matchesLinkFilters(link, cleared)).map((link) => link.id)).toEqual(['first', 'second', 'read']);
    expect(hasLibraryFilters({ ...cleared, feedId: 'empty-feed' })).toBe(true);
    expect(hasLibraryFilters(cleared)).toBe(false);
  });
});
