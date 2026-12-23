import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_WORKSPACE_ID, OmniLinkDB } from '../server/db';
import type { LinkItem } from '../src/types';

// Runs the real server against a fake AI server that holds each reply until the
// test has edited the bookmark.
const root = path.resolve(import.meta.dirname, '..');
const EXTRACTED = {
  title: 'AI title', author: 'AI author', category: 'AI category', tags: ['ai-tag'],
  summary: { tldr: 'AI summary', keyTakeaways: ['One'], codeSnippets: null, quotes: null }, readingTimeMinutes: 7, aiScore: 91,
};

let dir: string;
let ai: http.Server;
let app: ChildProcess | undefined;
let closed: Promise<unknown>;
let base: string;
let output = '';
const waiting = new Map<string, () => void>();

function link(id: string, tldr = 'Old summary'): LinkItem {
  const now = new Date().toISOString();
  return {
    id, url: `https://${id}.invalid/`, title: 'Old title', notes: 'Old notes', platform: 'article', category: 'Old category',
    tags: ['old', 'removed'], summary: { tldr }, isFavorite: false, isArchived: false, readStatus: 'unread', createdAt: now, updatedAt: now,
  } as LinkItem;
}

async function until<T>(read: () => T | Promise<T>, what: string, limitMs = 15_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + limitMs;
  while (Date.now() < deadline) {
    if (app && app.exitCode !== null) break;
    const value = await read();
    if (value) return value as NonNullable<T>;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}.\n${output.slice(-2000)}`);
}

async function call(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const read = async (id: string): Promise<LinkItem> =>
  (await call('GET', '/api/links?isArchived=all')).body.links.find((item: LinkItem) => item.id === id);

/** Edit the bookmark once its AI call has started, then let the AI answer. */
async function editDuringCall(id: string, edit: () => Promise<unknown>): Promise<void> {
  await until(() => waiting.has(id), `the AI call for ${id}`);
  await edit();
  waiting.get(id)!();
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-edits-'));
  fs.mkdirSync(path.join(dir, 'data'));
  const db = new OmniLinkDB(path.join(dir, 'data', 'omnilink.db'));
  for (const id of ['merge', 'extract', 'untouched', 'deleted']) db.insertLink({ ...link(id), aiSummary: { tldr: 'Older field' } });
  db.insertLink(link('broken', 'Article URL: https://x.invalid Comments URL: https://y.invalid'));
  db.close();

  ai = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; }).on('end', () => {
      const id = /https:\/\/(\w+)\.invalid/.exec(text)?.[1] ?? '';
      waiting.set(id, () => {
        waiting.delete(id);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 1, model: 'm',
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(EXTRACTED) } }],
        }));
      });
    });
  }).listen(0, '127.0.0.1');
  await until(() => ai.listening, 'the fake AI server');

  const probe = createServer().listen(0, '127.0.0.1');
  await until(() => probe.listening, 'a free port');
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  base = `http://127.0.0.1:${port}`;

  app = spawn(process.execPath, [path.join(root, 'node_modules/tsx/dist/cli.mjs'), path.join(root, 'server.ts')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port), OMNILINK_MODE: 'local',
      OMNILINK_AI_PROVIDER: 'ollama', OMNILINK_AI_MODEL: 'm', OMNILINK_EMBEDDING_MODEL: 'none',
      OLLAMA_BASE_URL: `http://127.0.0.1:${(ai.address() as AddressInfo).port}/v1`,
    },
  });
  closed = new Promise((resolve) => app!.once('close', resolve));
  for (const stream of [app.stdout, app.stderr]) stream!.on('data', (chunk) => { output += chunk; });
  // Starting takes 2 s alone, but much longer on a busy machine.
  await until(() => fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) }).then((res) => res.ok, () => false), 'the server', 60_000);
}, 70_000);

afterAll(async () => {
  if (app) {
    app.kill();
    await closed;
  }
  ai?.closeAllConnections();
  ai?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const edit = { tags: ['old', 'mine'], notes: 'My notes' };

describe('edits made while the AI is working', () => {
  // First, because the server starts this call by itself and stops waiting after 30 s.
  it('survive the startup repair, which indexes the repaired text', async () => {
    await editDuringCall('broken', () => call('PUT', '/api/links/broken', { ...edit, title: 'My title' }));
    const saved = await until(async () => {
      const current = await read('broken');
      return current.summary.tldr === 'AI summary' && current;
    }, 'the repair');
    expect(saved).toMatchObject({ notes: 'My notes', tags: ['old', 'mine', 'ai-tag'], title: 'My title', category: 'AI category' });
    const db = new OmniLinkDB(path.join(dir, 'data', 'omnilink.db'));
    try {
      await until(() => {
        const row = (db as any).db.prepare('SELECT text_chunk FROM embeddings WHERE link_id = ? AND workspace_id = ?').get('broken', LOCAL_WORKSPACE_ID);
        return row?.text_chunk.includes('AI summary');
      }, 'the new index entry');
    } finally {
      db.close();
    }
  }, 20_000);

  it('survive a merge', async () => {
    const merging = call('POST', '/api/links/merge/merge', { tags: ['merged'], notes: 'Extra', autoAiExtract: true });
    await editDuringCall('merge', () => call('PUT', '/api/links/merge', edit));
    expect((await merging).status).toBe(200);
    const saved = await read('merge');
    expect(saved.tags).toEqual(['old', 'mine', 'merged', 'ai-tag']);
    expect(saved.notes).toMatch(/^My notes\n\n.*\nExtra$/s);
    expect(saved.summary.tldr).toBe('AI summary');
  }, 20_000);

  it('survive a re-extraction, which still fills in the other fields', async () => {
    const extracting = call('POST', '/api/ai/extract', { url: 'https://extract.invalid/', linkId: 'extract' });
    await editDuringCall('extract', () => call('PUT', '/api/links/extract', { ...edit, category: 'My category' }));
    const reply = await extracting;
    expect(reply.status).toBe(200);
    // The web app shows this copy, so it must be the saved one.
    expect(reply.body.link).toMatchObject({ category: 'My category', tags: ['old', 'mine', 'ai-tag'] });
    expect(await read('extract')).toMatchObject({ notes: 'My notes', tags: ['old', 'mine', 'ai-tag'], category: 'My category', title: 'AI title', aiScore: 91, summary: { tldr: 'AI summary' } });
  }, 20_000);

  it('do not stop AI results from replacing old values', async () => {
    const extracting = call('POST', '/api/ai/extract', { url: 'https://untouched.invalid/', linkId: 'untouched', title: 'Old title' });
    await editDuringCall('untouched', async () => {});
    await extracting;
    expect(await read('untouched')).toMatchObject({ title: 'AI title', category: 'AI category', tags: ['old', 'removed', 'ai-tag'] });
    // Some views fall back to this older field, so it must not keep the old text.
    expect((await read('untouched')).aiSummary).toBeUndefined();
  }, 20_000);

  it('do not bring back a deleted bookmark', async () => {
    const merging = call('POST', '/api/links/merge/deleted', { autoAiExtract: true });
    await editDuringCall('deleted', () => call('DELETE', '/api/links/deleted'));
    expect((await merging).status).toBe(409);
    expect(await read('deleted')).toBeUndefined();
  }, 20_000);
});
