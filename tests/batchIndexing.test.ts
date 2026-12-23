import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APICallError } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMBEDDING_BATCH } from '../server/ai/providers';
import { AiQuotaExceededError, createServiceAiPermit, runWithAiUsagePermit } from '../server/aiUsage';
import { LOCAL_WORKSPACE_ID, OmniLinkDB } from '../server/db';
import { SqliteAiUsageStore } from '../server/storage/aiUsage';
import { HybridSearchEngine } from '../server/hybridSearch';
import type { LinkItem } from '../src/types';
import { fakeEmbedder } from './fakeEmbedder';

let db: OmniLinkDB;
let engine: HybridSearchEngine;
let active: string;
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-batch-'));
  db = new OmniLinkDB(path.join(dir, 'test.db'));
  active = 'm';
  engine = new HybridSearchEngine(db, () => active);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function add(count: number, notes = '', workspace = LOCAL_WORKSPACE_ID) {
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) {
    db.insertLink({ id: `l${i}`, url: `https://example.test/${i}`, title: `Link ${i}.`, notes, platform: 'other', category: 'Other', tags: [],
      summary: { tldr: '' }, isFavorite: false, isArchived: false, readStatus: 'unread', createdAt: now, updatedAt: now } as LinkItem, workspace);
  }
}
/** A vector that says which link it was made from. */
const vectorFor = (text: string) => [Number(text.match(/Link (\d+)\./)![1]) + 1];
const status = (statusCode: number) => new APICallError({ message: 'no', url: 'u', requestBodyValues: {}, statusCode, isRetryable: false });
const left = () => db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, 'm');

describe('batched indexing', () => {
  it('sends many links per call and gives each its own vector', async () => {
    add(120);
    const embed = vi.fn();
    const embedMany = vi.fn(async (texts: string[]) => texts.map(vectorFor));
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', embed, embedMany))).toEqual({ indexed: 120, total: 120 });
    expect(embedMany.mock.calls.map(([texts]) => texts.length)).toEqual([50, 50, 20]);
    expect(embed).not.toHaveBeenCalled();
    for (const i of [0, 49, 50, 119]) expect([...db.getEmbedding(`l${i}`)!.vector]).toEqual([i + 1]);
  });

  it('keeps long links within the size limit, and still sends one that exceeds it alone', async () => {
    add(6, 'x'.repeat(EMBEDDING_BATCH.characters / 3));
    db.updateLink('l3', { notes: 'y'.repeat(EMBEDDING_BATCH.characters + 1) });
    const embedMany = vi.fn(async (texts: string[]) => texts.map(vectorFor));
    const embed = vi.fn(async (text: string) => vectorFor(text));
    await engine.runBackgroundIndexing(fakeEmbedder('m', embed, embedMany));
    for (const [texts] of embedMany.mock.calls) {
      expect(texts.join('').length).toBeLessThanOrEqual(EMBEDDING_BATCH.characters);
    }
    expect(embed).toHaveBeenCalledWith(expect.stringContaining('yyy'));
    expect(left()).toEqual([]);
  });

  it('isolates one link the provider refuses', async () => {
    add(10);
    const embed = vi.fn(async (text: string) => { if (text.includes('Link 4.')) throw status(400); return vectorFor(text); });
    const embedMany = vi.fn(async () => { throw status(400); });
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', embed, embedMany))).toMatchObject({ indexed: 9 });
    expect(left()).toEqual(['l4']);
  });

  const timeout = () => Object.assign(new Error('t'), { name: 'TimeoutError' });

  it.each([['a rejected key', () => status(401)], ['an outage', () => status(503)], ['a timeout', timeout]])(
    'gives up after one batch and a few single calls on %s', async (_name, error) => {
      add(400);
      const embed = vi.fn(async () => { throw error(); });
      const embedMany = vi.fn(async () => { throw error(); });
      await engine.runBackgroundIndexing(fakeEmbedder('m', embed, embedMany));
      expect(embedMany).toHaveBeenCalledTimes(1);
      expect(embed).toHaveBeenCalledTimes(HybridSearchEngine.MAX_CONSECUTIVE_INDEX_FAILURES);
      expect(left()).toHaveLength(400);
    });

  it('does not let one link that crashes the server hold up its batch', async () => {
    add(60);
    const crash = (text: string) => { if (text.includes('Link 4.')) throw status(500); return vectorFor(text); };
    await engine.runBackgroundIndexing(fakeEmbedder('m', async (text) => crash(text), async (texts) => texts.map(crash)));
    expect(left()).toEqual(['l4']);
  });

  it('asks a slow provider for smaller batches after a timeout', async () => {
    add(120);
    const sizes: number[] = [];
    const embedMany = async (texts: string[]) => {
      sizes.push(texts.length);
      if (texts.length > 15) throw timeout();
      return texts.map(vectorFor);
    };
    await engine.runBackgroundIndexing(fakeEmbedder('m', async (text) => vectorFor(text), embedMany));
    expect(sizes).toEqual([50, 25, 13, 13, 13, 6]);
    expect(left()).toEqual([]);
  });

  it('stores nothing from an incomplete reply, which could mix links up', async () => {
    add(3);
    const embed = async () => { throw status(503); };
    for (const reply of [[[1], [2]], [[1], [], [3]], []]) {
      await engine.runBackgroundIndexing(fakeEmbedder('m', embed, async () => reply));
      expect(left()).toHaveLength(3);
    }
  });

  it('does not overwrite links edited or deleted while the call was running', async () => {
    add(3);
    const embedMany = vi.fn(async (texts: string[]) => {
      db.updateLink('l0', { title: 'Link 0. Edited' });
      db.storeEmbedding('l0', [99], 'm', 'new text');
      db.deleteLink('l1');
      return texts.map(vectorFor);
    });
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', vi.fn(), embedMany))).toEqual({ indexed: 1, total: 2 });
    expect(embedMany).toHaveBeenCalledTimes(1);
    expect([...db.getEmbedding('l0')!.vector]).toEqual([99]);
    expect(db.getEmbedding('l1')).toBeNull();
  });

  it('indexes a link again when it changed mid-call without getting its own vector', async () => {
    add(3);
    const texts: string[] = [];
    const embed = async (text: string) => { texts.push(text); return vectorFor(text); };
    const embedMany = async (batch: string[]) => { db.updateLink('l1', { tags: ['bulk'] }); return batch.map(vectorFor); };
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', embed, embedMany))).toMatchObject({ indexed: 3 });
    expect(texts).toEqual([expect.stringContaining('Tags: bulk')]);
    expect(left()).toEqual([]);
  });

  it('uses the latest text when links change while they are tried one by one', async () => {
    add(4);
    const seen: string[] = [];
    const embed = async (text: string) => {
      seen.push(text);
      if (seen.length === 1) {
        for (const id of ['l0', 'l1', 'l2', 'l3']) if (!text.includes(`Link ${id[1]}.`)) db.updateLink(id, { notes: 'edited' });
      }
      return vectorFor(text);
    };
    await engine.runBackgroundIndexing(fakeEmbedder('m', embed, async () => { throw status(400); }));
    expect(seen).toHaveLength(4);
    expect(seen.slice(1).every((text) => text.includes('edited'))).toBe(true);
  });

  it('indexes the new text when a bulk change lands while an edit is being indexed', async () => {
    add(1);
    db.storeEmbedding('l0', [99], 'm', 'before the edit');
    const edited = db.updateLink('l0', { notes: 'edited' })!;
    const texts: string[] = [];
    const embed = async (text: string) => {
      if (texts.push(text) === 1) db.updateLink('l0', { tags: ['bulk'] });
      return [texts.length];
    };
    expect(await engine.indexLink(edited, fakeEmbedder('m', embed))).toBe(true);
    expect(texts).toEqual([expect.not.stringContaining('bulk'), expect.stringContaining('bulk')]);
    expect([...db.getEmbedding('l0')!.vector]).toEqual([2]);
  });

  it('stops retrying a link that keeps changing or is deleted', async () => {
    add(2);
    const keepsChanging = vi.fn(async () => { db.updateLink('l0', { notes: `edit ${keepsChanging.mock.calls.length}` }); return [1]; });
    expect(await engine.indexLink(db.getLinkById('l0')!, fakeEmbedder('m', keepsChanging))).toBe(false);
    expect(keepsChanging).toHaveBeenCalledTimes(3);
    const deleted = vi.fn(async () => { db.deleteLink('l1'); return [1]; });
    expect(await engine.indexLink(db.getLinkById('l1')!, fakeEmbedder('m', deleted))).toBe(false);
    expect(deleted).toHaveBeenCalledTimes(1);
  });

  it('remembers a smaller batch size until a run finishes without a timeout', async () => {
    add(60);
    const sizes: number[] = [];
    let slow = true;
    const embedMany = async (texts: string[]) => {
      sizes.push(texts.length);
      if (slow && texts.length > 13) throw timeout();
      return texts.map(vectorFor);
    };
    const busy = fakeEmbedder('m', async () => { throw timeout(); }, embedMany);
    for (let run = 0; run < 3; run++) await engine.runBackgroundIndexing(busy);
    expect(sizes).toEqual([50, 25, 13, 13, 13, 13, 8]);
    expect(left()).toEqual([]);
    slow = false;
    for (let i = 0; i < 60; i++) db.deleteLink(`l${i}`);
    add(60);
    sizes.length = 0;
    await engine.runBackgroundIndexing(busy);
    expect(sizes).toEqual([50, 10]);
  });

  it('keeps the rest of a batch when one result cannot be saved', async () => {
    add(3);
    const store = db.storeEmbedding.bind(db);
    let failures = 1;
    vi.spyOn(db, 'storeEmbedding').mockImplementation((...args) => {
      if (args[0] === 'l1' && failures-- > 0) throw new Error('database is locked');
      store(...args);
    });
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', async (text) => vectorFor(text)))).toMatchObject({ indexed: 3 });
    expect(left()).toEqual([]);
  });

  it('discards a batch when the model changes while it runs', async () => {
    add(60);
    const embedMany = vi.fn(async (texts: string[]) => { active = 'other'; return texts.map(vectorFor); });
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', vi.fn(), embedMany))).toMatchObject({ indexed: 0 });
    expect(embedMany).toHaveBeenCalledTimes(1);
  });

  it('lets requests through while hashing long links locally', async () => {
    active = 'term-hash-v1';
    add(12, 'long words '.repeat(EMBEDDING_BATCH.characters / 22));
    let indexedWhenTimerRan = -1;
    setTimeout(() => { indexedWhenTimerRan = 12 - db.getUnindexedLinkIds(LOCAL_WORKSPACE_ID, active).length; }, 0);
    expect(await engine.runBackgroundIndexing(null)).toEqual({ indexed: 12, total: 12 });
    expect(indexedWhenTimerRan).toBe(5);
  });

  it('charges each batch once, for all of its text', async () => {
    db.ensureWorkspace('w');
    add(60, '', 'w');
    const context = { actor: { id: 's', kind: 'service' }, workspace: { id: 'w', role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' } as const;
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-indexing', 'test', 100_000, 1);
    const sent: number[] = [];
    await runWithAiUsagePermit(permit, () => engine.runBackgroundIndexing(fakeEmbedder('m', vi.fn(), async (texts) => {
      sent.push(texts.join('').length);
      return texts.map(vectorFor);
    }), 'w'));
    const charged = db.getAiUsage('w').filter((row) => row.status === 'completed').map((row) => row.inputTokens);
    expect(charged.sort()).toEqual(sent.map((characters) => Math.ceil(characters / 4)).sort());
    expect(charged).toHaveLength(2);
  });

  it.each([
    ['an incomplete reply', async () => [[1]], 'failed_billed'],
    ['an unreadable reply', async () => { throw status(200); }, 'failed_billed'],
    ['an outage', async () => { throw status(503); }, 'failed'],
  ] as const)('records a batch that ends in %s once, with the right status', async (_name, embedMany, expected) => {
    db.ensureWorkspace('w');
    add(3, '', 'w');
    const context = { actor: { id: 's', kind: 'service' }, workspace: { id: 'w', role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' } as const;
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-indexing', 'test', 100_000, 1);
    await runWithAiUsagePermit(permit, () => engine.runBackgroundIndexing(
      fakeEmbedder('m', async (text) => vectorFor(text), embedMany as () => Promise<number[][]>), 'w'));
    expect(db.getAiUsage('w').map((row) => row.status).filter((status) => status !== 'released').sort()).toEqual(['completed', 'completed', 'completed', expected].sort());
  });

  it('uses what is left of the quota one link at a time when a batch does not fit', async () => {
    db.ensureWorkspace('w');
    add(10, '', 'w');
    const context = { actor: { id: 's', kind: 'service' }, workspace: { id: 'w', role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' } as const;
    const perLink = Math.ceil(HybridSearchEngine.formatLinkForEmbedding(db.getLinkById('l0', 'w')!).length / 4);
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-indexing', 'test', perLink * 4, 1);
    const embedMany = vi.fn();
    await expect(runWithAiUsagePermit(permit, () => engine.runBackgroundIndexing(
      fakeEmbedder('m', async (text) => vectorFor(text), embedMany), 'w'))).rejects.toThrow(AiQuotaExceededError);
    expect(embedMany).not.toHaveBeenCalled();
    expect(db.getUnindexedLinkIds('w', 'm')).toHaveLength(6);
    expect(engine.indexing).toBe(false);
  });

  it('reports a quota refusal only for the first call, so an edited bookmark is not undone', async () => {
    db.ensureWorkspace('w');
    add(1, '', 'w');
    const context = { actor: { id: 's', kind: 'service' }, workspace: { id: 'w', role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' } as const;
    const link = db.getLinkById('l0', 'w')!;
    const units = Math.ceil(HybridSearchEngine.formatLinkForEmbedding(link).length / 4);
    const embed = vi.fn(async () => { db.updateLink('l0', { notes: 'edited' }, 'w'); return [1]; });
    const run = async (quota: number) => runWithAiUsagePermit(await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-indexing', 'test', quota, 1),
      () => engine.indexLink(link, fakeEmbedder('m', embed), 'w'));
    await expect(run(units - 1)).rejects.toThrow(AiQuotaExceededError);
    expect(embed).not.toHaveBeenCalled();
    expect(await run(units)).toBe(false);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  it.each([['in batches', 120], ['one by one', 1]])('stops spending %s when usage cannot be recorded', async (_name, perCall) => {
    db.ensureWorkspace('w');
    add(120, perCall === 1 ? 'x'.repeat(EMBEDDING_BATCH.characters) : '', 'w');
    const context = { actor: { id: 's', kind: 'service' }, workspace: { id: 'w', role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' } as const;
    const usage = new SqliteAiUsageStore(db);
    usage.record = () => Promise.reject(new Error('connection lost'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const embedder = fakeEmbedder('m', async (text) => { calls++; return vectorFor(text); }, async (texts) => { calls++; return texts.map(vectorFor); });
    await runWithAiUsagePermit(await createServiceAiPermit(context, usage, 'embedding-indexing', 'test', 10_000_000, 1), () => engine.runBackgroundIndexing(embedder, 'w'));
    expect(calls).toBe(1);
  });

  it('keeps indexing one workspace while usage cannot be recorded for another', async () => {
    db.ensureWorkspace('w');
    db.ensureWorkspace('failing');
    add(120, '', 'w');
    const permitFor = (id: string, usage: SqliteAiUsageStore) => createServiceAiPermit(
      { actor: { id: 's', kind: 'service' }, workspace: { id, role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' }, usage, 'embedding', 'test', 100_000, 1);
    const failing = new SqliteAiUsageStore(db);
    failing.record = () => Promise.reject(new Error('connection lost'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const searchElsewhere = await permitFor('failing', failing);
    const embedder = fakeEmbedder('m', async () => [1], async (texts) => {
      await runWithAiUsagePermit(searchElsewhere, () => engine.search('query', fakeEmbedder('m', async () => [1]), {}, 'failing'));
      return texts.map(vectorFor);
    });
    const run = runWithAiUsagePermit(await permitFor('w', new SqliteAiUsageStore(db)), () => engine.runBackgroundIndexing(embedder, 'w'));
    expect(await run).toEqual({ indexed: 120, total: 120 });
  });
});
