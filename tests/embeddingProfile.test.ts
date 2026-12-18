import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_WORKSPACE_ID, OmniLinkDB } from '../server/db';
import {
  GEMINI_EMBEDDING_MODEL,
  HybridSearchEngine,
  TERM_HASH_EMBEDDING_MODEL,
  embeddingModelFor,
} from '../server/hybridSearch';
import { termHashVector } from '../server/termHash';
import type { LinkItem } from '../src/types';

const handles: Array<{ db: OmniLinkDB; dir: string }> = [];

function openTempDb(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-embed-'))): OmniLinkDB {
  const db = new OmniLinkDB(path.join(dir, 'test.db'));
  handles.push({ db, dir });
  return db;
}

function makeLink(id: string): LinkItem {
  const now = new Date().toISOString();
  return {
    id,
    url: `https://example.test/${id}`,
    title: `Bookmark ${id}`,
    platform: 'other',
    category: 'Other',
    tags: [],
    summary: { tldr: `Summary ${id}` },
    isFavorite: false,
    isArchived: false,
    readStatus: 'unread',
    createdAt: now,
    updatedAt: now,
  };
}

function provider(embedContent: ReturnType<typeof vi.fn>) {
  return { models: { embedContent } } as any;
}

afterEach(() => {
  for (const { db, dir } of handles.splice(0)) {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('embedding model matching', () => {
  it('picks the neural model only when a provider is configured', () => {
    expect(embeddingModelFor(true)).toBe(GEMINI_EMBEDDING_MODEL);
    expect(embeddingModelFor(false)).toBe(TERM_HASH_EMBEDDING_MODEL);
  });

  it('does not score a term-hash query against neural vectors of the same length', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db, () => GEMINI_EMBEDDING_MODEL);
    db.insertLink(makeLink('neural'));
    // Worst case for the old behaviour: the stored neural vector is identical
    // to the hash vector of the query, so cosine similarity would be 1.0.
    const queryHash = await engine.generateEmbedding('zeppelin', null);
    db.storeEmbedding('neural', queryHash, GEMINI_EMBEDDING_MODEL);

    const results = await engine.search('zeppelin', null);

    expect(results).toEqual([]);
  });

  it('still matches vectors from the model that embedded the query', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db, () => TERM_HASH_EMBEDDING_MODEL);
    db.insertLink(makeLink('hashed'));
    db.storeEmbedding('hashed', await engine.generateEmbedding('zeppelin', null), TERM_HASH_EMBEDDING_MODEL);

    const results = await engine.search('zeppelin', null);

    expect(results.map((r) => r.link.id)).toEqual(['hashed']);
    expect(results[0].vectorSimilarity).toBeCloseTo(1, 4);
  });

  it('does not store a fallback vector when the provider call fails', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db, () => GEMINI_EMBEDDING_MODEL);
    const link = makeLink('failed');
    db.insertLink(link);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const stored = await engine.indexLink(link, provider(vi.fn().mockRejectedValue(new Error('503'))));

    expect(stored).toBe(false);
    expect(db.getEmbedding('failed')).toBeNull();
    expect(db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, GEMINI_EMBEDDING_MODEL)).toEqual(['failed']);
  });

  it('re-embeds rows from a previous model and replaces them', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db, () => GEMINI_EMBEDDING_MODEL);
    db.insertLink(makeLink('old'));
    db.insertLink(makeLink('current'));
    db.storeEmbedding('old', [0, 1, 0], TERM_HASH_EMBEDDING_MODEL);
    db.storeEmbedding('current', [1, 0, 0], GEMINI_EMBEDDING_MODEL);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID)).toEqual([]);
    expect(db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, GEMINI_EMBEDDING_MODEL)).toEqual(['old']);

    const embedContent = vi.fn().mockResolvedValue({ embeddings: [{ values: [0.5, 0.5, 0] }] });
    const result = await engine.runBackgroundIndexing(provider(embedContent));

    expect(embedContent).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ indexed: 1, total: 2 });
    expect(db.getEmbedding('old')?.model).toBe(GEMINI_EMBEDDING_MODEL);
    expect(db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, GEMINI_EMBEDDING_MODEL)).toEqual([]);
  });

  it('stops a background run after repeated provider failures', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db, () => GEMINI_EMBEDDING_MODEL);
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) db.insertLink(makeLink(id));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const embedContent = vi.fn().mockRejectedValue(new Error('401'));

    const result = await engine.runBackgroundIndexing(provider(embedContent));

    expect(embedContent).toHaveBeenCalledTimes(HybridSearchEngine.MAX_CONSECUTIVE_INDEX_FAILURES);
    expect(result).toEqual({ indexed: 0, total: 6 });
  });

  it('removes hash vectors that older versions labelled as Gemini, once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-embed-'));
    const first = new OmniLinkDB(path.join(dir, 'test.db'));
    first.insertLink(makeLink('mislabelled'));
    first.insertLink(makeLink('neural'));
    first.storeEmbedding('mislabelled', Array.from(termHashVector('Title: Bookmark mislabelled')), GEMINI_EMBEDDING_MODEL, 'Title: Bookmark mislabelled');
    first.storeEmbedding('neural', [0.1, 0.2, 0.3], GEMINI_EMBEDDING_MODEL, 'Title: Bookmark neural');
    first.close();
    // Simulate a database written before the cleanup existed.
    const raw = new Database(path.join(dir, 'test.db'));
    raw.pragma('user_version = 0');
    raw.close();

    const db = openTempDb(dir);

    expect(db.getEmbedding('mislabelled')).toBeNull();
    expect(db.getEmbedding('neural')?.model).toBe(GEMINI_EMBEDDING_MODEL);
    expect(db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, GEMINI_EMBEDDING_MODEL)).toEqual(['mislabelled']);
  });

  it('keeps neural vectors when the provider key goes missing', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db, () => TERM_HASH_EMBEDDING_MODEL);
    db.insertLink(makeLink('neural'));
    db.insertLink(makeLink('new'));
    db.storeEmbedding('neural', [0.1, 0.2, 0.3], GEMINI_EMBEDDING_MODEL);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, TERM_HASH_EMBEDDING_MODEL)).toEqual(['new']);
    await engine.runBackgroundIndexing(null);

    expect(db.getEmbedding('neural')?.model).toBe(GEMINI_EMBEDDING_MODEL);
    expect(db.getEmbedding('new')?.model).toBe(TERM_HASH_EMBEDDING_MODEL);
  });
});
