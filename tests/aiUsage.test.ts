import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OmniLinkDB } from '../server/db';
import { SqliteAiUsageStore } from '../server/storage/aiUsage';
import {
  createAiAdmissionMiddleware,
  currentAiUsagePermit,
  createServiceAiPermit,
  beginAiProviderAttempt,
  AiQuotaExceededError,
  recordAiProviderAttempt,
  runWithAiUsagePermit,
} from '../server/aiUsage';
import type { RuntimeConfig } from '../server/runtimeConfig';
import { classifyEndpointPolicy, type RequestContext } from '../server/securityBoundary';
import { HybridSearchEngine } from '../server/hybridSearch';
import { fakeEmbedder } from './fakeEmbedder';
import { getPersistedOrchestratorStats } from '../server/orchestratorStats';
import { ModelOrchestrator } from '../server/modelOrchestrator';
import { resolveAiConfig } from '../server/ai/config';
import { createAiRuntime } from '../server/ai/providers';
import { AutoTagSchema } from '../server/ai/schemas';
import { MockLanguageModelV4 } from 'ai/test';
import { APICallError } from 'ai';

// The model catalog follows the configured provider; these tests use Google's preset.
const googleConfig = resolveAiConfig({ GEMINI_API_KEY: 'fixture' });

const cleanups: Array<() => void> = [];
function database(): OmniLinkDB {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-usage-'));
  const db = new OmniLinkDB(path.join(dir, 'usage.db'));
  cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return db;
}
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const context: RequestContext = {
  actor: { id: 'service-1', kind: 'service' },
  workspace: { id: 'workspace-1', role: 'owner' },
  authMethod: 'service-token',
  mode: 'multi-user',
};

/** Run the admission check until it answers with a status or lets the request through. */
function admit(runtime: RuntimeConfig, db: OmniLinkDB, request: any): Promise<number | 'admitted'> {
  return new Promise((resolve, reject) => {
    const response: any = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this; },
      json() { resolve(this.statusCode); return this; },
    };
    createAiAdmissionMiddleware(runtime, new SqliteAiUsageStore(db))(request, response, (error?: unknown) => (error ? reject(error) : resolve('admitted')));
  });
}

describe('AI quota admission and accounting', () => {
  it.each(['/api/ai/ask', '/API/SHARE/QUICK/'])('denies exhausted requests to %s before the provider path runs', async (path) => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    db.recordAiUsage({
      id: 'existing', actorId: 'service-1', workspaceId: 'workspace-1', operation: 'qa', model: 'flash', source: 'test',
      inputTokens: 10, outputTokens: 0, weightedUnits: 10, status: 'completed',
    });
    const runtime = { mode: 'multi-user', quotaMonthlyUnits: 10 } as RuntimeConfig;
    const request: any = {
      path, method: 'POST', body: {}, securityContext: context,
      serviceTokenScopes: ['repository:write', 'ai:execute'], get: () => undefined,
    };
    request.endpointPolicy = classifyEndpointPolicy(request);
    expect(await admit(runtime, db, request)).toBe(429);
  });

  it.each([
    ['POST', '/api/links'],
    ['POST', '/API/LINKS/'],
    ['PUT', '/API/LINKS/123/'],
    ['POST', '/API/SHARE/QUICK/'],
    ['POST', '/API/RSS/FEEDS/'],
    ['POST', '/API/RSS/FEEDS/123/SYNC/'],
    ['POST', '/API/RSS/OPML/IMPORT/'],
    ['POST', '/API/AI/EMBEDDINGS/REINDEX/'],
  ])('requires ai:execute in addition to the repository scope for %s %s', async (method, path) => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const runtime = { mode: 'multi-user', quotaMonthlyUnits: 1000 } as RuntimeConfig;
    const request: any = {
      path, method, body: { url: 'https://example.test' },
      securityContext: context, serviceTokenScopes: ['repository:write', 'repository:admin'], get: () => undefined,
    };
    request.endpointPolicy = classifyEndpointPolicy(request);
    const answer = await admit(runtime, db, request);
    expect(answer).toBe(403);
  });

  it('allows repository-only link saves when AI extraction is disabled', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const runtime = { mode: 'multi-user', quotaMonthlyUnits: 1 } as RuntimeConfig;
    const request: any = {
      path: '/api/links', method: 'POST', body: { url: 'https://example.test', autoAiExtract: false }, endpointPolicy: 'repository:write',
      securityContext: context, serviceTokenScopes: ['repository:write'], get: () => undefined,
    };
    const answer = await admit(runtime, db, request);
    expect(answer).toBe('admitted');
  });

  it('does not charge or block read-only AI status endpoints', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    db.recordAiUsage({
      id: 'existing', actorId: 'service-1', workspaceId: 'workspace-1', operation: 'qa', model: 'flash', source: 'test',
      inputTokens: 10, outputTokens: 0, weightedUnits: 10, status: 'completed',
    });
    const runtime = { mode: 'multi-user', quotaMonthlyUnits: 10 } as RuntimeConfig;
    const request: any = {
      path: '/api/ai/usage', method: 'GET', body: {}, endpointPolicy: 'ai:execute',
      securityContext: context, serviceTokenScopes: ['ai:execute'], get: () => undefined,
    };
    const answer = await admit(runtime, db, request);
    expect(answer).toBe('admitted');
  });

  it('records retries and fallbacks as separate provider attempts', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'mcp-synthesis', 'mcp', 1000, 10);
    await runWithAiUsagePermit(permit, async () => {
      await recordAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40, status: 'failed', attempt: 1 });
      await recordAiProviderAttempt({ model: 'gemini-flash-lite', inputCharacters: 40, outputCharacters: 20, status: 'completed', attempt: 2 });
    });
    const records = db.getAiUsage('workspace-1').filter((record) => record.status !== 'released');
    expect(records).toHaveLength(2);
    expect(new Set(records.map((record) => record.requestId)).size).toBe(2);
    expect(records.map((record) => record.status).sort()).toEqual(['completed', 'failed']);
  });

  it('does not consume monthly quota for failed provider attempts', () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    db.recordAiUsage({
      id: 'failed', actorId: 'service-1', workspaceId: 'workspace-1', operation: 'qa', model: 'flash', source: 'test',
      inputTokens: 100, outputTokens: 0, weightedUnits: 100, status: 'failed',
    });
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    expect(db.getAiUsageTotal('workspace-1', monthStart)).toBe(0);
    expect(db.getAiUsageCommittedTotal('workspace-1', monthStart)).toBe(0);
  });

  it('admits each provider attempt atomically before the provider call', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'qa', 'mcp', 10, 1);
    await runWithAiUsagePermit(permit, async () => {
      const reservation = await beginAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40 });
      expect(reservation).toBeTruthy();
      await expect(beginAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 4 })).rejects.toThrow(AiQuotaExceededError);
      await recordAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40, outputCharacters: 0, status: 'completed', attempt: 1, reservationId: reservation });
    });
    expect(db.getAiUsageTotal('workspace-1', new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString())).toBe(10);
  });

  it('frees failed attempt reservations for retries but still blocks concurrent oversubscription', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'qa', 'test', 10, 1);
    await runWithAiUsagePermit(permit, async () => {
      const first = await beginAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40 });
      await expect(createServiceAiPermit(context, new SqliteAiUsageStore(db), 'qa', 'test', 10, 1)).rejects.toThrow(AiQuotaExceededError);
      await recordAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40, status: 'failed', attempt: 1, reservationId: first });
      const retry = await beginAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40 });
      await recordAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40, status: 'completed', attempt: 2, reservationId: retry });
    });
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    expect(db.getAiUsageTotal('workspace-1', since)).toBe(10);
    expect(db.getAiUsageCommittedTotal('workspace-1', since)).toBe(10);
    await expect(createServiceAiPermit(context, new SqliteAiUsageStore(db), 'qa', 'test', 10, 1)).rejects.toThrow(AiQuotaExceededError);
  });

  it('aggregates the whole UTC month but only loads the latest 30 completed or failed attempts', async () => {
    const db = database();
    const workspaceId = 'workspace-1';
    db.ensureWorkspace(workspaceId);
    const model = 'gemini-helium';
    const base = {
      workspaceId, model, operation: 'qa', actorId: 'service-1', source: 'test',
      inputTokens: 12, outputTokens: 3, weightedUnits: 15, createdAt: '2026-12-01T00:00:00.000Z',
    };
    for (let i = 0; i < 40; i++) {
      db.recordAiUsage({ ...base, id: String(i), status: i % 2 ? 'completed' : 'failed' });
    }
    db.recordAiUsage({ ...base, id: 'reserved', status: 'reserved' });
    db.recordAiUsage({ ...base, id: 'future', status: 'completed', createdAt: '2027-01-01T00:00:00.000Z' });
    const ledger = vi.spyOn(db, 'getAiUsage');
    const stats = await getPersistedOrchestratorStats(new SqliteAiUsageStore(db), workspaceId, ModelOrchestrator.getStats(googleConfig), new Date('2026-12-12T00:00:00.000Z'));
    expect(ledger).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ totalRequests: 40, failureCount: 20, successCount: 20,
      modelBreakdown: { [model]: 40 }, taskBreakdown: { qa: 40 } });
    expect(stats.activeModels.find(item => item.id === model)?.status).toBe('degraded');
    expect(stats.recentLogs.map(item => item.id)).toEqual(Array.from({ length: 30 }, (_, i) => String(39 - i)));
    expect(stats.recentLogs[0].tokenEstimate).toBe(15);
  });

  it('persists monthly quota and scoped attempt stats across reopening SQLite', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-restart-'));
    const file = path.join(dir, 'usage.db');
    let db = new OmniLinkDB(file);
    cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    for (const workspaceId of ['workspace-1', 'workspace-2', 'empty']) db.ensureWorkspace(workspaceId);
    const record = { actorId: 'service-1', operation: 'qa', model: 'gemini-3.7-flash', source: 'test', inputTokens: 10, outputTokens: 0, weightedUnits: 10 };
    db.recordAiUsage({ ...record, id: 'completed', workspaceId: 'workspace-1', status: 'completed' });
    db.recordAiUsage({ ...record, id: 'failed', workspaceId: 'workspace-1', status: 'failed' });
    db.recordAiUsage({ ...record, id: 'old', workspaceId: 'workspace-1', status: 'completed', createdAt: '2000-01-01T00:00:00.000Z' });
    db.recordAiUsage({ ...record, id: 'other', workspaceId: 'workspace-2', status: 'completed' });
    db.recordAiUsage({ ...record, id: 'reserved', workspaceId: 'workspace-1', status: 'reserved' });
    db.recordAiUsage({ ...record, id: 'released', workspaceId: 'workspace-1', status: 'released' });
    db.close();
    db = new OmniLinkDB(file);
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    expect(db.getAiUsageTotal('workspace-1', since)).toBe(10);
    expect(db.getAiUsageBalance('workspace-1', since)).toEqual({ used: 10, reserved: 10 });
    expect(db.getAiUsageCommittedTotal('workspace-1', since)).toBe(20);
    const catalog = ModelOrchestrator.getStats(googleConfig);
    // Seed shared telemetry to prove neither populated nor empty workspaces expose it.
    catalog.totalRequests = 99;
    catalog.totalEstimatedCostUsd = 12;
    catalog.avgLatencyMs = 123;
    catalog.recentLogs = [{ id: 'other-workspace-secret' } as any];
    catalog.activeModels[0].usageCount = 99;
    catalog.activeModels[0].status = 'degraded';
    catalog.activeModels[0].estimatedCostUsd = 12;
    const stats = await getPersistedOrchestratorStats(new SqliteAiUsageStore(db), 'workspace-1', catalog);
    expect(stats).toMatchObject({ totalRequests: 2, successCount: 1, failureCount: 1, totalEstimatedCostUsd: 0, avgLatencyMs: 0, modelBreakdown: { 'gemini-3.7-flash': 2 }, taskBreakdown: { qa: 2 } });
    expect(stats.recentLogs.map((log) => log.id).sort()).toEqual(['completed', 'failed']);
    expect(stats.recentLogs.every((log) => log.targetUrlOrPrompt === '[redacted]')).toBe(true);
    const empty = await getPersistedOrchestratorStats(new SqliteAiUsageStore(db), 'empty', catalog);
    expect(empty).toMatchObject({ totalRequests: 0, successCount: 0, failureCount: 0, recentLogs: [], modelBreakdown: {}, totalEstimatedCostUsd: 0 });
    expect(empty.activeModels.every((model) => model.usageCount === 0 && model.estimatedCostUsd === 0)).toBe(true);
    expect(empty.activeModels.every((model) => model.status === 'standby')).toBe(true);
    expect(catalog.totalRequests).toBe(99);
  });

  it('propagates quota denial through hybrid search and indexing', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const engine = new HybridSearchEngine(db);
    const provider = fakeEmbedder('gemini-embedding-001', vi.fn(), vi.fn());
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-query', 'test', 1, 1);
    await expect(runWithAiUsagePermit(permit, () => engine.search('query requiring tokens', provider, {}, 'workspace-1')))
      .rejects.toBeInstanceOf(AiQuotaExceededError);
    expect(provider.embed).not.toHaveBeenCalled();

    const indexingPermit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-indexing', 'test', 1, 1);
    await expect(runWithAiUsagePermit(indexingPermit, () => engine.indexLink({
      id: 'link-1', url: 'https://example.test', title: 'A sufficiently long title', description: '', platform: 'article',
      category: 'Dev & Tech', tags: [], summary: { tldr: 'Summary', keyTakeaways: [] }, notes: '', isFavorite: false,
      isArchived: false, readStatus: 'unread', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      readingTimeMinutes: 1, aiScore: 1,
    } as any, provider, 'workspace-1'))).rejects.toBeInstanceOf(AiQuotaExceededError);
    expect(provider.embed).not.toHaveBeenCalled();
  });

  it('charges a reply that arrives in the wrong format before falling back', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })!;
    const reply = 'Sure! Here are some tags: rust, async.';
    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [{ type: 'text', text: reply }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      } as any,
    });
    const ai = createAiRuntime(config, () => ({ languageModel: () => model }));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'auto-tag', 'test', 1000, 1);

    const result = await runWithAiUsagePermit(permit, () =>
      ModelOrchestrator.executeStructuredPrompt(ai, { taskType: 'auto_tagging' }, 'Tag this bookmark', AutoTagSchema));

    expect(result.data).toBeNull();
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    // One billed attempt per model in the fast chain (Haiku only), charged for prompt and reply.
    const billed = db.getAiUsage('workspace-1').filter((row) => row.status === 'failed_billed');
    expect(billed).toHaveLength(1);
    expect(billed[0].outputTokens).toBe(Math.ceil(reply.length / 4));
    expect(db.getAiUsageBalance('workspace-1', since).used).toBeGreaterThan(0);
  });

  it('charges an attempt that timed out, but not one the provider rejected', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })!;
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const rejected = new APICallError({ message: 'invalid key', url: 'u', requestBodyValues: {}, statusCode: 401, isRetryable: false });
    const errors = [timeout, rejected];
    const ai = {
      config,
      embedder: null,
      generator: { generate: vi.fn(async () => { throw errors.shift(); }) },
    } as any;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'auto-tag', 'test', 100_000, 1);

    // The reasoning chain is Sonnet then Haiku: the timeout falls back, the 401 ends the chain.
    await runWithAiUsagePermit(permit, () =>
      ModelOrchestrator.executeStructuredPrompt(ai, { taskType: 'deep_reasoning' }, 'Tag this bookmark', AutoTagSchema));

    // Each attempt also leaves a released reservation row; compare the charges only.
    const rows = db.getAiUsage('workspace-1').filter((row) => row.status !== 'released');
    const byModel = Object.fromEntries(rows.map((row) => [row.model, row]));
    expect(byModel['claude-sonnet-5-6']).toMatchObject({ status: 'failed_billed', outputTokens: 8_000 });
    expect(byModel['claude-haiku-5-5']).toMatchObject({ status: 'failed', outputTokens: 0 });
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    expect(db.getAiUsageBalance('workspace-1', since).used).toBeGreaterThan(0);
  });

  it('charges an embedding call that timed out', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const engine = new HybridSearchEngine(db);
    const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    const embedder = fakeEmbedder('openai:text-embedding-3-small', async () => { throw timeout; });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'embedding-query', 'test', 1000, 1);

    await runWithAiUsagePermit(permit, () => engine.generateEmbedding('a query worth embedding', embedder));

    const charged = db.getAiUsage('workspace-1').filter((row) => row.status === 'failed_billed');
    expect(charged).toHaveLength(1);
    expect(charged[0].model).toBe('text-embedding-3-small');
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    expect(db.getAiUsageBalance('workspace-1', since).used).toBe(charged[0].weightedUnits);
  });

  it('weights the default Gemini models by their relative price', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const permit = await createServiceAiPermit(context, new SqliteAiUsageStore(db), 'weights', 'test', 100_000, 1);
    await runWithAiUsagePermit(permit, async () => {
      for (const model of ['gemini-helium', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']) {
        const reservationId = await beginAiProviderAttempt({ model, inputCharacters: 400 });
        await recordAiProviderAttempt({ model, inputCharacters: 400, status: 'completed', attempt: 1, reservationId });
      }
    });

    const units = Object.fromEntries(db.getAiUsage('workspace-1')
      .filter((row) => row.status === 'completed').map((row) => [row.model, row.weightedUnits]));
    expect(units).toEqual({ 'gemini-helium': 200, 'gemini-3.5-flash-lite': 50, 'gemini-3.1-flash-lite': 50 });
  });

  it('charges a billed failure but reports it as a failure', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const base = { actorId: 'service-1', workspaceId: 'workspace-1', operation: 'qa', model: 'gemini-helium', source: 'test',
      inputTokens: 10, outputTokens: 0, weightedUnits: 10 };
    for (let i = 0; i < 4; i++) db.recordAiUsage({ ...base, id: `billed-${i}`, status: 'failed_billed' });
    db.recordAiUsage({ ...base, id: 'unbilled', status: 'failed' });
    db.recordAiUsage({ ...base, id: 'ok', status: 'completed' });

    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
    expect(db.getAiUsageBalance('workspace-1', since).used).toBe(50);

    const stats = await getPersistedOrchestratorStats(new SqliteAiUsageStore(db), 'workspace-1', ModelOrchestrator.getStats(googleConfig));
    expect(stats).toMatchObject({ totalRequests: 6, successCount: 1, failureCount: 5 });
    expect(stats.activeModels.find((item) => item.id === 'gemini-helium')?.status).toBe('degraded');
    const billed = stats.recentLogs.find((log) => log.id === 'billed-0');
    expect(billed).toMatchObject({ success: false, error: 'Provider attempt failed.' });
  });

  it('keeps a paid reply, and does not pay twice, when the usage record fails', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const usage = new SqliteAiUsageStore(db);
    usage.record = () => Promise.reject(new Error('connection lost'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const generate = vi.fn(async () => ({ text: '{}', data: { tags: ['a'] } }));
    const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })!;
    const result = await runWithAiUsagePermit(await createServiceAiPermit(context, usage, 'auto-tag', 'test', 1000, 1), () =>
      ModelOrchestrator.executeStructuredPrompt({ config, embedder: null, generator: { generate } } as any, { taskType: 'auto_tagging' }, 'Tag this'));
    expect(result.data).toEqual({ tags: ['a'] });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('could not be recorded'));
  });

  it('does not charge or try other models when the quota hold cannot be made', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const usage = new SqliteAiUsageStore(db);
    const permit = await createServiceAiPermit(context, usage, 'qa', 'test', 100_000, 1);
    // The name a database driver gives a slow query. A provider timeout with it would be charged.
    usage.tryReserve = vi.fn(() => Promise.reject(Object.assign(new Error('query timed out'), { name: 'TimeoutError' })));
    const generate = vi.fn();
    const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })!;
    await expect(runWithAiUsagePermit(permit, () => ModelOrchestrator.executeStructuredPrompt(
      { config, embedder: null, generator: { generate } } as any, { taskType: 'deep_reasoning' }, 'Question'))).rejects.toThrow('query timed out');
    expect(usage.tryReserve).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    expect(db.getAiUsage('workspace-1').map((row) => row.status)).toEqual(['released']);
  });

  it('frees the hold of an unbilled call even when its record fails', async () => {
    const db = database();
    db.ensureWorkspace('workspace-1');
    const usage = new SqliteAiUsageStore(db);
    usage.record = () => Promise.reject(new Error('connection lost'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runWithAiUsagePermit(await createServiceAiPermit(context, usage, 'qa', 'test', 10, 1), async () => {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const reservationId = await beginAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40 });
        await recordAiProviderAttempt({ model: 'gemini-flash', inputCharacters: 40, status: 'failed', attempt, reservationId });
        expect(currentAiUsagePermit()?.usageUnrecorded).toBe(true);
      }
    });
  });

  it('makes no call, and keeps no hold, when making the hold uses up the time limit', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const db = database();
      db.ensureWorkspace('workspace-1');
      const usage = new SqliteAiUsageStore(db);
      const permit = await createServiceAiPermit(context, usage, 'qa', 'test', 100_000, 1);
      const reserve = usage.tryReserve.bind(usage);
      usage.tryReserve = async (...args) => { const hold = await reserve(...args); vi.setSystemTime(Date.now() + 88_000); return hold; };
      const generate = vi.fn();
      const config = resolveAiConfig({ OMNILINK_AI_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'k' })!;
      const result = await runWithAiUsagePermit(permit, () => ModelOrchestrator.executeStructuredPrompt(
        { config, embedder: null, generator: { generate } } as any, { taskType: 'deep_reasoning' }, 'Question'));
      expect(result.error).toContain('Deadline');
      expect(generate).not.toHaveBeenCalled();
      expect(db.getAiUsage('workspace-1').every((row) => row.status === 'released')).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
