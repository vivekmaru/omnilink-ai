import * as restore from '../src/services/restore';
import { encryptBackup, decryptBackup } from '../src/services/crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiHttpError, ApiService, attachReader } from '../src/services/api';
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
const article = {
  title: 'Saved article', contentMarkdown: 'Offline reading', wordCount: 2, readingTimeMinutes: 1,
  extractedAt: '2026-01-01T00:00:00Z',
};
const card = { ...archived, readerVersion: 'legacy' };
const savedReader = () => Response.json({ id: card.id, url: card.url, updatedAt: card.updatedAt, readerVersion: card.readerVersion, snapshot: article });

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

  it('keeps library validators separate and downloads full archived snapshots for backup', async () => {
    const full = { ...archived, readerSnapshot: article };
    const requests = mockFetch(
      response([active, card], '"cards"'), new Response(null, { status: 304 }),
      response([active, full], '"backup"'), response([active, full], '"full"'),
    );
    const listing = () => ApiService.fetchAllLinks({ view: 'library' });
    expect((await listing()).links).toEqual([active, card]);
    expect((await listing()).notModified).toBe(true);
    expect((await ApiService.fetchAllLinks({ fresh: true, cacheResult: false })).links).toEqual([active, full]);
    expect(ApiService.getLocalCache()).toEqual([active, card]);
    expect((await ApiService.fetchAllLinks()).links).toEqual([active, full]);
    expect(requests.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('if-none-match')])).toEqual([
      ['/api/links?isArchived=all&view=library', null],
      ['/api/links?isArchived=all&view=library', '"cards"'],
      ['/api/links?isArchived=all', null],
      ['/api/links?isArchived=all', null],
    ]);
  });

  it('reuses previously downloaded copies only for the same bookmark version with a saved body', async () => {
    const full = { ...archived, readerSnapshot: article };
    const requests = mockFetch(response([full], '"full"'), response([card], '"cards"'),
      response([{ ...card, updatedAt: '2026-02-01T00:00:00Z' }], '"edited"'),
      response([full], '"full"'), response([{ ...card, url: active.url }], '"changed"'),
      response([full], '"full"'), response([archived], '"gone"'));
    const listing = () => ApiService.fetchAllLinks({ view: 'library' });
    await ApiService.fetchAllLinks();
    expect((await listing()).links[0].readerSnapshot).toEqual(article);
    expect(new Headers(requests.mock.calls[1][1]?.headers).has('if-none-match')).toBe(false);
    expect((await listing()).links[0].readerSnapshot).toBeUndefined();
    await ApiService.fetchAllLinks();
    expect((await listing()).links[0].readerSnapshot).toBeUndefined();
    await ApiService.fetchAllLinks();
    expect((await listing()).links[0].readerSnapshot).toBeUndefined();
  });

  it('opens saved copies on demand and keeps them across revalidation and loss of connectivity', async () => {
    const requests = mockFetch(response([card], '"cards"'), savedReader(), new Response(null, { status: 304 }));
    const listing = () => ApiService.fetchAllLinks({ view: 'library' });
    await listing();
    expect(requests).toHaveBeenCalledTimes(1);
    expect(await ApiService.fetchSavedReader(card, new AbortController().signal)).toEqual(article);
    expect(requests.mock.calls[1][0]).toBe('/api/links/archived/saved-reader');
    expect((await listing()).links[0].readerSnapshot).toEqual(article);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')));
    expect(await listing()).toMatchObject({ isOffline: true, links: [{ readerSnapshot: article }] });
    ApiService.setWorkspaceNamespace('workspace-b');
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('keeps the compact listing and device drafts when the opened copy exceeds browser storage', async () => {
    const draft = { ...active, id: 'local-456', localDraft: true };
    ApiService.setLocalCache([draft]);
    mockFetch(response([card], '"cards"'), savedReader());
    await ApiService.fetchAllLinks({ view: 'library' });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    expect(await ApiService.fetchSavedReader(card, new AbortController().signal)).toEqual(article);
    expect(ApiService.getLocalCache()).toEqual([draft, card]);
  });

  it('rejects cancelled, mismatched and cross-workspace reader responses', async () => {
    mockFetch(response([card], '"cards"'), savedReader(),
      Response.json({ id: card.id, url: active.url, snapshot: article }), savedReader());
    await ApiService.fetchAllLinks({ view: 'library' });
    const controller = new AbortController();
    const aborted = ApiService.fetchSavedReader(card, controller.signal);
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    await expect(ApiService.fetchSavedReader(card, new AbortController().signal)).rejects.toThrow('requested saved article');
    expect(ApiService.getLocalCache()).toEqual([card]);
    const pending = ApiService.fetchSavedReader(card, new AbortController().signal);
    ApiService.setWorkspaceNamespace('workspace-b');
    await expect(pending).rejects.toThrow('workspace changed');
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('stores a confirmed capture with the new version and invalidates the old listing validator', async () => {
    const captured = { ...active, category: 'Server category', readerVersion: 'new-copy', updatedAt: '2026-03-01T00:00:00Z', readerSnapshot: article };
    const requests = mockFetch(response([active], '"cards"'), Response.json({ link: captured, snapshot: article }),
      response([{ ...captured, readerSnapshot: undefined }], '"new"'));
    await ApiService.fetchAllLinks({ view: 'library' });
    expect(await ApiService.captureReaderSnapshot(active)).toEqual({ link: captured, needsReload: false });
    expect(ApiService.getLocalCache()).toEqual([captured]);
    expect((await ApiService.fetchAllLinks({ view: 'library' })).links[0].readerSnapshot).toEqual(article);
    expect(new Headers(requests.mock.calls[2][1]?.headers).has('if-none-match')).toBe(false);
  });

  it('keeps an article captured before the first compact listing finishes', async () => {
    const captured = { ...active, readerVersion: 'captured', readerSnapshot: article };
    ApiService.setLocalCache([active]);
    mockFetch(Response.json({ link: captured }));
    await ApiService.captureReaderSnapshot(active);
    expect(ApiService.getLocalCache()).toEqual([captured]);
  });

  it.each(['2026-02-01T00:00:00Z', '2026-02-02T00:00:00Z'])('attaches the confirmed capture while preserving edits at %s', async updatedAt => {
    const confirmed = { ...active, readerVersion: 'r1', updatedAt: '2026-02-01T00:00:00Z' };
    const current = { ...confirmed, updatedAt, category: 'Changed during capture' };
    const saved = { ...confirmed, readerSnapshot: article };
    const expected = { ...current, readerSnapshot: article };
    ApiService.setLocalCache([current]);
    mockFetch(Response.json({ link: saved }));
    const result = await ApiService.captureReaderSnapshot(active);
    expect(result.needsReload).toBe(false);
    expect(attachReader(current, active, result.link)).toEqual(expected);
    expect(ApiService.getLocalCache()).toEqual([expected]);
  });

  it('only attaches a capture to a conflicting listing after the server confirms the version', async () => {
    const mid = { ...active, updatedAt: '2026-02-01T00:00:00Z' };
    const confirmed = { ...active, readerVersion: 'r1', updatedAt: '2026-02-02T00:00:00Z' };
    const saved = { ...confirmed, readerSnapshot: article };
    ApiService.setLocalCache([mid]);
    mockFetch(Response.json({ link: saved }), response([confirmed], '"confirmed"'));
    const { link: result, needsReload } = await ApiService.captureReaderSnapshot(active);
    expect(needsReload).toBe(true);
    expect(attachReader(mid, active, result)).toBe(mid);
    const [fresh] = (await ApiService.fetchAllLinks({ fresh: true, view: 'library' })).links;
    ApiService.cacheReader(result, article);
    expect(attachReader(fresh, result, result)).toEqual(saved);
    expect(ApiService.getLocalCache()).toEqual([saved]);
  });

  it('never resurrects a deletion or replaces a newer copy with a late capture', async () => {
    const captured = { ...active, readerVersion: 'r1', readerSnapshot: article };
    const replacement = { ...captured, readerVersion: 'r2', readerSnapshot: { ...article, contentMarkdown: 'Newer' } };
    mockFetch(Response.json({ link: captured }), Response.json({ link: captured }));
    ApiService.setLocalCache([replacement]);
    const result = await ApiService.captureReaderSnapshot(active);
    expect(result.needsReload).toBe(true);
    expect(attachReader(replacement, active, result.link)).toBe(replacement);
    expect(ApiService.getLocalCache()).toEqual([replacement]);
    ApiService.setLocalCache([]);
    await ApiService.captureReaderSnapshot(active);
    expect(ApiService.getLocalCache()).toEqual([]);
  });

  it('discards a replaced article even when the restore preserved the ID, URL and timestamps', async () => {
    const next = { ...card, readerVersion: 'replacement' };
    mockFetch(response([card], '"first"'), savedReader(), response([next], '"second"'), savedReader());
    await ApiService.fetchAllLinks({ view: 'library' });
    await ApiService.fetchSavedReader(card, new AbortController().signal);
    expect((await ApiService.fetchAllLinks({ view: 'library' })).links).toEqual([next]);
    await expect(ApiService.fetchSavedReader(next, new AbortController().signal)).rejects.toThrow();
    expect(ApiService.getLocalCache()).toEqual([next]);
  });

  it('preserves other offline copies after an oversized capture on a restored server bookmark', async () => {
    const saved = { ...card, readerSnapshot: article };
    const legacy = { ...active, id: 'local-123', summary: {
      tldr: 'Saved locally while the server is unreachable. This item is not synchronized automatically.',
    } };
    const captured = { ...legacy, readerVersion: 'second', readerSnapshot: { ...article, contentMarkdown: 'oversized' } };
    mockFetch(response([saved, legacy], '"cards"'), Response.json({ link: captured }));
    await ApiService.fetchAllLinks({ view: 'library' });
    const set = localStorage.setItem.bind(localStorage);
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (value.includes('oversized')) throw new Error('Quota exceeded');
      set(key, value);
    });
    expect((await ApiService.captureReaderSnapshot(legacy)).link.readerSnapshot).toEqual(captured.readerSnapshot);
    expect(ApiService.getLocalCache()).toEqual([saved, { ...legacy, localDraft: false, readerVersion: 'second' }]);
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

  it('checks the actual download size including encryption or indentation against the file picker limit', () => {
    const limit = 384 * 1024 * 1024;
    expect(() => restore.checkBackupFileSize({ size: limit })).not.toThrow();
    expect(() => restore.checkBackupFileSize({ size: limit + 1 })).toThrow('384 MiB');
  });

  it('plans batches using UTF-8 bytes while keeping each reader intact', () => {
    const large = { ...active, readerSnapshot: { ...article, contentMarkdown: 'Ω'.repeat(2 * 1024 * 1024) } };
    const backup = Array<LinkItem>(13).fill(large);
    expect(restore.restorePlan(backup, 'merge')).toEqual(backup.map((_, i) => i + 1));
  });

  it('round trips Unicode reader bodies spanning many encrypted blocks', async () => {
    const links = [{ ...active, readerSnapshot: { ...article, contentMarkdown: '本📖'.repeat(20000) } }];
    const encrypted = await encryptBackup(links, 'test-only');
    await expect(decryptBackup(encrypted, 'test-only')).resolves.toEqual(links);
    await expect(decryptBackup(encrypted, 'incorrect')).rejects.toThrow('Incorrect passphrase');
  });

  it('checks each receipt and commits exactly once after all batches', async () => {
    vi.spyOn(restore, 'restorePlan').mockReturnValue([1, 2]);
    const calls = mockFetch(Response.json({ uploadId: 'abc', received: 1 }),
      Response.json({ uploadId: 'abc', received: 2 }),
      Response.json({ success: true, count: 2, skipped: 0, total: 2 }));
    const update = vi.fn();
    await ApiService.importLinksWithResult([active, archived], 'merge', { signal: new AbortController().signal, update });
    expect(calls.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      ['/api/import/stage', { links: [active], mode: 'merge', total: 2, offset: 0 }],
      ['/api/import/stage', { uploadId: 'abc', links: [archived], mode: 'merge', total: 2, offset: 1 }],
      ['/api/import/commit', { uploadId: 'abc' }],
    ]);
    expect(update.mock.calls).toEqual([[1, false], [2, false], [2, true]]);
  });

  it.each(['cancel', 'wrong receipt', 'switch'])('stops before commit on %s', async reason => {
    vi.spyOn(restore, 'restorePlan').mockReturnValue([1, 2]);
    const calls = mockFetch(Response.json({ uploadId: 'abc', received: 1 }),
      ...(reason === 'wrong receipt' ? [Response.json({ uploadId: 'abc', received: 1 })] : []),
      Response.json({ success: true }));
    const controller = new AbortController();
    const update = () => {
      if (reason === 'cancel') controller.abort();
      if (reason === 'switch') ApiService.setWorkspaceNamespace('workspace-b');
    };
    const pending = ApiService.importLinksWithResult([active, archived], 'merge', { signal: controller.signal, update });
    if (reason === 'cancel') await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    else if (reason === 'wrong receipt') await expect(pending).rejects.toThrow('confirm the uploaded batch');
    else await expect(pending).rejects.toThrow('workspace changed');
    const urls = calls.mock.calls.map(([url]) => url);
    if (reason === 'switch') expect(urls).toEqual(['/api/import/stage']);
    else if (reason === 'cancel') expect(urls).toEqual(['/api/import/stage', '/api/import/cancel']);
    else expect(urls).toEqual(['/api/import/stage', '/api/import/stage', '/api/import/cancel']);
  });

  it('refuses to report incomplete import counts as success', async () => {
    mockFetch(Response.json({ success: true, count: 1, skipped: 0, total: 1 }));
    await expect(ApiService.importLinksWithResult([active, archived], 'merge')).rejects.toThrow('confirm');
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
    ['re-extract', () => ApiService.reExtractBookmark(active)],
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
