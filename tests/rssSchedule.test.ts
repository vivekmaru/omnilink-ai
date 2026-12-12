import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFeedXml, RssFeedManager } from '../server/rssService';

afterEach(() => vi.restoreAllMocks());

describe('RSS polling interval', () => {
  it('resolves relative homepages before subscribing', () => {
    const xml = '<rss><channel><title>Blog</title><link>/blog</link></channel></rss>';
    expect(parseFeedXml(xml, 'https://fixture.invalid/rss/feed.xml').siteUrl).toBe('https://fixture.invalid/blog');
  });

  it('honors the due time for scheduled polls and lets a user refresh immediately', async () => {
    const workspace = 'fixture';
    const feed = RssFeedManager.addFeed({
      title: 'Fixture', url: 'https://fixture.invalid/feed.xml', pollIntervalMinutes: 60,
    }, workspace);
    const lastFetchedAt = '2026-12-12T01:00:00.000Z';
    RssFeedManager.updateFeed(feed.id, { lastFetchedAt }, workspace);
    const sync = vi.spyOn(RssFeedManager, 'syncFeed').mockResolvedValue({ feed, newLinks: [] });
    const due = Date.parse(lastFetchedAt) + 3_600_000;
    const load = vi.fn(() => []);
    await RssFeedManager.syncAllEnabledFeeds(load, null, workspace, due - 1);
    expect(load).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    await RssFeedManager.syncAllEnabledFeeds(load, null, workspace, due);
    expect(load).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledOnce();
    await RssFeedManager.syncAllEnabledFeeds([], null, workspace);
    expect(sync).toHaveBeenCalledTimes(2);
    RssFeedManager.updateFeed(feed.id, { enabled: false }, workspace);
    await RssFeedManager.syncAllEnabledFeeds([], null, workspace);
    expect(sync).toHaveBeenCalledTimes(2);
  });
});
