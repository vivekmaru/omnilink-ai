import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OmniLinkDB } from '../server/db';
import { HybridSearchEngine } from '../server/hybridSearch';
import { fakeEmbedder } from './fakeEmbedder';
import {
  AiQuotaExceededError, beginAiProviderAttempt, createServiceAiPermit, createAiAdmissionMiddleware,
  recordAiProviderAttempt, runWithAiUsagePermit,
} from '../server/aiUsage';
import type { RequestContext } from '../server/securityBoundary';
import { loadRuntimeConfig } from '../server/runtimeConfig';

const context: RequestContext = {
  actor: { id: 'service', kind: 'service' },
  workspace: { id: 'books', role: 'owner' },
  mode: 'multi-user', authMethod: 'service-token',
};
const hold = {
  id: 'abandoned', actorId: 'service', workspaceId: 'books', operation: 'qa',
  model: 'flash', source: 'mcp', inputTokens: 8, outputTokens: 0, weightedUnits: 8,
};
const month = '2026-12-01T00:00:00.000Z';
const minute = 60_000;
let dir: string;
let db: OmniLinkDB;
let peer: OmniLinkDB;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
  dir = mkdtempSync(join(tmpdir(), 'omnilink-holds-'));
  db = new OmniLinkDB(join(dir, 'usage.db'));
  db.ensureWorkspace('books');
  peer = new OmniLinkDB(join(dir, 'usage.db'));
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  peer.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('workspace AI reservation recovery', () => {
  it('recovers abandoned units after restart without losing completed usage or releasing fresh holds', () => {
    db.recordAiUsage({ ...hold, id: 'spent', weightedUnits: 2, status: 'completed' });
    expect(db.tryReserveAiUsage(hold, 10)).toBeTruthy();
    db.close();
    db = new OmniLinkDB(join(dir, 'usage.db'));
    vi.advanceTimersByTime(5 * minute - 1);
    expect(db.getAiUsageBalance('books', month)).toEqual({ used: 2, reserved: 8 });
    expect(db.tryReserveAiUsage({ ...hold, id: 'early' }, 10)).toBeNull();
    vi.advanceTimersByTime(1);
    expect(peer.renewAiUsageReservation('books', hold.id)).toBe(false);
    expect(db.getAiUsageBalance('books', month)).toEqual({ used: 2, reserved: 0 });
    expect(db.tryReserveAiUsage({ ...hold, id: 'next' }, 10)).toBeTruthy();
    expect(peer.tryReserveAiUsage({ ...hold, id: 'other' }, 10)).toBeNull();
    expect(peer.getAiUsage('books')).toContainEqual(expect.objectContaining({ id: hold.id, status: 'released' }));
  });

  it('uses creation time for legacy holds and never revives a released or unrelated hold', () => {
    db.tryReserveAiUsage(hold, 10);
    db.close();
    peer.close();
    const file = join(dir, 'usage.db');
    const legacy = new Database(file);
    legacy.exec('ALTER TABLE ai_usage DROP COLUMN renewed_at');
    legacy.close();
    vi.advanceTimersByTime(4 * minute);
    db = new OmniLinkDB(file);
    expect(db.getAiUsageCommittedTotal('books', month)).toBe(8);
    expect(db.renewAiUsageReservation('other', hold.id)).toBe(false);
    vi.advanceTimersByTime(minute);
    expect(db.getAiUsageCommittedTotal('books', month)).toBe(0);
    db.tryReserveAiUsage({ ...hold, id: 'current' }, 10);
    db.releaseAiUsageReservation('current');
    expect(db.renewAiUsageReservation('books', 'current')).toBe(false);
  });

  it('keeps a pending embedding reserved after the HTTP response finishes', async () => {
    const app = express();
    let finish: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const provider = fakeEmbedder('gemini-embedding-001', vi.fn(async () => {
        await pending;
        return [1, 2];
      }));
    let embedding: Promise<number[]>;
    app.use((req, _res, next) => {
      req.securityContext = context;
      req.serviceTokenScopes = ['ai:execute'];
      next();
    });
    app.use(createAiAdmissionMiddleware({
      ...loadRuntimeConfig({}), mode: 'multi-user', quotaMonthlyUnits: 1,
    }, db));
    app.post('/api/links', (_req, res) => {
      embedding = new HybridSearchEngine(db).generateEmbedding('test', provider);
      res.sendStatus(201);
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
      const post = () => fetch(`http://127.0.0.1:${address.port}/api/links`, { method: 'POST' });
      expect((await post()).status).toBe(201);
      vi.advanceTimersByTime(6 * minute);
      expect((await post()).status).toBe(429);
      finish();
      expect(await embedding).toEqual([1, 2]);
      expect(peer.getAiUsageBalance('books', month)).toEqual({ used: 1, reserved: 0 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finish();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('keeps a long running service and overlapping provider attempts reserved independently', async () => {
    const permit = createServiceAiPermit(context, db, 'qa', 'mcp', 10, 10);
    await runWithAiUsagePermit(permit, async () => {
      vi.advanceTimersByTime(6 * minute);
      expect(() => createServiceAiPermit(context, peer, 'qa', 'mcp', 10)).toThrow(AiQuotaExceededError);
      const first = beginAiProviderAttempt({ model: 'flash', inputCharacters: 8 });
      const second = beginAiProviderAttempt({ model: 'flash', inputCharacters: 32 });
      recordAiProviderAttempt({ model: 'flash', inputCharacters: 8, status: 'failed', attempt: 1, reservationId: first });
      vi.advanceTimersByTime(6 * minute);
      expect(peer.getAiUsageBalance('books', month)).toEqual({ used: 0, reserved: 8 });
      expect(peer.tryReserveAiUsage({ ...hold, id: 'competing' }, 10)).toBeNull();
      recordAiProviderAttempt({ model: 'flash', inputCharacters: 32, status: 'completed', attempt: 2, reservationId: second });
    });
    expect(peer.getAiUsageBalance('books', month)).toEqual({ used: 8, reserved: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts work still running at midnight against the month in which it finishes', () => {
    vi.setSystemTime(new Date('2026-11-30T23:59:59Z'));
    db.recordAiUsage({ ...hold, id: 'spent', status: 'completed' });
    db.tryReserveAiUsage(hold, 16);
    vi.advanceTimersByTime(1000);
    expect(peer.getAiUsageBalance('books', month)).toEqual({ used: 0, reserved: 8 });
    expect(peer.tryReserveAiUsage({ ...hold, id: 'new' }, 10)).toBeNull();
  });

  it('releases unused MCP admission even when the operation throws synchronously', async () => {
    const permit = createServiceAiPermit(context, db, 'qa', 'mcp', 10, 10);
    await expect(runWithAiUsagePermit(permit, () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
    expect(peer.getAiUsageCommittedTotal('books', month)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds no quota for a client that left during the session lookup', async () => {
    const app = express();
    const handler = vi.fn();
    const left = new Promise<void>((resolve) => {
      app.use((req, res, next) => {
        req.securityContext = context;
        req.serviceTokenScopes = ['ai:execute'];
        res.once('close', () => { next(); resolve(); });
        client.abort();
      });
    });
    app.use(createAiAdmissionMiddleware({ ...loadRuntimeConfig({}), mode: 'multi-user', quotaMonthlyUnits: 100 }, db));
    app.post('/api/links', handler);
    const client = new AbortController();
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      await expect(fetch(`http://127.0.0.1:${port}/api/links`, { method: 'POST', signal: client.signal })).rejects.toThrow();
      await left;
      expect(peer.getAiUsageBalance('books', month)).toEqual({ used: 0, reserved: 0 });
      expect(handler).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('releases the embedding hold when a provider returns no vector', async () => {
    const engine = new HybridSearchEngine(db);
    const provider = fakeEmbedder('gemini-embedding-001', vi.fn(async () => [] as number[]));
    const permit = createServiceAiPermit(context, db, 'embedding-query', 'mcp', 10);
    const vector = await runWithAiUsagePermit(permit, () => engine.generateEmbedding('test', provider));
    expect(vector).toEqual(await engine.generateEmbedding('test', null));
    // The provider replied, so its input is charged; only the hold is released.
    expect(peer.getAiUsageCommittedTotal('books', month)).toBe(1);
    expect(peer.getAiUsage('books').filter(row => row.status === 'failed_billed')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
