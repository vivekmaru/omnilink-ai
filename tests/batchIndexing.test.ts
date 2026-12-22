import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APICallError } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EMBEDDING_BATCH } from '../server/ai/providers';
import { createServiceAiPermit, runWithAiUsagePermit } from '../server/aiUsage';
import { LOCAL_WORKSPACE_ID, OmniLinkDB } from '../server/db';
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

  it('drops a single result when its link was edited during the call', async () => {
    add(1);
    const link = db.getLinkById('l0')!;
    const embed = async () => {
      db.updateLink('l0', { notes: 'edited' });
      db.storeEmbedding('l0', [99], 'm', 'new text');
      return [1];
    };
    expect(await engine.indexLink(link, fakeEmbedder('m', embed))).toBe(false);
    expect([...db.getEmbedding('l0')!.vector]).toEqual([99]);
  });

  it('discards a batch when the model changes while it runs', async () => {
    add(60);
    const embedMany = vi.fn(async (texts: string[]) => { active = 'other'; return texts.map(vectorFor); });
    expect(await engine.runBackgroundIndexing(fakeEmbedder('m', vi.fn(), embedMany))).toMatchObject({ indexed: 0 });
    expect(embedMany).toHaveBeenCalledTimes(1);
  });

  it('charges each batch once, for all of its text', async () => {
    db.ensureWorkspace('w');
    add(60, '', 'w');
    const context = { actor: { id: 's', kind: 'service' }, workspace: { id: 'w', role: 'owner' }, authMethod: 'service-token', mode: 'multi-user' } as const;
    const permit = createServiceAiPermit(context, db, 'embedding-indexing', 'test', 100_000, 1);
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
    const permit = createServiceAiPermit(context, db, 'embedding-indexing', 'test', 100_000, 1);
    await runWithAiUsagePermit(permit, () => engine.runBackgroundIndexing(
      fakeEmbedder('m', async (text) => vectorFor(text), embedMany as () => Promise<number[][]>), 'w'));
    expect(db.getAiUsage('w').map((row) => row.status).filter((status) => status !== 'released').sort()).toEqual(['completed', 'completed', 'completed', expected].sort());
  });
});
