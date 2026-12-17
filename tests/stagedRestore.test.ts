import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OmniLinkDB } from '../server/db';
import { LOCAL_REQUEST_CONTEXT as owner } from '../server/securityBoundary';
import { StagedRestores } from '../server/stagedRestore';
import type { LinkItem } from '../src/types';

const first: LinkItem = {
  id: 'first', title: 'First', url: 'https://example.org/first', platform: 'article',
  tags: [], isArchived: false, isFavorite: false, readStatus: 'unread',
  category: 'Reading', summary: { tldr: 'Original' },
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const second = { ...first, id: 'second', url: 'https://example.org/second', isArchived: true };
const start = { mode: 'replace', total: 2, offset: 0, links: [second] };

describe('staged restore', () => {
  let library: OmniLinkDB;
  let uploads: StagedRestores;
  beforeEach(() => {
    library = new OmniLinkDB(':memory:');
    library.importLinks([first], 'merge', owner.workspace.id);
    uploads = new StagedRestores();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    library.close();
  });

  it('rejects partial, reordered, malformed and replayed batches without publishing them', () => {
    const { uploadId } = uploads.append(start, owner);
    const next = { ...start, uploadId, offset: 1, links: [first] };
    expect(() => uploads.commit(uploadId, owner, library)).toThrow('Finish uploading');
    for (const change of [{ offset: 0 }, { total: 3 }, { mode: 'merge' }]) {
      expect(() => uploads.append({ ...next, ...change }, owner)).toThrow('in order');
    }
    expect(() => uploads.append({ ...next, links: [{}] }, owner)).toThrow('links[1]');
    expect(uploads.append(next, owner)).toEqual({ uploadId, received: 2 });
    expect(library.getAllLinks()).toHaveLength(1);
    expect(uploads.commit(uploadId, owner, library)).toEqual({ count: 2, skipped: 0, total: 2 });
    expect(() => uploads.commit(uploadId, owner, library)).toThrow('unavailable');
  });

  it('restricts append, cancellation and commit to the same actor and workspace', () => {
    const { uploadId } = uploads.append(start, owner);
    for (const other of [
      { ...owner, workspace: { ...owner.workspace, id: 'other' } },
      { ...owner, actor: { ...owner.actor, id: 'other' } },
      { ...owner, authMethod: 'session' as const },
    ]) {
      expect(() => uploads.append({ ...start, uploadId, offset: 1 }, other)).toThrow('unavailable');
      expect(() => uploads.cancel(uploadId, other)).toThrow('unavailable');
      expect(() => uploads.commit(uploadId, other, library)).toThrow('unavailable');
    }
    uploads.cancel(uploadId, owner);
    expect(() => uploads.commit(uploadId, owner, library)).toThrow('unavailable');
  });

  it('rolls back the replacement if two batches contain the same URL', () => {
    const before = library.getAllLinks();
    const { uploadId } = uploads.append(start, owner);
    uploads.append({ ...start, uploadId, offset: 1 }, owner);
    expect(() => uploads.commit(uploadId, owner, library)).toThrow('duplicate URLs');
    expect(library.getAllLinks()).toEqual(before);
    expect(() => uploads.cancel(uploadId, owner)).toThrow('unavailable');
  });

  it('preserves existing URLs, remaps ID collisions and counts skipped bookmarks', () => {
    const batch = { ...start, mode: 'merge', links: [{ ...second, id: first.id }] };
    const { uploadId } = uploads.append(batch, owner);
    uploads.append({ ...batch, uploadId, offset: 1, links: [first] }, owner);
    expect(uploads.commit(uploadId, owner, library)).toEqual({ count: 1, skipped: 1, total: 2 });
    expect(library.getAllLinks().find(l => l.url === second.url)?.id).not.toBe(first.id);
  });

  it('rolls back a hosted restore that runs out of time after its last insert', () => {
    const hosted = { ...owner, mode: 'multi-user' as const };
    const before = library.getAllLinks();
    const { uploadId } = uploads.append({ ...start, total: 1 }, hosted);
    vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(100).mockReturnValue(2001);
    expect(() => uploads.commit(uploadId, hosted, library)).toThrow('shared server time limit');
    expect(library.getAllLinks()).toEqual(before);
    expect(() => uploads.commit(uploadId, hosted, library)).toThrow('unavailable');
  });

  it('reserves room for other hosted workspaces', () => {
    const hosted = { ...owner, mode: 'multi-user' as const };
    const other = { ...hosted, workspace: { ...owner.workspace, id: 'other' } };
    const ids = [uploads.append(start, hosted), uploads.append(start, hosted)];
    expect(() => uploads.append(start, hosted)).toThrow('Too many');
    uploads.cancel(uploads.append(start, other).uploadId, other);
    for (const { uploadId } of ids) uploads.cancel(uploadId, hosted);
  });

  it('limits concurrent uploads and releases idle slots without changes', () => {
    vi.useFakeTimers();
    const ids = Array.from({ length: 4 }, () => uploads.append(start, owner).uploadId);
    expect(() => uploads.append(start, owner)).toThrow('Too many');
    vi.advanceTimersByTime(600_001);
    for (const id of ids) expect(() => uploads.cancel(id, owner)).toThrow('expired');
    uploads.cancel(uploads.append(start, owner).uploadId, owner);
    expect(library.getAllLinks()).toHaveLength(1);
  });
});
