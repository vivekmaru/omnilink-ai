import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import {
  LOCAL_REQUEST_CONTEXT,
  attachEndpointPolicy,
  attachLocalRequestContext,
  canAccessPolicy,
  classifyEndpointPolicy,
} from '../server/securityBoundary';

function request(path: string, method = 'GET'): Request {
  return { path, method } as Request;
}

describe('security boundary', () => {
  it('uses a server-owned local actor and workspace', () => {
    const req = request('/api/links');
    attachLocalRequestContext(req, {} as never, () => {});

    expect(req.securityContext).toEqual(LOCAL_REQUEST_CONTEXT);
    expect(req.securityContext?.actor.kind).toBe('local');
    expect(req.securityContext?.workspace.id).toBe('local-default');
    expect(req.securityContext?.authMethod).toBe('local');
  });

  it.each([
    ['GET', '/api/links', 'repository:read'],
    ['POST', '/api/links', 'repository:write'],
    ['DELETE', '/api/links/123', 'repository:delete'],
    ['POST', '/api/ai/ask', 'ai:execute'],
    ['POST', '/api/ai/embeddings/reindex', 'repository:admin'],
    ['POST', '/api/links/suggest-tags', 'ai:execute'],
    ['POST', '/api/links/check-duplicate', 'repository:read'],
    ['POST', '/api/rss/discover', 'repository:read'],
    ['POST', '/api/rss/feeds', 'repository:write'],
    ['HEAD', '/api/rss/feeds', 'repository:read'],
    ['POST', '/api/rss/feeds/1/sync', 'repository:admin'],
    ['POST', '/api/import', 'repository:admin'],
    ['POST', '/api/import/stage', 'repository:admin'],
    ['POST', '/api/import/cancel', 'repository:admin'],
    ['POST', '/api/import/commit', 'repository:admin'],
    ['POST', '/api/links/batch', 'repository:admin'],
    ['POST', '/api/links/merge/1', 'repository:admin'],
    ['POST', '/api/share/quick', 'repository:write'],
    ['GET', '/api/share/quick', 'repository:write'],
    ['HEAD', '/api/share/quick', 'repository:write'],
    ['POST', '/auth/logout', 'repository:read'],
    ['GET', '/auth/session', 'repository:read'],
    ['GET', '/api/auth/session', 'repository:read'],
    ['POST', '/api/auth/tokens', 'repository:admin'],
    ['GET', '/health', 'health:read'],
    ['GET', '/api/health', 'health:read'],
  ])('classifies %s %s and its Express path variants as %s', (method, path, expected) => {
    for (const variant of [path, path.toUpperCase(), `${path}/`, `${path.toUpperCase()}/`]) {
      expect(classifyEndpointPolicy(request(variant, method))).toBe(expected);
    }
  });

  it('attaches an endpoint policy for middleware consumers', () => {
    const req = request('/api/stats');
    attachEndpointPolicy(req, {} as never, () => {});
    expect(req.endpointPolicy).toBe('repository:read');
  });

  it('uses the role matrix for future authorization checks', () => {
    const viewer = { ...LOCAL_REQUEST_CONTEXT, workspace: { id: 'w', role: 'viewer' as const } };
    const editor = { ...LOCAL_REQUEST_CONTEXT, workspace: { id: 'w', role: 'editor' as const } };
    expect(canAccessPolicy(viewer, 'repository:read')).toBe(true);
    expect(canAccessPolicy(viewer, 'repository:write')).toBe(false);
    expect(canAccessPolicy(editor, 'ai:execute')).toBe(true);
    expect(canAccessPolicy(editor, 'repository:admin')).toBe(false);
  });
});
