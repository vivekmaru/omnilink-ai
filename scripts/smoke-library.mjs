import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const artifact = fileURLToPath(new URL('../dist/server.cjs', import.meta.url));
const activeRoute = '/api/links';
const archiveRoute = `${activeRoute}?isArchived=true`;
const allRoute = `${activeRoute}?isArchived=all`;
const libraryRoute = `${allRoute}&view=library`;
const emptyLibrary = { total: 0, links: [] };

function fixture(id, isArchived, createdAt) {
  return {
    id,
    url: `https://smoke.invalid/${id}`,
    title: `Smoke test ${id}`,
    platform: 'article',
    category: 'Library smoke test',
    tags: ['smoke'],
    notes: `Private fixture for ${id}`,
    summary: { tldr: `A synthetic ${id} bookmark.` },
    isFavorite: !isArchived,
    isArchived,
    readStatus: isArchived ? 'read' : 'unread',
    createdAt,
    updatedAt: createdAt,
    readerSnapshot: {
      title: `Snapshot for ${id}`,
      contentMarkdown: `A saved ${id} snapshot.`,
      readingTimeMinutes: 1,
      wordCount: 4,
      extractedAt: createdAt,
    },
  };
}

async function writeLegacyLibrary(cwd, links) {
  const data = join(cwd, 'data');
  await mkdir(data, { recursive: true });
  await writeFile(join(data, 'repository.json'), JSON.stringify(links));
}

async function findFreePort() {
  const socket = createServer().listen(0, host);
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve, reject) => {
    socket.close(error => error ? reject(error) : resolve());
  });
  return port;
}

async function startServer(cwd) {
  const port = await findFreePort();
  const origin = `http://${host}:${port}`;
  // Keep inherited API keys, proxies and authentication configuration out of the server.
  const child = spawn(process.execPath, [artifact], {
    cwd,
    env: { NODE_ENV: 'production', OMNILINK_MODE: 'local', OMNILINK_HOST: host, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let startupError;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { output = (output + chunk).slice(-16_000); });
  }
  child.on('error', error => { startupError = error; });
  const exited = new Promise(resolve => child.once('close', resolve));

  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null || startupError) {
      await exited;
      return;
    }
    child.kill('SIGTERM');
    const stopped = await Promise.race([exited.then(() => true), delay(2_000, false, { ref: false })]);
    if (!stopped) {
      child.kill('SIGKILL');
      await exited;
    }
  }

  async function request(path, status, options) {
    const response = await fetch(`${origin}${path}`, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    const body = await response.text();
    assert.equal(response.status, status, `${options?.method ?? 'GET'} ${path}: ${body.slice(0, 400)}`);
    return { body: body ? JSON.parse(body) : undefined, headers: response.headers };
  }

  try {
    const deadline = Date.now() + 15_000;
    // Require this child's listener to come up before sending requests to the port.
    while (!output.includes(`OmniLink AI Server running on ${origin}`)) {
      if (startupError || child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Server exited before listening.', { cause: startupError });
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for the server to listen.');
      await delay(50);
    }
    const { body } = await request('/health', 200);
    assert.equal(body.status, 'ok');
    return { request, stop };
  } catch (error) {
    await stop();
    throw new Error(`Could not start ${artifact}. Build the server before running this test.\n${output}`, { cause: error });
  }
}

function restore(server, mode, links, status = 200, headers = {}) {
  return server.request('/api/import', status, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, links }),
  });
}

const root = await mkdtemp(join(tmpdir(), 'omnilink-library-smoke-'));
const servers = [];
async function runServer(cwd) {
  const server = await startServer(cwd);
  servers.push(server);
  return server;
}

try {
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const active = fixture('active', false, '2026-01-02T00:00:00.000Z');
  const archived = fixture('archived', true, '2026-01-01T00:00:00.000Z');
  await writeLegacyLibrary(sourceDir, [active, archived]);
  await writeLegacyLibrary(targetDir, []);

  const source = await runServer(sourceDir);
  const backup = await source.request(allRoute, 200);
  assert.equal(backup.body.total, 2);
  assert.deepEqual(backup.body.links.map(link => link.id), [active.id, archived.id]);
  for (const [index, original] of [active, archived].entries()) {
    const exported = backup.body.links[index];
    for (const [key, value] of Object.entries(original)) {
      assert.deepEqual(exported[key], value, `Exported ${original.id}.${key}`);
    }
  }

  const activeOnly = await source.request(activeRoute, 200);
  assert.deepEqual(activeOnly.body, { total: 1, links: [backup.body.links[0]] });
  assert.deepEqual((await source.request(archiveRoute, 200)).body, { total: 1, links: [backup.body.links[1]] });
  const activeTag = activeOnly.headers.get('etag');
  const allTag = backup.headers.get('etag');
  assert.ok(activeTag && allTag);
  assert.notEqual(activeTag, allTag);
  const conditional = (tag) => ({ headers: { 'If-None-Match': tag } });
  const library = await source.request(libraryRoute, 200, conditional(allTag));
  const libraryTag = library.headers.get('etag');
  assert.ok(libraryTag && libraryTag !== allTag && libraryTag !== activeTag);
  const cards = backup.body.links.map(({ readerSnapshot, ...link }, i) => ({ ...link, readerVersion: library.body.links[i].readerVersion }));
  assert.ok(cards.every(card => typeof card.readerVersion === 'string' && card.readerVersion));
  assert.deepEqual(library.body, { total: 2, links: cards });
  await source.request(libraryRoute, 304, conditional(libraryTag));
  await source.request(allRoute, 200, conditional(libraryTag));
  const filtered = await source.request(libraryRoute + '&q=archived', 200, conditional(libraryTag));
  assert.deepEqual(filtered.body, { total: 1, links: [cards[1]] });
  const saved = await source.request('/api/links/archived/saved-reader', 200);
  assert.deepEqual(saved.body, {
    id: archived.id, url: archived.url, updatedAt: archived.updatedAt, readerVersion: cards[1].readerVersion, snapshot: archived.readerSnapshot,
  });
  await source.request('/api/links/nonexistent/saved-reader', 404);
  const stats = await source.request('/api/stats', 200);
  assert.deepEqual(stats.body, {
    totalLinks: 2, unreadCount: 1, favoritesCount: 1, archivedCount: 1,
    platformCounts: { article: 2 }, platformBreakdown: { article: 2 },
    categoriesBreakdown: { 'Library smoke test': 2 },
    topCategories: [{ category: 'Library smoke test', count: 2 }],
    topTags: [{ tag: 'smoke', count: 2 }],
  });
  const statsTag = stats.headers.get('etag');
  assert.ok(statsTag);
  await source.request('/api/stats', 304, conditional(statsTag));
  await source.request('/api/stats', 200, conditional(allTag));
  await source.request(activeRoute, 304, conditional(activeTag));
  await source.request(allRoute, 304, conditional(allTag));
  await source.request(activeRoute, 200, conditional(allTag));
  await source.request(allRoute, 200, conditional(activeTag));
  await source.request(archiveRoute, 200, conditional(allTag));
  await source.stop();

  const target = await runServer(targetDir);
  assert.deepEqual((await target.request(allRoute, 200)).body, emptyLibrary);
  const emptyStats = await target.request('/api/stats', 200);
  assert.deepEqual(emptyStats.body, {
    totalLinks: 0, unreadCount: 0, favoritesCount: 0, archivedCount: 0,
    platformCounts: {}, platformBreakdown: {}, categoriesBreakdown: {}, topCategories: [], topTags: [],
  });
  assert.deepEqual((await restore(target, 'replace', backup.body.links)).body,
    { success: true, count: 2, skipped: 0, total: 2 });
  assert.deepEqual((await target.request(allRoute, 200)).body, backup.body);
  assert.deepEqual((await target.request('/api/stats', 200, conditional(emptyStats.headers.get('etag')))).body, stats.body);

  const extra = fixture('extra', false, '2026-01-03T00:00:00.000Z');
  delete extra.readerSnapshot;
  await restore(target, 'replace', [extra, { ...active, readStatus: 'invalid' }], 400);
  assert.deepEqual((await target.request(allRoute, 200)).body, backup.body);
  await restore(target, 'replace', [extra, { ...archived, url: extra.url }], 400);
  assert.deepEqual((await target.request(allRoute, 200)).body, backup.body);

  const staged = (action, data, status = 200, headers = {}) =>
    target.request('/api/import/' + action, status, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data),
    });
  const initialBatch = { mode: 'replace', total: 2, offset: 0, links: [extra] };
  const { uploadId } = (await staged('stage', initialBatch)).body;
  await staged('commit', { uploadId }, 409);
  await staged('cancel', { uploadId }, 409, { 'X-OmniLink-Workspace': 'other' });
  await staged('cancel', { uploadId });
  await staged('commit', { uploadId }, 404);
  assert.deepEqual((await target.request(allRoute, 200)).body, backup.body);

  const receipt = (await staged('stage', { ...initialBatch, links: [active] })).body;
  await staged('stage', { ...initialBatch, uploadId: receipt.uploadId, offset: 1, links: [archived] });
  assert.deepEqual((await staged('commit', { uploadId: receipt.uploadId })).body,
    { success: true, count: 2, skipped: 0, total: 2 });
  assert.deepEqual((await target.request(allRoute, 200)).body, backup.body);

  const mergeLinks = [...backup.body.links, extra];
  assert.deepEqual((await restore(target, 'merge', mergeLinks)).body,
    { success: true, count: 1, skipped: 2, total: 3 });
  const merged = (await target.request(allRoute, 200)).body;
  const beforeEdit = await target.request(libraryRoute, 200);
  assert.ok(!beforeEdit.body.links[0].readerVersion);
  await target.request('/api/links/extra/saved-reader', 404);
  assert.deepEqual(merged.links.map(link => link.id), [extra.id, active.id, archived.id]);
  assert.deepEqual((await restore(target, 'merge', mergeLinks)).body,
    { success: true, count: 0, skipped: 3, total: 3 });
  assert.deepEqual((await target.request(allRoute, 200)).body, merged);

  const quickShare = new URLSearchParams({ url: 'https://smoke.invalid/head', title: 'HEAD smoke test' });
  await target.request(`/api/share/quick?${quickShare}`, 204, { method: 'HEAD' });
  // Without a login, any page could trigger these.
  await target.request(`/api/share/quick?${quickShare}`, 405);
  await target.request(`/api/share/quick?${quickShare}`, 403, { method: 'POST', headers: { Origin: 'https://other.invalid' } });
  assert.deepEqual((await target.request(allRoute, 200)).body, merged);
  await restore(target, 'replace', [], 409, { 'X-OmniLink-Workspace': 'different-test-workspace' });
  assert.deepEqual((await target.request(allRoute, 200)).body, merged);

  const save = (path, method, body, status = 200) => target.request(path, status, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const edited = await save('/api/links/extra', 'PUT', { notes: 'First note' });
  assert.equal(edited.body.link.notes, 'First note');
  const afterEdit = await target.request(libraryRoute, 200, conditional(beforeEdit.headers.get('etag')));
  assert.equal(afterEdit.body.links[0].notes, 'First note');
  await save('/api/links/extra', 'PUT', { readStatus: 'invalid' }, 400);
  const combined = await save('/api/links/merge/extra', 'POST', {
    mode: 'smart', tags: ['second'], notes: 'Second note', autoAiExtract: false,
  });
  assert.deepEqual(combined.body.link.tags, ['smoke', 'second']);
  assert.match(combined.body.link.notes, /First note[\s\S]*Second note/);
  const updated = (await target.request(allRoute, 200)).body.links.find(link => link.id === 'extra');
  assert.equal(updated.notes, combined.body.link.notes);
  assert.equal(updated.readStatus, 'unread');
  const deletion = await target.request('/api/links/extra', 200, { method: 'DELETE' });
  assert.deepEqual(deletion.body, { success: true, id: 'extra' });
  await target.request('/api/links/extra', 404, { method: 'DELETE' });
  assert.deepEqual((await target.request(allRoute, 200)).body, backup.body);

  const subscription = {
    url: 'https://smoke.invalid/hnrss.org/feed.xml', siteUrl: 'https://smoke.invalid/',
    title: 'Shared title', autoAiExtract: false, initialSync: false,
    defaultTags: ['custom'], pollIntervalMinutes: 360,
  };
  const createFeed = async url => (await target.request('/api/rss/feeds', 201, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...subscription, url }),
  })).body.feed;
  const first = await createFeed(subscription.url);
  const second = await createFeed('https://smoke.invalid/other/feed.xml');
  assert.notEqual(first.id, second.id);
  assert.equal(first.lastFetchedAt, undefined);
  assert.equal(first.autoAiExtract, false);
  assert.equal(first.pollIntervalMinutes, 360);
  assert.deepEqual(first.defaultTags, ['custom']);
  const rssItem = { isRssFeedItem: true, feedTitle: first.title, feedId: first.id };
  await restore(target, 'replace', [
    { ...active, ...rssItem }, { ...archived, ...rssItem, readStatus: 'unread' },
    { ...extra, ...rssItem, feedId: second.id, readStatus: 'read' },
  ]);
  const feeds = (await target.request('/api/rss/feeds', 200)).body.feeds;
  const counts = id => {
    const { unreadCount, repoItemsCount } = feeds.find(feed => feed.id === id);
    return [unreadCount, repoItemsCount];
  };
  assert.deepEqual(counts(first.id), [1, 2]);
  assert.deepEqual(counts(second.id), [0, 1]);

  const large = fixture('large-snapshot', false, '2026-01-04T00:00:00.000Z');
  const snapshotLength = 10 * 1024 * 1024 + 1;
  large.readerSnapshot.contentMarkdown = 'x'.repeat(snapshotLength);
  large.readerSnapshot.wordCount = 1;
  const beforeLargeRestore = await target.request(allRoute, 200);
  assert.deepEqual((await restore(target, 'replace', [large])).body,
    { success: true, count: 1, skipped: 0, total: 1 });
  const largeBackup = await target.request(allRoute, 200, conditional(beforeLargeRestore.headers.get('etag')));
  assert.equal(largeBackup.body.total, 1);
  assert.equal(largeBackup.body.links[0].id, large.id);
  assert.equal(largeBackup.body.links[0].readerSnapshot.contentMarkdown.length, snapshotLength);
  assert.ok(largeBackup.body.links[0].readerSnapshot.contentMarkdown === large.readerSnapshot.contentMarkdown);
  const compact = await target.request(libraryRoute, 200);
  assert.ok(compact.body.links[0].readerVersion);
  assert.ok(JSON.stringify(compact.body).length < 1024);
  assert.equal(compact.headers.get('content-encoding'), null);
  const gzipOnly = await target.request(libraryRoute, 200, { headers: { 'Accept-Encoding': 'gzip, identity;q=0' } });
  assert.equal(gzipOnly.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(gzipOnly.body, compact.body);
  const article = await target.request('/api/links/large-snapshot/saved-reader', 200);
  assert.ok(article.body.snapshot.contentMarkdown === large.readerSnapshot.contentMarkdown);

  const batch = Array.from({ length: 32 }, (_, i) => ({
    ...fixture(`transport-${i}`, i % 4 === 0, active.createdAt),
    notes: `Café ☕ — ${i}`,
  }));
  await restore(target, 'replace', batch);
  const listing = (encoding, options = {}) => target.request(libraryRoute, 200, {
    ...options, headers: { 'Accept-Encoding': encoding },
  });
  const plain = await listing('identity');
  const compressed = await listing('gzip, deflate, br');
  assert.equal(plain.body.total, batch.length);
  assert.deepEqual(compressed.body, plain.body);
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.match(compressed.headers.get('content-type'), /^application\/json/);
  const compressedSize = Number(compressed.headers.get('content-length'));
  assert.ok(compressedSize > 0 && compressedSize < Number(plain.headers.get('content-length')));
  assert.equal(compressed.headers.get('etag'), plain.headers.get('etag'));
  const unchanged = await target.request(libraryRoute, 304, {
    headers: { 'Accept-Encoding': 'identity', 'If-None-Match': compressed.headers.get('etag') },
  });
  for (const reply of [plain, compressed, unchanged]) assert.match(reply.headers.get('vary'), /Accept-Encoding/i);
  assert.equal((await listing('gzip;q=0')).headers.get('content-encoding'), null);
  assert.equal((await listing('GZIP;Q=0, identity')).headers.get('content-encoding'), null);
  assert.equal((await listing('gzip;q=0.3, identity')).headers.get('content-encoding'), null);
  const head = await listing('gzip', { method: 'HEAD' });
  assert.equal(head.body, undefined);
  assert.equal(head.headers.get('content-encoding'), 'gzip');
  assert.equal(head.headers.get('content-length'), compressed.headers.get('content-length'));
  await target.request(libraryRoute, 406, { headers: { 'Accept-Encoding': 'identity;q=0, gzip;q=0' } });
  assert.equal((await target.request(allRoute, 200)).headers.get('content-encoding'), null);

  assert.deepEqual((await restore(target, 'replace', [], 200, { 'X-OmniLink-Workspace': 'local-default' })).body,
    { success: true, count: 0, skipped: 0, total: 0 });
  assert.deepEqual((await target.request(allRoute, 200)).body, emptyLibrary);
  await target.stop();
  // The old JSON may still exist after a crash between committing SQLite and writing the backup.
  await writeLegacyLibrary(targetDir, backup.body.links);
  const restarted = await runServer(targetDir);
  assert.deepEqual((await restarted.request(allRoute, 200)).body, emptyLibrary);
  const savedFeed = (await restarted.request('/api/rss/feeds', 200)).body.feeds.find(feed => feed.id === first.id);
  assert.equal(savedFeed.autoAiExtract, false);
  assert.equal(savedFeed.lastFetchedAt, undefined);
  assert.equal(savedFeed.unreadCount, 0);
  console.log('Library smoke test passed: backup round trip, filters, ETags, gzip, invalid restores, merge, HEAD, workspace guard, large snapshot, and restart.');
} finally {
  await Promise.all(servers.map(server => server.stop()));
  await rm(root, { recursive: true, force: true });
}
