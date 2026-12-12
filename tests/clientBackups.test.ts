import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiHttpError, ApiService } from '../src/services/api';
import type { LinkItem } from '../src/types';

const active: LinkItem = {
  id: 'active',
  url: 'https://example.com/active',
  title: 'Active link',
  platform: 'article',
  category: 'Reading',
  tags: [],
  summary: { tldr: 'Saved content' },
  isFavorite: false,
  isArchived: false,
  readStatus: 'unread',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const archived: LinkItem = {
  ...active,
  id: 'archived',
  url: 'https://example.com/archived',
  title: 'Archived link',
  isArchived: true,
};
const snapshotKey = 'omnilink_repository_cache_v1:workspace-a';

function response(links: LinkItem[], etag: string): Response {
  return Response.json({ links, total: links.length }, { headers: { etag } });
}

function mockFetch(...responses: Response[]) {
  const mock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = responses.shift();
    if (!next) throw new Error('Unexpected fetch');
    return next;
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

describe('workspace backup client', () => {
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
    });
    ApiService.setWorkspaceNamespace('workspace-a');
  });

  afterEach(() => {
    ApiService.clearWorkspaceNamespace();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('stores an active and archived snapshot separately from the previous active-only cache', async () => {
    ApiService.setLocalCache([active]);
    localStorage.setItem('omnilink_etag_links_v1:workspace-a', '"active-only"');
    const fetchMock = mockFetch(response([active, archived], '"full"'), new Response(null, { status: 304 }));

    await expect(ApiService.fetchAllLinks()).resolves.toEqual({ links: [active, archived], total: 2 });
    await expect(ApiService.fetchAllLinks()).resolves.toEqual({
      links: [active, archived], total: 2, notModified: true,
    });
    expect(ApiService.getLocalCache()).toEqual([active, archived]);
    expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([
      '/api/links?isArchived=all', '/api/links?isArchived=all',
    ]);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('if-none-match')).toBeNull();
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('if-none-match')).toBe('"full"');
  });

  it('retries an unexpected 304 without a validator when the complete cache is unavailable', async () => {
    localStorage.setItem(snapshotKey, JSON.stringify({ etag: '"invalid"', links: [], total: 2 }));
    const fetchMock = mockFetch(new Response(null, { status: 304 }), response([active, archived], '"new"'));

    await expect(ApiService.fetchAllLinks()).resolves.toEqual({ links: [active, archived], total: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('if-none-match')).toBeNull();
    }
  });

  it('evicts an older cache after a failed quota write and keeps returning the fresh list', async () => {
    const fetchMock = mockFetch(
      response([active], '"old"'),
      response([active, archived], '"new"'),
      new Response(null, { status: 304 }),
      response([active, archived], '"new"'),
    );
    await ApiService.fetchAllLinks();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });

    await expect(ApiService.fetchAllLinks()).resolves.toMatchObject({ links: [active, archived], total: 2 });
    expect(localStorage.getItem(snapshotKey)).toBeNull();
    await expect(ApiService.fetchAllLinks()).resolves.toEqual({ links: [active, archived], total: 2 });
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).get('if-none-match')).toBeNull();
  });

  it('requires a fresh server list for backup downloads and leaves the offline cache intact', async () => {
    const fetchMock = mockFetch(response([active], '"old"'), response([active, archived], '"new"'), new Response(null, { status: 503 }));
    await ApiService.fetchAllLinks();

    await expect(ApiService.fetchAllLinks({ fresh: true, cacheResult: false })).resolves.toMatchObject({
      links: [active, archived],
    });
    expect(ApiService.getLocalCache()).toEqual([active]);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('if-none-match')).toBeNull();
    await expect(ApiService.fetchAllLinks({ fresh: true })).rejects.toBeInstanceOf(ApiHttpError);
    expect(ApiService.getLocalCache()).toEqual([active]);
  });

  it.each([400, 413])('rejects a failed restore with server error HTTP %i and preserves the cache', async (status) => {
    ApiService.setLocalCache([active]);
    mockFetch(Response.json({ error: 'Backup rejected' }, { status }));

    await expect(ApiService.importLinksWithResult([archived], 'merge')).rejects.toMatchObject({
      status, message: 'Backup rejected',
    });
    expect(ApiService.getLocalCache()).toEqual([active]);
  });

  it('uses the server restore counts and reloads the repository with existing and imported records', async () => {
    const importResult = { success: true, count: 1, skipped: 1, total: 2 };
    const fetchMock = mockFetch(
      response([active], '"old"'),
      Response.json(importResult),
      response([active, archived], '"new"'),
    );
    await ApiService.fetchAllLinks();

    await expect(ApiService.importLinksWithResult([active, archived], 'merge')).resolves.toEqual(importResult);
    await expect(ApiService.fetchAllLinks({ fresh: true })).resolves.toEqual({ links: [active, archived], total: 2 });
    expect(fetchMock.mock.calls[1][0]).toBe('/api/import');
    expect(fetchMock.mock.calls[1][1]?.body).toBe(JSON.stringify({ links: [active, archived], mode: 'merge' }));
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).get('if-none-match')).toBeNull();
  });

  it('addresses imported bookmark IDs as a single path segment', async () => {
    const fetchMock = mockFetch(Response.json({ success: true }));
    expect(await ApiService.deleteLink('old/id?x#fragment')).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/links/old%2Fid%3Fx%23fragment');
  });

  it('checks the expected workspace when cookies change in another tab', async () => {
    const fetchMock = mockFetch(Response.json({ code: 'WORKSPACE_CHANGED' }, { status: 409 }));
    await expect(ApiService.importLinksWithResult([active], 'merge')).rejects.toMatchObject({ status: 409 });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('X-OmniLink-Workspace')).toBe('workspace-a');
    expect(ApiService.getWorkspaceNamespace()).toBeNull();
  });

  it('discards an import response when the workspace changes in flight', async () => {
    let finish!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));

    const pending = ApiService.importLinksWithResult([archived], 'merge');
    ApiService.setWorkspaceNamespace('workspace-b');
    ApiService.setLocalCache([active]);
    finish(Response.json({ success: true, count: 1, skipped: 0, total: 1 }));

    await expect(pending).rejects.toThrow('workspace changed');
    expect(ApiService.getLocalCache()).toEqual([active]);
  });
});
