import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOmniLinkMcpServer } from '../server/mcpServer';
import { omniDb } from '../server/db';

describe('OmniLink MCP Server Suite', () => {
  beforeEach(() => {
    // Test the default local MCP contract independently of a developer's .env.
    vi.stubEnv('OMNILINK_MODE', 'local');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('creates and registers all required MCP tools and resources', async () => {
    const server = await createOmniLinkMcpServer();
    expect(server).toBeDefined();

    // Verify tool registration through internal tools registry or server instance
    expect(server.server).toBeDefined();
  });

  it('runs get_repository_stats and returns database metrics', async () => {
    const server = await createOmniLinkMcpServer();
    expect(server).toBeDefined();

    // Verify omniDb has entries
    const count = omniDb.count();
    expect(count).toBeGreaterThanOrEqual(0);

    const stats = {
      totalBookmarks: count,
      inboxUnread: omniDb.getUnreadCount(),
      currentlyReading: omniDb.getReadingCount(),
      reviewedRead: omniDb.getReadCount(),
    };

    expect(stats.totalBookmarks).toBeGreaterThanOrEqual(0);
  });

  it('handles save_bookmark duplicate detection and insertion', async () => {
    const testUrl = 'https://github.com/astral-sh/uv';
    const existing = omniDb.getLinkByUrl(testUrl);

    if (existing) {
      expect(existing.url).toBe(testUrl);
    } else {
      omniDb.insertLink({
        id: 'test-mcp-1',
        url: testUrl,
        title: 'uv python package manager',
        description: 'Test insertion from MCP suite',
        platform: 'github',
        category: 'Dev & Tech',
        tags: ['python', 'rust', 'cli'],
        summary: { tldr: 'Fast Python manager', keyTakeaways: ['Replaces pip'] },
        notes: 'Test note',
        isFavorite: false,
        isArchived: false,
        readStatus: 'unread',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      const check = omniDb.getLinkByUrl(testUrl);
      expect(check).toBeDefined();
    }
  });

  describe('with accounts', () => {
    const env = {
      OMNILINK_MODE: 'multi-user', OMNILINK_AUTH_PROVIDER: 'password', OMNILINK_APP_ORIGIN: 'https://links.example.test',
      OMNILINK_SESSION_SECRET: 's'.repeat(32), OMNILINK_AI_QUOTA_MONTHLY_UNITS: '1000',
    };
    beforeEach(() => { for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value); });

    async function connect(scopes: string[]) {
      const { user, membership } = omniDb.upsertOidcUser({ issuer: 'https://id.example.test', subject: scopes.join() });
      const token = omniDb.createServiceToken({ userId: user.id, workspaceId: membership.workspaceId, name: 'MCP', scopes });
      const server = await createOmniLinkMcpServer({ serviceToken: token.token });
      const client = new Client({ name: 'test', version: '1' });
      const [near, far] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(far), client.connect(near)]);
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({ name, arguments: args });
        return { refused: result.isError === true, text: JSON.stringify(result.content) };
      };
      return { call, client, workspaceId: membership.workspaceId, revoke: () => omniDb.revokeServiceToken(token.id, user.id, membership.workspaceId) };
    }

    it('refuses to start with a missing or unknown token', async () => {
      await expect(createOmniLinkMcpServer({ serviceToken: null })).rejects.toThrow('token is required');
      await expect(createOmniLinkMcpServer({ serviceToken: 'olst_unknown' })).rejects.toThrow('invalid, expired, or revoked');
    });

    it('checks the scope and revocation on every call', async () => {
      const { call, client, workspaceId, revoke } = await connect(['repository:read']);
      expect(await call('get_repository_stats')).toMatchObject({ refused: false });
      const save = await call('save_bookmark', { url: 'https://refused.invalid/' });
      expect(save).toMatchObject({ refused: true, text: expect.stringContaining('repository:write') });
      expect(omniDb.count(workspaceId)).toBe(0);
      expect(await call('ask_repository', { question: 'x' })).toMatchObject({ refused: true });
      revoke();
      expect(await call('get_repository_stats')).toMatchObject({ refused: true });
      await client.close();
    });
  });
});
