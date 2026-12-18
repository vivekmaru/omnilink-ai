import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_WORKSPACE_ID, OmniLinkDB } from '../server/db';
import {
  EMBEDDING_DIMENSIONS, GEMINI_EMBEDDING_MODEL, HASH_EMBEDDING_MODEL, HybridSearchEngine,
} from '../server/hybridSearch';
import type { LinkItem } from '../src/types';

const handles: Array<{ db: OmniLinkDB; dir: string }> = [];

function openTempDb(): OmniLinkDB {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-embeddings-'));
  const db = new OmniLinkDB(path.join(dir, 'test.db'));
  handles.push({ db, dir });
  return db;
}

function makeLink(id: string, title: string): LinkItem {
  const now = new Date().toISOString();
  return {
    id,
    url: `https://example.test/${id}`,
    title,
    platform: 'other',
    category: 'Other',
    tags: [],
    summary: { tldr: title },
    isFavorite: false,
    isArchived: false,
    readStatus: 'unread',
    createdAt: now,
    updatedAt: now,
  };
}

/** A unit vector along one axis, standing in for a neural embedding. */
function axis(index: number): number[] {
  const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
  vector[index] = 1;
  return vector;
}

/** A fake Gemini client whose vectors point along axis 0 for "orchestration" texts and axis 1 otherwise. */
function fakeProvider(): { provider: GoogleGenAI; embedContent: ReturnType<typeof vi.fn> } {
  const provider = new GoogleGenAI({ apiKey: 'fixture' });
  const embedContent = vi.spyOn(provider.models, 'embedContent').mockImplementation(async (params: any) => {
    const text = String(params.contents).toLowerCase();
    return { embeddings: [{ values: axis(text.includes('orchestration') ? 0 : 1) }] } as any;
  });
  return { provider, embedContent: embedContent as unknown as ReturnType<typeof vi.fn> };
}

function failingProvider(): { provider: GoogleGenAI; embedContent: ReturnType<typeof vi.fn> } {
  const provider = new GoogleGenAI({ apiKey: 'fixture' });
  const embedContent = vi.spyOn(provider.models, 'embedContent').mockRejectedValue(new Error('provider down'));
  return { provider, embedContent: embedContent as unknown as ReturnType<typeof vi.fn> };
}

function modelOf(db: OmniLinkDB, id: string): string | undefined {
  return db.getEmbedding(id, LOCAL_WORKSPACE_ID)?.model;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const { db, dir } of handles.splice(0)) {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('hybrid search keeps embedding models apart', () => {
  it('does not score a hash query against vectors stored by another model', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    db.insertLink(makeLink('neural', 'Pod scheduling notes'));
    db.insertLink(makeLink('hashed', 'Cluster autoscaling notes'));

    // Same dimension, different model: a Gemini-labelled row whose numbers happen
    // to equal the hash vector of the query. Before the fix it scored 100%.
    const query = 'zebra quantum';
    const hashOfQuery = await engine.generateEmbedding(query, null);
    db.storeEmbedding('neural', hashOfQuery, GEMINI_EMBEDDING_MODEL, 'Pod scheduling notes');
    db.storeEmbedding('hashed', hashOfQuery, HASH_EMBEDDING_MODEL, 'Cluster autoscaling notes');

    const results = await engine.search(query, null, { limit: 10 });
    expect(results.map((r) => r.link.id)).toEqual(['hashed']);
    expect(results[0].vectorSimilarity).toBeCloseTo(1, 5);
  });

  it('compares a provider query only with that provider model after a model switch', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    const { provider } = fakeProvider();
    db.insertLink(makeLink('k8s', 'Container orchestration guide'));
    db.insertLink(makeLink('old', 'Recipe collection'));
    db.insertLink(makeLink('other', 'Travel diary'));

    await engine.indexLink(makeLink('k8s', 'Container orchestration guide'), provider);
    // A vector from a previous embedding model that would otherwise match perfectly.
    db.storeEmbedding('old', axis(0), 'previous-embedding-model', 'Recipe collection');
    await engine.indexLink(makeLink('other', 'Travel diary'), provider);

    const results = await engine.search('orchestration', provider, { limit: 10 });
    const ids = results.filter((r) => r.vectorSimilarity !== null).map((r) => r.link.id);
    expect(ids).toEqual(['k8s']);
  });

  it('falls back to hash-only scoring when the provider fails for the query', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    const { provider } = failingProvider();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const query = 'zebra quantum';
    db.insertLink(makeLink('neural', 'Neural row'));
    db.insertLink(makeLink('hashed', 'Hashed row'));
    db.storeEmbedding('neural', axis(3), GEMINI_EMBEDDING_MODEL, 'Neural row');
    db.storeEmbedding('hashed', await engine.generateEmbedding(query, null), HASH_EMBEDDING_MODEL, 'Hashed row');

    const results = await engine.search(query, provider, { limit: 10 });
    expect(results.filter((r) => r.vectorSimilarity !== null).map((r) => r.link.id)).toEqual(['hashed']);
  });
});

describe('embedding model labels', () => {
  it('labels a vector with the model that produced it, including the hash fallback', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.insertLink(makeLink('a', 'First'));
    db.insertLink(makeLink('b', 'Second'));
    db.insertLink(makeLink('c', 'Third'));

    expect(await engine.indexLink(makeLink('a', 'First'), fakeProvider().provider)).toBe(GEMINI_EMBEDDING_MODEL);
    expect(await engine.indexLink(makeLink('b', 'Second'), failingProvider().provider)).toBe(HASH_EMBEDDING_MODEL);
    expect(await engine.indexLink(makeLink('c', 'Third'), null)).toBe(HASH_EMBEDDING_MODEL);

    expect(modelOf(db, 'a')).toBe(GEMINI_EMBEDDING_MODEL);
    expect(modelOf(db, 'b')).toBe(HASH_EMBEDDING_MODEL);
    expect(modelOf(db, 'c')).toBe(HASH_EMBEDDING_MODEL);
  });

  it('relabels hash vectors that older versions stored under the Gemini name', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    const text = 'Title: Mislabelled\nCategory: Other';
    db.insertLink(makeLink('mislabelled', 'Mislabelled'));
    db.insertLink(makeLink('real', 'Real'));
    db.storeEmbedding('mislabelled', await engine.generateEmbedding(text, null), GEMINI_EMBEDDING_MODEL, text);
    db.storeEmbedding('real', axis(5), GEMINI_EMBEDDING_MODEL, 'Title: Real');

    expect(engine.repairMislabeledHashEmbeddings()).toBe(1);
    expect(modelOf(db, 'mislabelled')).toBe(HASH_EMBEDDING_MODEL);
    expect(modelOf(db, 'real')).toBe(GEMINI_EMBEDDING_MODEL);
    expect(engine.repairMislabeledHashEmbeddings()).toBe(0);
  });
});

describe('background re-indexing across models', () => {
  it('re-embeds vectors from other models once a provider is available', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    db.insertLink(makeLink('offline', 'Saved offline'));
    db.insertLink(makeLink('previous', 'Saved with an older model'));
    db.insertLink(makeLink('missing', 'Never indexed'));
    await engine.indexLink(makeLink('offline', 'Saved offline'), null);
    db.storeEmbedding('previous', axis(7), 'previous-embedding-model', 'older');

    let status = engine.getEmbeddingStatus(fakeProvider().provider);
    expect(status).toMatchObject({ total: 3, indexed: 0, stale: 2, unindexed: 1, model: `${GEMINI_EMBEDDING_MODEL} (768-d)` });

    const { provider } = fakeProvider();
    const result = await engine.runBackgroundIndexing(provider);
    expect(result).toEqual({ indexed: 3, total: 3 });
    for (const id of ['offline', 'previous', 'missing']) {
      expect(modelOf(db, id)).toBe(GEMINI_EMBEDDING_MODEL);
    }

    status = engine.getEmbeddingStatus(provider);
    expect(status).toMatchObject({ indexed: 3, stale: 0, unindexed: 0, percentage: 100 });
  });

  it('never replaces a neural vector with a hash vector when no key is configured', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    db.insertLink(makeLink('neural', 'Neural row'));
    db.insertLink(makeLink('missing', 'Never indexed'));
    db.storeEmbedding('neural', axis(2), GEMINI_EMBEDDING_MODEL, 'Neural row');

    expect(engine.getEmbeddingStatus(null)).toMatchObject({ indexed: 0, stale: 1, unindexed: 1, model: `${HASH_EMBEDDING_MODEL} (768-d)` });
    expect(await engine.runBackgroundIndexing(null)).toEqual({ indexed: 1, total: 2 });
    expect(modelOf(db, 'neural')).toBe(GEMINI_EMBEDDING_MODEL);
    expect(modelOf(db, 'missing')).toBe(HASH_EMBEDDING_MODEL);
  });

  it('stops calling a failing provider, fills missing vectors locally and leaves stale ones for later', async () => {
    const db = openTempDb();
    const engine = new HybridSearchEngine(db);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const id of ['m1', 'm2', 'm3', 'm4']) db.insertLink(makeLink(id, `Missing ${id}`));
    db.insertLink(makeLink('s1', 'Stale one'));
    db.storeEmbedding('s1', axis(9), 'previous-embedding-model', 'Stale one');

    const { provider, embedContent } = failingProvider();
    await engine.runBackgroundIndexing(provider);

    expect(embedContent).toHaveBeenCalledTimes(3);
    for (const id of ['m1', 'm2', 'm3', 'm4']) expect(modelOf(db, id)).toBe(HASH_EMBEDDING_MODEL);
    expect(modelOf(db, 's1')).toBe('previous-embedding-model');
  });
});
