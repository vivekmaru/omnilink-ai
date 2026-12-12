import { afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Importing the MCP server opens the SQLite singleton. Redirect every data
// file before modules load, including the local JSON mirror and RSS settings.
vi.mock('../server/dataDirectory', () => {
  const DATA_DIR = mkdtempSync(join(tmpdir(), 'omnilink-vitest-'));
  afterAll(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  return { DATA_DIR };
});
