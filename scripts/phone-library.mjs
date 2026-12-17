// Serve the real production build with an isolated library for USB device checks.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const active = Number(process.argv[2]);
if (![750, 7500].includes(active) || process.argv.length !== 3) {
  console.error('Usage: node scripts/phone-library.mjs 750|7500');
  process.exit(1);
}

function bookmark(i) {
  const createdAt = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
  const title = i === 1 ? 'Final bookmark' : i % 3 === 0
    ? `Library entry ${i} with a longer title that wraps across several lines on a phone`
    : `Library entry ${i}`;
  return {
    id: `sample-${i}`,
    url: `https://sample.invalid/${i}`,
    title,
    platform: 'article',
    category: `Topic ${i % 7}`,
    tags: ['sample', `group-${i % 9}`],
    summary: { tldr: i % 3 === 0 ? 'An example of a longer description that wraps below the title on a narrow screen.' : 'A short description.' },
    isFavorite: i % 5 === 0,
    isArchived: i % 4 === 0,
    readStatus: 'unread',
    createdAt,
    updatedAt: createdAt,
    readerSnapshot: {
      title,
      contentMarkdown: `Synthetic reader text for entry ${i}.`,
      readingTimeMinutes: 1,
      wordCount: 6,
      extractedAt: createdAt,
    },
  };
}

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const artifact = join(dist, 'server.cjs');
await Promise.all([access(artifact), access(join(dist, 'index.html'))]);

const host = '127.0.0.1';
const socket = createServer().listen(0, host);
await once(socket, 'listening');
const { port } = socket.address();
const cwd = await mkdtemp(join(tmpdir(), 'omnilink-phone-'));
try {
  const data = join(cwd, 'data');
  await mkdir(data);
  await symlink(dist, join(cwd, 'dist'), 'junction');
  await writeFile(join(data, 'rss_feeds.json'), '[]');
  const links = Array.from({ length: active * 4 / 3 }, (_, index) => bookmark(index + 1));
  await writeFile(join(data, 'repository.json'), JSON.stringify(links));

  await new Promise(resolve => socket.close(resolve));
  const server = spawn(process.execPath, [artifact], {
    cwd,
    env: { NODE_ENV: 'production', OMNILINK_MODE: 'local', OMNILINK_HOST: host, PORT: String(port) },
    stdio: 'inherit',
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => server.kill('SIGTERM'));
  }
  console.log(`${active} active bookmarks. Android USB: adb reverse --no-rebind tcp:${port} tcp:${port}`);
  console.log(`Clean up with adb reverse --remove tcp:${port}, then Ctrl+C here.`);
  const [code, signal] = await once(server, 'close');
  process.exitCode = code ?? (['SIGTERM', 'SIGINT'].includes(signal) ? 0 : 1);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
