import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configuredAi, configuredAiError, setAiSettingsSource } from '../server/ai';
import { resolveAiConfig } from '../server/ai/config';
import { describeAiSettings, parseStoredSettings, withSavedSettings, type AiSettings } from '../server/ai/settings';
import { createAiSettingsRouter, loadAiSettings } from '../server/aiSettingsRoutes';
import { OmniLinkDB } from '../server/db';
import { HybridSearchEngine } from '../server/hybridSearch';
import { classifyEndpointPolicy } from '../server/securityBoundary';
import type { LinkItem } from '../src/types';
import { fakeEmbedder } from './fakeEmbedder';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setAiSettingsSource(() => null);
  vi.restoreAllMocks();
});

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-settings-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'test.db');
}

function open(file = tempFile()): OmniLinkDB {
  const db = new OmniLinkDB(file);
  cleanups.push(() => db.close());
  return db;
}

const none = { fast: '', standard: '', reasoning: '' };
const claude: AiSettings = { provider: 'anthropic', models: none, embedding: 'google:gemini-embedding-001' };
const keys = { GEMINI_API_KEY: 'g', ANTHROPIC_API_KEY: 'a' };

describe('saved AI settings and the environment', () => {
  const resolve = (env: NodeJS.ProcessEnv, saved: AiSettings | null) => resolveAiConfig(withSavedSettings(env, saved));

  it('prefers a saved provider over one implied by a key', () => {
    expect(resolve(keys, null)?.provider).toBe('google');
    expect(resolve(keys, claude)).toMatchObject({ provider: 'anthropic', embedding: { profile: 'gemini-embedding-001' } });
    expect(resolve(keys, { ...claude, provider: 'none' })).toBeNull();
  });

  it('lets an explicit variable win, without the models saved for another provider', () => {
    const saved = { ...claude, models: { ...none, fast: 'claude-sonnet-5-6' } };
    expect(resolve(keys, saved)?.roles.fast[0].model).toBe('claude-sonnet-5-6');
    const google = resolve({ ...keys, OMNILINK_AI_PROVIDER: 'google' }, saved)!;
    expect(google.provider).toBe('google');
    expect(google.roles.fast[0]).toEqual({ provider: 'google', model: 'gemini-3.1-flash-lite' });
  });

  it('applies a shared model variable over saved per-job models', () => {
    const saved = { ...claude, models: { ...none, fast: 'claude-sonnet-5-6' } };
    const config = resolve({ ...keys, OMNILINK_AI_MODEL: 'claude-opus-5-6' }, saved)!;
    expect(config.roles.fast[0].model).toBe('claude-opus-5-6');
  });

  it('describes locks, missing keys and errors without exposing keys', () => {
    const env = { ...keys, GEMINI_API_KEY: 'secret-key-value', OMNILINK_AI_MODEL_FAST: 'claude-haiku-5-5' };
    const view = describeAiSettings(env, claude);
    expect(view.locked).toEqual({ models: { fast: 'OMNILINK_AI_MODEL_FAST' } });
    expect(view.providers.find((item) => item.id === 'openai')).toMatchObject({ ready: false, keyVariable: 'OPENAI_API_KEY' });
    expect(JSON.stringify(view)).not.toContain('secret-key-value');

    const broken = describeAiSettings({ GEMINI_API_KEY: 'g' }, claude);
    expect(broken).toMatchObject({ provider: 'anthropic', active: null });
    expect(broken.error).toContain('ANTHROPIC_API_KEY');
  });

  it('keeps text AI on when only the saved search model loses its key', () => {
    const env = { ANTHROPIC_API_KEY: 'a' };
    expect(resolve(env, claude)).toMatchObject({ provider: 'anthropic', embedding: null });
    const view = describeAiSettings(env, claude);
    expect(view.error).toBeNull();
    expect(view.warning).toContain('GEMINI_API_KEY');
    expect(resolve({ ...env, OMNILINK_AI_PROVIDER: 'openai', OPENAI_API_KEY: 'o' }, claude)?.provider).toBe('openai');
  });

  it('treats an unreadable stored value as nothing saved', () => {
    for (const value of [null, '', '{', '{"provider":"mistral"}', '{"provider":"google","apiKey":"x"}']) {
      expect(parseStoredSettings(value)).toBeNull();
    }
  });
});

describe('saved settings across processes', () => {
  it('survives a restart and reaches another process without one', () => {
    vi.stubEnv('GEMINI_API_KEY', 'g');
    vi.stubEnv('ANTHROPIC_API_KEY', 'a');
    cleanups.push(() => { vi.unstubAllEnvs(); });
    const file = tempFile();
    const web = open(file);
    const mcp = open(file);
    setAiSettingsSource(() => loadAiSettings(mcp));
    expect(configuredAi()?.config.provider).toBe('google');

    web.setAppSetting('ai', JSON.stringify(claude));

    expect(configuredAi()?.config.provider).toBe('anthropic');
    expect(configuredAi()).toBe(configuredAi()); // Rebuilt only when the choice changes.
    expect(loadAiSettings(open(file))).toEqual(claude);
  });

  it('turns AI off with a reason when the saved provider loses its key', () => {
    vi.stubEnv('GEMINI_API_KEY', 'g');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    cleanups.push(() => { vi.unstubAllEnvs(); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setAiSettingsSource(() => claude);
    expect(configuredAi()).toBeNull();
    expect(configuredAiError()).toContain('ANTHROPIC_API_KEY');
  });
});

describe('AI settings routes', () => {
  async function start(options: { editable?: boolean; env?: NodeJS.ProcessEnv; createRuntime?: any } = {}) {
    const db = open();
    const onEmbeddingChange = vi.fn();
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/api/settings/ai', createAiSettingsRouter({
      db, editable: options.editable ?? true, env: options.env ?? keys, onEmbeddingChange, createRuntime: options.createRuntime,
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise<void>((done) => server.close(() => done())));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/settings/ai`;
    const send = (method: string, body: unknown, path = '') => fetch(base + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const save = async (choice: unknown) => {
      const { revision } = await (await fetch(base)).json();
      return send('PUT', { ...(choice as object), revision });
    };
    return { db, base, send, save, onEmbeddingChange };
  }

  it('saves a choice and re-indexes only when the embedding model changes', async () => {
    const { base, save, db, onEmbeddingChange } = await start({ env: { ...keys, OPENAI_API_KEY: 'o' } });
    const saved = await save(claude);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ provider: 'anthropic', active: { embedding: 'gemini-embedding-001' } });
    expect(loadAiSettings(db)).toEqual(claude);
    expect(onEmbeddingChange).not.toHaveBeenCalled();

    // Turning search by meaning off keeps the index, so there is nothing to do.
    await save({ ...claude, embedding: 'none' });
    expect(onEmbeddingChange).not.toHaveBeenCalled();

    await save({ ...claude, embedding: 'openai:text-embedding-3-small' });
    expect(onEmbeddingChange).toHaveBeenCalledTimes(1);
    expect((await (await fetch(base)).json()).embedding).toBe('openai:text-embedding-3-small');
  });

  it('refuses unusable choices, keys and URLs, and keeps the previous one', async () => {
    const { save, db } = await start();
    await save(claude);
    for (const body of [
      { ...claude, provider: 'openai' }, // No key on the server.
      { ...claude, provider: 'ollama' }, // Needs a model.
      { ...claude, apiKey: 'sk-secret' },
      { ...claude, baseURL: 'http://169.254.169.254/' },
      { ...claude, models: { ...none, fast: 'two words' } },
      { ...claude, embedding: '' },
      { ...claude, embedding: 'nomic-embed-text' }, // Means Anthropic, which has no embeddings.
      { ...claude, embedding: 'openai:text-embedding-3-small' }, // No key on the server.
      {},
    ]) {
      expect((await save(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(loadAiSettings(db)).toEqual(claude);
  });

  it('rejects the requests another website could send', async () => {
    const createRuntime = vi.fn();
    const { base, db } = await start({ createRuntime });
    for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'multipart/form-data; boundary=x']) {
      for (const [method, path] of [['POST', '/test'], ['PUT', '']]) {
        const res = await fetch(base + path, { method, headers: { 'Content-Type': type }, body: JSON.stringify(claude) });
        expect(res.status, `${method} ${type}`).toBe(415);
      }
    }
    expect(loadAiSettings(db)).toBeNull();
    expect(createRuntime).not.toHaveBeenCalled();
  });

  it('is read-only in multi-user mode and ignores a choice saved in local mode', async () => {
    const { base, send, db } = await start({ editable: false });
    db.setAppSetting('ai', JSON.stringify(claude));
    expect((await send('PUT', claude)).status).toBe(403);
    expect((await send('POST', claude, '/test')).status).toBe(403);
    expect(await (await fetch(base)).json()).toEqual({ editable: false });
  });

  it('tests each distinct model once and reports failures without the prompt', async () => {
    const generate = vi.fn(async ({ model }: any) => {
      if (model.model === 'claude-sonnet-5-6') throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
      return { text: '', data: {} };
    });
    const embed = vi.fn(async () => [1]);
    const { send, db } = await start({
      createRuntime: (config: any) => ({ config, generator: { generate }, embedder: { profile: 'p', model: 'gemini-embedding-001', embed } }),
    });
    const res = await send('POST', claude, '/test');
    const { results } = await res.json();
    expect(results.map((item: any) => [item.model, item.ok])).toEqual([
      ['claude-haiku-5-5', true], ['claude-sonnet-5-6', false], ['gemini-embedding-001', true],
    ]);
    expect(results[1].error).toBe('No answer within the time limit.');
    expect(generate).toHaveBeenCalledTimes(2);
    expect(loadAiSettings(db)).toBeNull(); // Testing never saves.
  });

  it('refuses a save from a page that is out of date', async () => {
    const { base, send, save, db, onEmbeddingChange } = await start({ env: { ...keys, OPENAI_API_KEY: 'o' } });
    await save(claude);
    const { revision } = await (await fetch(base)).json(); // Tab B opens.
    await save({ ...claude, embedding: 'openai:text-embedding-3-small' }); // Tab A switches the index.
    expect(onEmbeddingChange).toHaveBeenCalledTimes(1);

    const stale = await send('PUT', { ...claude, models: { ...none, fast: 'claude-sonnet-5-6' }, revision });
    expect(stale.status).toBe(409);
    expect((await send('PUT', claude)).status).toBe(409); // No revision at all.
    expect(loadAiSettings(db)?.embedding).toBe('openai:text-embedding-3-small');
    expect(onEmbeddingChange).toHaveBeenCalledTimes(1);
  });

  it('does not store values that came from server variables', async () => {
    const { base, save, db } = await start({ env: { ...keys, OMNILINK_AI_MODEL: 'claude-opus-5-6', OMNILINK_EMBEDDING_MODEL: 'none' } });
    const view = await (await fetch(base)).json();
    expect(view.models.fast).toBe('claude-opus-5-6');
    const { provider: _provider, models, embedding } = view;
    expect((await save({ provider: 'anthropic', models, embedding })).status).toBe(200);
    expect(loadAiSettings(db)).toEqual({ provider: 'anthropic', models: none, embedding: '' });
    // Once the operator removes the variables, defaults apply again.
    expect(resolveAiConfig(withSavedSettings(keys, loadAiSettings(db)))?.roles.fast[0].model).toBe('claude-haiku-5-5');
  });

  it('never returns the address or password of the AI server', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { send } = await start({ env: { OLLAMA_BASE_URL: 'http://user:hunter2@127.0.0.1:9/v1' } });
    const ollama = { provider: 'ollama', models: { fast: 'm', standard: 'm', reasoning: 'm' }, embedding: 'ollama:e' };
    const body = await (await send('POST', ollama, '/test')).text();
    expect(JSON.parse(body).results).toHaveLength(2);
    expect(body).not.toMatch(/hunter2|127\.0\.0\.1/);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('hunter2');
  });

  it('needs the owner role to change settings, and never AI admission', () => {
    const policy = (method: string, path: string) => classifyEndpointPolicy({ method, path } as any);
    expect(policy('GET', '/api/settings/ai')).toBe('repository:read');
    expect(policy('PUT', '/api/settings/ai')).toBe('repository:admin');
    expect(policy('POST', '/API/Settings/ai/test/')).toBe('repository:admin');
  });
});

describe('re-indexing after a model change', () => {
  function link(id: string): LinkItem {
    const now = new Date().toISOString();
    return { id, url: `https://example.test/${id}`, title: id, platform: 'other', category: 'Other', tags: [], summary: { tldr: id },
      isFavorite: false, isArchived: false, readStatus: 'unread', createdAt: now, updatedAt: now };
  }

  it('can index again after a run fails to start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = open();
    db.insertLink(link('a'));
    const engine = new HybridSearchEngine(db, () => 'm');
    vi.spyOn(db, 'getUnindexedLinkIds').mockImplementationOnce(() => { throw new Error('database is locked'); });
    const embedder = fakeEmbedder('m', async () => [1]);
    await engine.runBackgroundIndexing(embedder);
    await engine.whenIdle();
    expect(await engine.runBackgroundIndexing(embedder)).toEqual({ indexed: 1, total: 1 });
  });

  it('stops a run for the old model and finishes with the new one', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const db = open();
    for (const id of ['a', 'b', 'c']) db.insertLink(link(id));
    let active = 'old';
    const engine = new HybridSearchEngine(db, () => active);
    const oldEmbed = vi.fn(async () => { active = 'new'; return [1]; });
    const newEmbed = vi.fn(async () => [2]);

    const first = engine.runBackgroundIndexing(fakeEmbedder('old', oldEmbed));
    expect(engine.indexing).toBe(true);
    await engine.whenIdle();
    await engine.runBackgroundIndexing(fakeEmbedder('new', newEmbed));
    await first;

    // The batch in flight finishes, but nothing from the old model is stored.
    expect(newEmbed).toHaveBeenCalledTimes(3);
    expect(db.getUnindexedLinkIds('local-default', 'new')).toEqual([]);
    expect(engine.indexing).toBe(false);
  });
});
