import { describe, it, expect } from 'vitest';
import { parseBackup } from '../server/backup';

const link = {
  id: 'archive-1', title: 'Example', url: 'https://example.test/item', platform: 'article',
  category: 'Reference', summary: { tldr: 'Example' }, tags: ['test'], readStatus: 'read',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
  isFavorite: false, isArchived: true,
};

describe('backup validation', () => {
  it('defaults to merge, accepts legacy contact links and strips untrusted workspace fields', () => {
    const contact = { ...link, url: 'mailto:info@example.test' };
    expect(parseBackup({ links: [{ ...contact, workspaceId: 'elsewhere' }] }))
      .toEqual({ mode: 'merge', links: [contact] });
  });

  it.each([
    null, { tags: [null] }, { summary: { tldr: 5 } }, { url: 'invalid' },
    { updatedAt: 'not a date' }, { isArchived: 'false' }, { readerSnapshot: { wordCount: 1 } },
  ])('rejects the first invalid record before replacement (%j)', patch => {
    const invalid = patch === null ? null : { ...link, ...patch };
    expect(parseBackup({ mode: 'replace', links: [link, invalid] })).toMatchObject({
      error: expect.stringContaining('links[1]'),
    });
  });

  it('rejects invalid modes and malformed envelopes', () => {
    expect(parseBackup({ mode: 'overwite', links: [] })).toHaveProperty('error');
    expect(parseBackup({ links: {} })).toHaveProperty('error');
  });
});
