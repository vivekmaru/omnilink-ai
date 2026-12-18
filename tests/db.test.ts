import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_WORKSPACE_ID, OmniLinkDB } from '../server/db';
import type { LinkItem } from '../src/types';

const handles: Array<{ db: OmniLinkDB; dir: string }> = [];

function makeLink(id: string, url = `https://example.test/${id}`): LinkItem {
  const now = new Date().toISOString();
  return {
    id,
    url,
    title: `Link ${id}`,
    platform: 'other',
    category: 'Other',
    tags: ['tenant-test'],
    summary: { tldr: `Summary ${id}` },
    isFavorite: false,
    isArchived: false,
    readStatus: 'unread',
    createdAt: now,
    updatedAt: now,
  };
}

function createTempDb(): { db: OmniLinkDB; dir: string; filename: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-db-'));
  const filename = path.join(dir, 'test.db');
  const db = new OmniLinkDB(filename);
  handles.push({ db, dir });
  return { db, dir, filename };
}

function openTempDb(): OmniLinkDB {
  return createTempDb().db;
}

afterEach(() => {
  for (const { db, dir } of handles.splice(0)) {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('dashboard counts', () => {
  it('includes archives, keeps newest-first ties and treats category and tag names as data', () => {
    const db = openTempDb();
    db.ensureWorkspace('neighbor');
    db.insertLink({ ...makeLink('other'), category: 'Hidden', tags: ['private'] }, 'neighbor');
    db.insertLink({
      ...makeLink('first'), createdAt: '2026-01-01T00:00:00Z',
      isArchived: true, category: 'constructor', tags: ['common', 'older'],
    });
    db.insertLink({
      ...makeLink('second'), createdAt: '2026-01-02T00:00:00Z',
      isFavorite: true, readStatus: 'read', category: '__proto__', tags: ['__proto__', 'common', 'constructor'],
    });
    expect(db.getStats()).toEqual({
      totalLinks: 2, unreadCount: 1, favoritesCount: 1, archivedCount: 1,
      platformCounts: { other: 2 }, platformBreakdown: { other: 2 },
      categoriesBreakdown: { ['__proto__']: 1, constructor: 1 },
      topCategories: [{ category: '__proto__', count: 1 }, { category: 'constructor', count: 1 }],
      topTags: [
        { tag: 'common', count: 2 }, { tag: '__proto__', count: 1 },
        { tag: 'constructor', count: 1 }, { tag: 'older', count: 1 },
      ],
    });
  });

  it('keeps the top 15 tags and tolerates malformed legacy tags and missing read status', () => {
    const { db, filename } = createTempDb();
    const tags = Array.from({ length: 18 }, (_, i) => 'tag-' + i);
    db.insertLink({ ...makeLink('many'), tags });
    db.insertLink(makeLink('legacy'));
    const legacy = new Database(filename);
    try {
      legacy.prepare("UPDATE links SET tags = ?, read_status = NULL WHERE id = 'legacy'").run('invalid');
    } finally {
      legacy.close();
    }
    expect(db.getStats()).toMatchObject({
      totalLinks: 2, unreadCount: 2, topTags: tags.slice(0, 15).map(tag => ({ tag, count: 1 })),
    });
  });

  it('counts string tags in legacy data without changing the exported bookmark', () => {
    const { db, filename } = createTempDb();
    db.insertLink(makeLink('mixed'));
    db.insertLink(makeLink('nonarray'));
    const legacy = new Database(filename);
    try {
      const update = legacy.prepare('UPDATE links SET tags = ? WHERE id = ?');
      update.run('["valid",42]', 'mixed');
      update.run('null', 'nonarray');
    } finally {
      legacy.close();
    }
    expect(db.getStats().topTags).toEqual([{ tag: 'valid', count: 1 }]);
    expect(db.getAllLinks().find(link => link.id === 'mixed')?.tags).toEqual(['valid', 42]);
  });
});

describe('RSS counts', () => {
  it('scopes counts to the active workspace and excludes archived links from unread', () => {
    const db = openTempDb();
    db.ensureWorkspace('neighbor');
    const feed = { feedId: 'shared-id', feedTitle: 'News', isRssFeedItem: true };
    db.insertLink({ ...makeLink('active'), ...feed });
    db.insertLink({ ...makeLink('archived'), ...feed, isArchived: true });
    db.insertLink({ ...makeLink('neighbor'), ...feed }, 'neighbor');
    db.insertLink(makeLink('unrelated'));
    expect(db.getFeedCounts(LOCAL_WORKSPACE_ID)).toEqual(new Map([
      ['shared-id', { repoItemsCount: 2, unreadCount: 1 }],
    ]));
    expect(db.getFeedCounts('neighbor').get('shared-id')).toEqual({ repoItemsCount: 1, unreadCount: 1 });
  });
});

describe('workspace library restore', () => {
  it('versions saved copies across replacements while leaving exports complete and unmodified', () => {
    const db = openTempDb();
    db.ensureWorkspace('neighbor');
    const link = makeLink('saved');
    link.readerSnapshot = {
      title: 'Title', contentMarkdown: 'Original', wordCount: 1, readingTimeMinutes: 1, extractedAt: link.createdAt,
    };
    db.insertLink(link);
    const [card] = db.getLibraryLinks(LOCAL_WORKSPACE_ID);
    expect(card.readerSnapshot).toBeUndefined();
    expect(card.readerVersion).toBeTruthy();
    expect(db.getLibraryLinks('neighbor')).toEqual([]);
    expect(db.getLinkById(card.id, 'neighbor')).toBeNull();
    expect(db.updateLink(link.id, { notes: 'Edited' })?.readerVersion).toBe(card.readerVersion);
    const changed = { ...link, readerVersion: card.readerVersion, readerSnapshot: { ...link.readerSnapshot, contentMarkdown: 'Replacement' } };
    db.importLinks([changed], 'replace', LOCAL_WORKSPACE_ID);
    const [replacement] = db.getLibraryLinks(LOCAL_WORKSPACE_ID);
    expect(replacement.updatedAt).toBe(card.updatedAt);
    expect(replacement.readerVersion).not.toBe(card.readerVersion);
    expect(db.getLinkById(link.id)?.readerVersion).toBe(replacement.readerVersion);
    expect(db.getAllLinks()[0].readerVersion).toBeUndefined();
    expect(db.getAllLinks()[0].readerSnapshot?.contentMarkdown).toBe('Replacement');
  });
  it('merges new URLs without reassigning existing links or losing colliding entries', () => {
    const db = openTempDb();
    db.ensureWorkspace('workspace-a');
    db.ensureWorkspace('workspace-b');
    db.insertLink(makeLink('existing'), 'workspace-a');
    db.insertLink(makeLink('neighbor'), 'workspace-b');

    const links = [
      makeLink('overwritten', 'https://example.test/existing'),
      makeLink('existing', 'https://example.test/new'),
      makeLink('duplicate', 'https://example.test/new'),
      makeLink('neighbor'),
      makeLink('preserved'),
      makeLink('preserved', 'https://example.test/another'),
    ];
    expect(db.importLinks(links, 'merge', 'workspace-a')).toEqual({ count: 4, skipped: 2, total: 5 });
    expect(db.getLinkById('existing', 'workspace-a')?.title).toBe('Link existing');
    expect(db.getLinkByUrl('https://example.test/new', 'workspace-a')?.id).not.toBe('existing');
    expect(db.getLinkByUrl('https://example.test/neighbor', 'workspace-a')?.id).not.toBe('neighbor');
    expect(db.getLinkById('neighbor', 'workspace-b')?.url).toBe('https://example.test/neighbor');
    expect(db.getLinkByUrl('https://example.test/preserved', 'workspace-a')?.id).toBe('preserved');
    expect(db.getLinkByUrl('https://example.test/another', 'workspace-a')?.id).not.toBe('preserved');
    expect(db.importLinks(links, 'merge', 'workspace-a')).toEqual({ count: 0, skipped: 6, total: 5 });
  });

  it('replaces links and updates FTS and embeddings only in the target workspace', () => {
    const db = openTempDb();
    db.ensureWorkspace('workspace-a');
    db.ensureWorkspace('workspace-b');
    db.insertLink(makeLink('original'), 'workspace-a');
    db.storeEmbedding('original', [1, 0], 'test-model', 'A', 'workspace-a');
    db.insertLink(makeLink('neighbor'), 'workspace-b');
    db.storeEmbedding('neighbor', [0, 1], 'test-model', 'B', 'workspace-b');

    const restored = { ...makeLink('restored'), id: 'original', aiScore: 0 };
    expect(db.importLinks([restored], 'replace', 'workspace-a')).toEqual({ count: 1, skipped: 0, total: 1 });
    expect(db.getLinkById('original', 'workspace-a')).toMatchObject(restored);
    expect(db.searchFts('Restored', 10, 'workspace-a').map((entry) => entry.id)).toEqual(['original']);
    expect(db.searchFts('Original', 10, 'workspace-a')).toEqual([]);
    expect(db.getEmbedding('original', 'workspace-a')).toBeNull();
    expect(db.getUnindexedLinkIds('workspace-a')).toEqual(['original']);
    expect(db.getEmbedding('neighbor', 'workspace-b')?.textChunk).toBe('B');
    expect(db.searchFts('Neighbor', 10, 'workspace-b').map((entry) => entry.id)).toEqual(['neighbor']);
  });

  it('skips a late embedding result when replacement reuses the ID for a different URL', () => {
    const db = openTempDb();
    const original = db.insertLink(makeLink('original'));
    const restored = { ...makeLink('restored'), id: original.id };
    db.importLinks([restored], 'replace', LOCAL_WORKSPACE_ID);

    db.storeEmbedding(restored.id, [0, 1], 'test-model', 'Restored', LOCAL_WORKSPACE_ID, restored.url);
    db.storeEmbedding(original.id, [1, 0], 'test-model', 'Original', LOCAL_WORKSPACE_ID, original.url);

    expect(db.getEmbedding(restored.id)?.textChunk).toBe('Restored');
  });

  it('skips a late reader snapshot when replacement reuses the ID for a different URL', () => {
    const db = openTempDb();
    const original = db.insertLink(makeLink('original'));
    const restored = { ...makeLink('restored'), id: original.id };
    db.importLinks([restored], 'replace', LOCAL_WORKSPACE_ID);
    const readerSnapshot = {
      title: 'Article',
      contentMarkdown: 'Article text',
      readingTimeMinutes: 1,
      wordCount: 2,
      extractedAt: original.createdAt,
    };

    expect(db.updateLink(original.id, { readerSnapshot }, LOCAL_WORKSPACE_ID, original.url)).toBeNull();
    expect(db.getLinkById(restored.id)?.readerSnapshot).toBeUndefined();
    expect(db.updateLink(restored.id, { readerSnapshot }, LOCAL_WORKSPACE_ID, restored.url)?.readerSnapshot)
      .toEqual(readerSnapshot);
  });

  it('rolls back link deletions, FTS changes, and embedding cascades on an insert failure', () => {
    const { db, filename } = createTempDb();
    db.insertLink(makeLink('original'));
    db.storeEmbedding('original', [1, 0], 'test-model', 'Original');

    const connection = new Database(filename);
    try {
      connection.exec(`
        CREATE TRIGGER require_test_title BEFORE INSERT ON links WHEN new.title = 'Fail restore' BEGIN
          SELECT RAISE(ABORT, 'Test insert rejected');
        END;
      `);
    } finally {
      connection.close();
    }

    const restored = makeLink('restored');
    expect(() => db.importLinks([restored, { ...makeLink('invalid'), title: 'Fail restore' }], 'replace', LOCAL_WORKSPACE_ID))
      .toThrow('Test insert rejected');
    expect(db.getAllLinks().map((link) => link.id)).toEqual(['original']);
    expect(db.searchFts('Original').map((entry) => entry.id)).toEqual(['original']);
    expect(db.searchFts('Restored')).toEqual([]);
    expect(db.getEmbedding('original')?.textChunk).toBe('Original');
  });

  it('rejects duplicate URLs in a replacement and preserves the existing library', () => {
    const db = openTempDb();
    db.insertLink(makeLink('original'));
    const restored = makeLink('restored');
    expect(() => db.importLinks([restored, makeLink('duplicate', restored.url)], 'replace', LOCAL_WORKSPACE_ID))
      .toThrow('duplicate URLs');
    expect(db.getAllLinks().map((link) => link.id)).toEqual(['original']);
  });
});

describe('one-time local library bootstrap', () => {
  it('continues to respect an empty legacy backup after reopening SQLite', () => {
    const { db, dir, filename } = createTempDb();
    const legacyFile = path.join(dir, 'repository.json');
    fs.writeFileSync(legacyFile, '[]');
    db.migrateIfNeeded([makeLink('seed')]);
    expect(db.count()).toBe(0);
    db.close();
    fs.writeFileSync(legacyFile, JSON.stringify([makeLink('legacy')]));

    const reopened = new OmniLinkDB(filename);
    handles.push({ db: reopened, dir });
    reopened.migrateIfNeeded([makeLink('seed')]);
    expect(reopened.count()).toBe(0);
  });

  it('records an existing local database as initialized before the last link is deleted', () => {
    const { db, dir, filename } = createTempDb();
    db.insertLink(makeLink('existing'));
    fs.writeFileSync(path.join(dir, 'repository.json'), JSON.stringify([makeLink('legacy')]));
    db.migrateIfNeeded([makeLink('seed')]);
    expect(db.getAllLinks().map((link) => link.id)).toEqual(['existing']);
    db.deleteLink('existing');
    db.close();

    const reopened = new OmniLinkDB(filename);
    handles.push({ db: reopened, dir });
    reopened.migrateIfNeeded([makeLink('seed')]);
    expect(reopened.count()).toBe(0);
  });

  it('seeds a fresh SQLite database once when there is no legacy backup', () => {
    const db = openTempDb();
    db.migrateIfNeeded([makeLink('seed')]);
    expect(db.getAllLinks().map((link) => link.id)).toEqual(['seed']);
    expect(db.importLinks([], 'replace', LOCAL_WORKSPACE_ID)).toEqual({ count: 0, skipped: 0, total: 0 });
    db.migrateIfNeeded([makeLink('seed')]);
    expect(db.count()).toBe(0);
  });

  it('surfaces corrupt legacy data and migrates it once the file is repaired', () => {
    const { db, dir } = createTempDb();
    const legacyFile = path.join(dir, 'repository.json');
    fs.writeFileSync(legacyFile, '[');
    expect(() => db.migrateIfNeeded([makeLink('seed')])).toThrow('Invalid repository.json');
    fs.writeFileSync(legacyFile, JSON.stringify([makeLink('legacy'), {}]));
    expect(() => db.migrateIfNeeded([makeLink('seed')])).toThrow('Invalid repository.json');
    expect(db.count()).toBe(0);

    fs.writeFileSync(legacyFile, JSON.stringify([makeLink('legacy')]));
    db.migrateIfNeeded([makeLink('seed')]);
    expect(db.getAllLinks().map((link) => link.id)).toEqual(['legacy']);
  });
});

describe('tenant-scoped SQLite persistence', () => {
  it('changes the database version for both local writes and writes from another connection', () => {
    const { db, dir, filename } = createTempDb();
    const other = new OmniLinkDB(filename);
    handles.push({ db: other, dir });

    const initialVersion = db.getChangeVersion();
    expect(db.getChangeVersion()).toBe(initialVersion);
    db.insertLink(makeLink('local-write'));
    const localVersion = db.getChangeVersion();
    expect(localVersion).not.toBe(initialVersion);
    expect(db.getChangeVersion()).toBe(localVersion);

    other.insertLink(makeLink('external-write'));
    expect(db.getChangeVersion()).not.toBe(localVersion);
    expect(db.count()).toBe(2);
  });

  it('isolates links, embeddings, search, and stats by workspace', () => {
    const db = openTempDb();
    db.ensureWorkspace('workspace-a', 'Workspace A');
    db.ensureWorkspace('workspace-b', 'Workspace B');

    // The same URL is valid in separate workspaces, but not twice in one.
    db.insertLink(makeLink('a-link', 'https://example.test/shared'), 'workspace-a');
    db.insertLink(makeLink('b-link', 'https://example.test/shared'), 'workspace-b');

    expect(db.count('workspace-a')).toBe(1);
    expect(db.count('workspace-b')).toBe(1);
    expect(db.getLinkByUrl('https://example.test/shared', 'workspace-a')?.id).toBe('a-link');
    expect(db.getLinkByUrl('https://example.test/shared', 'workspace-b')?.id).toBe('b-link');
    expect(db.getLinkById('a-link', 'workspace-b')).toBeNull();
    expect(db.getAllLinks('workspace-a').map((link) => link.id)).toEqual(['a-link']);

    db.storeEmbedding('a-link', [1, 0, 0], 'test-model', 'A', 'workspace-a');
    db.storeEmbedding('b-link', [0, 1, 0], 'test-model', 'B', 'workspace-b');
    expect(db.getAllEmbeddings('workspace-a', 'test-model').map((embedding) => embedding.linkId)).toEqual(['a-link']);
    expect(db.getEmbedding('b-link', 'workspace-a')).toBeNull();
    expect(db.getUnindexedLinkIds('workspace-a')).toEqual([]);

    expect(db.searchFts('Link', 10, 'workspace-a').map((match) => match.id)).toEqual(['a-link']);
    expect(db.getStats('workspace-a')).toMatchObject({ totalLinks: 1, unreadCount: 1 });
    expect(db.getStats('workspace-b')).toMatchObject({ totalLinks: 1, unreadCount: 1 });
  });

  it('backfills legacy rows into local-default during schema migration', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-legacy-'));
    const filename = path.join(dir, 'legacy.db');
    const legacy = new Database(filename);
    legacy.exec(`
      CREATE TABLE links (
        id TEXT PRIMARY KEY,
        url TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        description TEXT,
        author TEXT,
        platform TEXT NOT NULL,
        category TEXT NOT NULL,
        tags TEXT NOT NULL,
        summary TEXT NOT NULL,
        ai_summary TEXT,
        thumbnail_url TEXT,
        favicon_url TEXT,
        notes TEXT,
        is_favorite INTEGER DEFAULT 0,
        is_archived INTEGER DEFAULT 0,
        read_status TEXT DEFAULT 'unread',
        reading_time_minutes INTEGER DEFAULT 3,
        ai_score INTEGER DEFAULT 85,
        feed_id TEXT,
        feed_title TEXT,
        is_rss_feed_item INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacy.prepare(`
      INSERT INTO links (id, url, title, platform, category, tags, summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('legacy-link', 'https://legacy.test', 'Legacy', 'other', 'Other', '[]', '{"tldr":"Legacy"}', '2026-01-01', '2026-01-01');
    legacy.close();

    const db = new OmniLinkDB(filename);
    handles.push({ db, dir });
    expect(db.getLinkById('legacy-link', LOCAL_WORKSPACE_ID)?.title).toBe('Legacy');
    expect(db.count('some-other-workspace')).toBe(0);
    expect(db.getAllLinks(LOCAL_WORKSPACE_ID)).toHaveLength(1);
    db.ensureWorkspace('workspace-after-migration');
    expect(() => db.insertLink(makeLink('tenant-copy', 'https://legacy.test'), 'workspace-after-migration')).not.toThrow();
    expect(db.count('workspace-after-migration')).toBe(1);
  });

  it('persists hashed sessions and revocable workspace-scoped service tokens', () => {
    const db = openTempDb();
    const identity = db.upsertOidcUser({
      issuer: 'https://identity.example.test',
      subject: 'subject-1',
      email: 'person@example.test',
    });
    const session = db.createSession({
      userId: identity.user.id,
      workspaceId: identity.membership.workspaceId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(session.record.id).not.toBe(session.sessionId);
    expect(db.getSession(session.sessionId)?.workspaceId).toBe(identity.membership.workspaceId);
    expect(db.revokeSession(session.sessionId)).toBe(true);
    expect(db.getSession(session.sessionId)).toBeNull();

    const token = db.createServiceToken({
      userId: identity.user.id,
      workspaceId: identity.membership.workspaceId,
      name: 'Extension',
      scopes: ['repository:read'],
    });
    expect(token.token).toMatch(/^olst_/);
    expect(db.getServiceToken(token.token, 'repository:read')?.workspaceId).toBe(identity.membership.workspaceId);
    expect(db.getServiceToken(token.token, 'repository:write')).toBeNull();
    expect(db.listServiceTokens(identity.user.id, identity.membership.workspaceId)[0]).not.toHaveProperty('token');
    expect(db.revokeServiceToken(token.id, identity.user.id, identity.membership.workspaceId)).toBe(true);
    expect(db.getServiceToken(token.token)).toBeNull();
  });

  it('consumes each OIDC state transaction once', () => {
    const db = openTempDb();
    db.createOidcTransaction({
      state: 'state-value',
      nonce: 'nonce-value',
      codeVerifier: 'verifier-value',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(db.consumeOidcTransaction('wrong')).toBeNull();
    expect(db.consumeOidcTransaction('state-value')).toMatchObject({ nonce: 'nonce-value', codeVerifier: 'verifier-value' });
    expect(db.consumeOidcTransaction('state-value')).toBeNull();
  });
});
