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

  it('retains offline drafts across feed refreshes without exporting them or reusing a server validator', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')));
    const draft = await ApiService.createLink({ url: 'https://draft.invalid', notes: 'Keep these notes' });
    expect(draft.id).toMatch(/^local-/);
    vi.stubGlobal('navigator', { onLine: true });
    const fetchMock = mockFetch(response([active], '"first"'), response([active], '"second"'), response([active], '"third"'));
    expect((await ApiService.fetchAllLinks({ fresh: true })).links).toEqual([draft, active]);
    expect((await ApiService.fetchAllLinks()).links).toEqual([draft, active]);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('if-none-match')).toBe(false);
    expect((await ApiService.fetchAllLinks({ fresh: true, cacheResult: false })).links).toEqual([active]);
    expect(ApiService.getLocalCache()).toEqual([draft, active]);
    ApiService.setWorkspaceNamespace('workspace-b');
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('keeps drafts out of remote batches and preserves local changes on refresh', async () => {
    const draft = { ...active, id: 'local-123', localDraft: true };
    ApiService.setLocalCache([draft, archived]);
    const requests = mockFetch(new Response(null, { status: 500 }), Response.json({ success: true }), response([], '"empty"'));
    expect(await ApiService.batchAction([draft.id, archived.id], 'delete')).toBe(false);
    expect(ApiService.getLocalCache()).toEqual([draft, archived]);
    expect(await ApiService.batchAction([draft.id, archived.id], 'markRead')).toBe(true);
    expect(requests.mock.calls[1][1]?.body).toBe(JSON.stringify({ ids: [archived.id], action: 'markRead' }));
    expect(ApiService.getLocalCache()[0].readStatus).toBe('read');
    expect(await ApiService.batchAction([draft.id], 'delete')).toBe(true);
    expect(requests).toHaveBeenCalledTimes(2);
    expect((await ApiService.fetchAllLinks({ fresh: true })).links).toEqual([]);
  });

  it('discards an in-flight list when a delete commits during an RSS refresh', async () => {
    let finish!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ success: true, id: active.id })));
    const pending = ApiService.fetchAllLinks({ fresh: true });
    await ApiService.deleteLink(active.id);
    finish(response([active], '"stale"'));
    await expect(pending).rejects.toThrow('Library changed');
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('does not retain ordinary imported IDs that happen to start with local-', async () => {
    ApiService.setLocalCache([{ ...active, id: 'local-123' }]);
    mockFetch(response([], '"empty"'));
    expect((await ApiService.fetchAllLinks({ fresh: true })).links).toEqual([]);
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

  const changes = [
    ['edit', () => ApiService.updateLink(active.id, { notes: 'New note' })],
    ['merge', () => ApiService.mergeLink(active.id, { notes: 'New note', mode: 'smart_merge' })],
    ['delete', () => ApiService.deleteLink(active.id)],
  ] as const;

  describe.each(changes)('%s a server bookmark', (_action, change) => {
    it.each([403, 404, 409, 429, 500])('surfaces HTTP %i and leaves the snapshot intact', async status => {
      ApiService.setLocalCache([active]);
      mockFetch(Response.json({ error: 'Rejected' }, { status }));
      await expect(change()).rejects.toMatchObject({ status });
      expect(ApiService.getLocalCache()).toEqual([active]);
    });

    it.each([true, false])('does not store an unconfirmed write when online=%s', async onLine => {
      ApiService.setLocalCache([active]);
      vi.stubGlobal('navigator', { onLine });
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Disconnected')));
      await expect(change()).rejects.toThrow();
      expect(ApiService.getLocalCache()).toEqual([active]);
    });

    it('rejects an unrelated success response', async () => {
      ApiService.setLocalCache([active]);
      mockFetch(Response.json({ link: archived, success: true, id: archived.id }));
      await expect(change()).rejects.toThrow();
      expect(ApiService.getLocalCache()).toEqual([active]);
    });
  });

  it('rejects incomplete confirmation even with a matching bookmark ID', async () => {
    ApiService.setLocalCache([active]);
    mockFetch(Response.json({ link: { id: active.id, url: active.url, tags: [] } }), Response.json({ success: true }));
    await expect(ApiService.updateLink(active.id, { notes: 'Incomplete' })).rejects.toThrow('confirm');
    await expect(ApiService.deleteLink(active.id)).rejects.toThrow('confirm');
    expect(ApiService.getLocalCache()).toEqual([active]);
  });

  it('prevents overlapping writes to one bookmark and releases it on rejection', async () => {
    let finish!: (response: Response) => void;
    const request = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({ link: active }));
    vi.stubGlobal('fetch', request);
    const save = ApiService.updateLink(active.id, { isFavorite: true });
    await expect(ApiService.updateLink(active.id, { isFavorite: false })).rejects.toThrow('in progress');
    await expect(ApiService.deleteLink(active.id)).rejects.toThrow('in progress');
    expect(request).toHaveBeenCalledOnce();
    finish(new Response(null, { status: 500 }));
    await expect(save).rejects.toMatchObject({ status: 500 });
    expect(ApiService.isWritingBookmark(active.id)).toBe(false);
    await expect(ApiService.updateLink(active.id, { isFavorite: false })).resolves.toEqual(active);
    expect(ApiService.getLocalCache()).toEqual([active]);
  });

  it('sends edits and deletes for a legacy draft restored on the server', async () => {
    const restored = { ...active, id: 'local-123', summary: {
      tldr: 'Saved locally while the server is unreachable. This item is not synchronized automatically.',
    } };
    const calls = mockFetch(response([restored], '"restored"'), Response.json({ link: { ...restored, notes: 'Edit' } }),
      Response.json({ success: true, id: restored.id }));
    await ApiService.fetchAllLinks();
    await ApiService.updateLink(restored.id, { notes: 'Edit' });
    await ApiService.deleteLink(restored.id);
    expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual([undefined, 'PUT', 'DELETE']);
  });

  it('does not fall back to an obsolete active-only snapshot after a confirmed write', async () => {
    ApiService.setLocalCache([active]);
    const edited = { ...active, notes: 'New server value' };
    mockFetch(response([active], '"old"'), Response.json({ link: edited }));
    await ApiService.fetchAllLinks();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Storage full'); });
    await expect(ApiService.updateLink(active.id, { notes: edited.notes })).resolves.toEqual(edited);
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('preserves drafts without stale server rows when a confirmed edit exceeds storage', async () => {
    const draft = { ...active, id: 'local-123', localDraft: true };
    const edited = { ...active, notes: 'x'.repeat(2000) };
    mockFetch(response([active], '"start"'), Response.json({ link: edited }));
    await ApiService.fetchAllLinks();
    ApiService.setLocalCache([draft, active]);
    const write = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (value.length > 1500) throw new Error('Storage full');
      write(key, value);
    });
    await expect(ApiService.updateLink(active.id, { notes: edited.notes })).resolves.toEqual(edited);
    expect(ApiService.getLocalCache()).toEqual([draft]);
  });

  it('uses the server smart merge mode and keeps confirmed changes for offline reading', async () => {
    const edited = { ...active, notes: 'Edited' };
    const merged = { ...edited, tags: ['news'] };
    const request = mockFetch(response([active], '"before"'), Response.json({ link: edited }),
      Response.json({ link: merged }), Response.json({ success: true, id: active.id }));
    await ApiService.fetchAllLinks();
    await ApiService.updateLink(active.id, { notes: 'Edited' });
    expect(ApiService.getLocalCache()).toEqual([edited]);
    expect(JSON.parse(localStorage.getItem(snapshotKey)!).etag).toBeUndefined();
    await ApiService.mergeLink(active.id, { tags: ['news'], mode: 'smart_merge' });
    expect(JSON.parse(String(request.mock.calls[2][1]?.body)).mode).toBe('smart');
    expect(ApiService.getLocalCache()).toEqual([merged]);
    await ApiService.deleteLink(active.id);
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('edits, merges and deletes only device drafts locally and reports storage failures', async () => {
    const draft = { ...active, localDraft: true, id: 'local-1' };
    const request = mockFetch(response([active], '"server"'));
    await ApiService.fetchAllLinks();
    ApiService.setLocalCache([active, draft]);
    await ApiService.updateLink(draft.id, { notes: 'Device note' });
    await ApiService.mergeLink(draft.id, { tags: ['local'] });
    expect(ApiService.getLocalCache()[1]).toMatchObject({ notes: 'Device note', tags: ['local'] });
    const full = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Full'); });
    await expect(ApiService.updateLink(draft.id, { notes: 'Unsaved' })).rejects.toThrow();
    expect(ApiService.getLocalCache()[1].notes).toBe('Device note');
    full.mockRestore();
    await ApiService.deleteLink(draft.id);
    expect(ApiService.getLocalCache()).toEqual([active]);
    expect(request).toHaveBeenCalledOnce();
  });

  it('addresses imported bookmark IDs as a single path segment', async () => {
    const fetchMock = mockFetch(Response.json({ success: true, id: 'old/id?x#fragment' }));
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
