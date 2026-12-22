import type { NextFunction, Request, Response } from 'express';
import type { ServiceTokenScope } from './auth/credentials';

export type RuntimeMode = 'local-single-user' | 'multi-user';
export type ActorKind = 'local' | 'user' | 'service';
export type WorkspaceRole = 'owner' | 'editor' | 'viewer';

export interface RequestContext {
  actor: {
    id: string;
    kind: ActorKind;
  };
  workspace: {
    id: string;
    role: WorkspaceRole;
  };
  authMethod: 'local' | 'session' | 'service-token';
  mode: RuntimeMode;
}

export type EndpointPolicy =
  | 'health:read'
  | 'repository:read'
  | 'repository:write'
  | 'repository:delete'
  | 'repository:admin'
  | 'ai:execute';

export const LOCAL_REQUEST_CONTEXT: RequestContext = Object.freeze({
  actor: Object.freeze({ id: 'local-user', kind: 'local' as const }),
  workspace: Object.freeze({ id: 'local-default', role: 'owner' as const }),
  authMethod: 'local' as const,
  mode: 'local-single-user' as const,
});

const POLICY_ROLES: Record<EndpointPolicy, WorkspaceRole> = {
  'health:read': 'viewer',
  'repository:read': 'viewer',
  'repository:write': 'editor',
  'repository:delete': 'owner',
  'repository:admin': 'owner',
  'ai:execute': 'editor',
};

const ROLE_RANK: Record<WorkspaceRole, number> = { viewer: 1, editor: 2, owner: 3 };

export function requiredRoleForPolicy(policy: EndpointPolicy): WorkspaceRole {
  return POLICY_ROLES[policy];
}

export function canAccessPolicy(context: RequestContext, policy: EndpointPolicy): boolean {
  return ROLE_RANK[context.workspace.role] >= ROLE_RANK[requiredRoleForPolicy(policy)];
}

declare global {
  namespace Express {
    interface Request {
      securityContext?: RequestContext;
      endpointPolicy?: EndpointPolicy;
      serviceTokenScopes?: ServiceTokenScope[];
    }
  }
}

/**
 * Injects the server-owned context used by the current local single-user mode.
 * Future authentication middleware should replace this context before routes
 * execute; clients must never be able to supply actor or workspace IDs.
 */
export function attachLocalRequestContext(req: Request, _res: Response, next: NextFunction): void {
  req.securityContext = LOCAL_REQUEST_CONTEXT;
  next();
}

/** Match Express's default routing for our ASCII route names without decoding parameters. */
export function normalizeRoutePath(pathname: string): string {
  const path = pathname.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

export function classifyEndpointPolicy(req: Request): EndpointPolicy {
  const path = normalizeRoutePath(req.path);
  if (path === '/health' || path === '/api/health') return 'health:read';
  if (path.startsWith('/api/ai/')) {
    return path.includes('/embeddings/reindex') ? 'repository:admin' : 'ai:execute';
  }
  // Before the generic rules: changing the AI provider is an owner decision.
  if (path.startsWith('/api/settings/')) {
    return req.method === 'GET' || req.method === 'HEAD' ? 'repository:read' : 'repository:admin';
  }
  if (path.startsWith('/api/auth/tokens')) return 'repository:admin';
  if (path === '/api/auth/session' || path === '/auth/session') return 'repository:read';
  if (path === '/auth/logout' || path === '/api/auth/logout') return 'repository:read';
  if (path === '/api/links/suggest-tags') return 'ai:execute';
  if (path === '/api/share/quick') return 'repository:write';
  if (path === '/api/links/check-duplicate' || path === '/api/links/preview-metadata' || path === '/api/rss/discover') {
    return 'repository:read';
  }
  if (path === '/api/import' || path.startsWith('/api/import/')) return 'repository:admin';
  if (path.includes('/batch')) return 'repository:admin';
  if (path.includes('/rss/')) {
    if (req.method === 'GET' || req.method === 'HEAD') return 'repository:read';
    if (path.includes('/sync') || path.includes('/opml/import')) return 'repository:admin';
    if (req.method === 'DELETE') return 'repository:delete';
    return 'repository:write';
  }
  if (path.includes('/merge/')) return 'repository:admin';
  if (req.method === 'GET' || req.method === 'HEAD') return 'repository:read';
  if (req.method === 'DELETE') return 'repository:delete';
  return 'repository:write';
}

/**
 * Records a policy on every API request. Authorization is intentionally not
 * enforced in local mode; the policy is the seam for future auth and quotas.
 */
export function attachEndpointPolicy(req: Request, _res: Response, next: NextFunction): void {
  req.endpointPolicy = classifyEndpointPolicy(req);
  next();
}

export function requireSecurityContext(req: Request, res: Response, next: NextFunction): void {
  if (!req.securityContext || !req.endpointPolicy) {
    res.status(500).json({ error: 'Security boundary is not initialized.' });
    return;
  }
  next();
}
