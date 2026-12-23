import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OmniLinkDB } from '../server/db';
import { createContextResolver, createCsrfMiddleware } from '../server/auth/http';
import { SqliteAccountStore, type AccountStore } from '../server/storage/accounts';

const cleanups: Array<() => void> = [];

function database(): OmniLinkDB {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnilink-auth-middleware-'));
  const db = new OmniLinkDB(path.join(dir, 'auth.db'));
  cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return db;
}

function responseStub() {
  const response: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  return response;
}

/** Run the resolver until it answers or continues, and say which. */
function resolveContext(accounts: AccountStore, req: unknown): Promise<{ continued: boolean; error?: unknown; status?: number }> {
  return new Promise((resolve) => {
    const res = responseStub();
    const json = res.json;
    res.json = function (body: unknown) { json.call(this, body); resolve({ continued: false, status: this.statusCode }); return this; };
    createContextResolver(accounts)(req as any, res, (error?: unknown) => resolve({ continued: !error, error }));
  });
}

afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

describe('mode-aware request context resolution', () => {
  it.each(['/', '/AUTH/PROVIDERS/', '/AUTH/PASSWORD/LOGIN/', '/API/HEALTH/'])('allows public path %s without a session', async (path) => {
    expect(await resolveContext(new SqliteAccountStore(database()), { path, get: () => undefined })).toEqual({ continued: true });
  });

  it.each(['/api/links', '/API/LINKS/', '/AUTH/SESSION/', '/AUTH/LOGOUT/', '/API/AUTH/SESSION/'])('requires authentication for %s', async (path) => {
    expect(await resolveContext(new SqliteAccountStore(database()), { path, get: () => undefined })).toEqual({ continued: false, status: 401 });
  });

  it('resolves sessions and bearer tokens to their persisted workspace', async () => {
    const db = database();
    const identity = db.upsertOidcUser({ issuer: 'https://id.example.test', subject: 'one' });
    const session = db.createSession({
      userId: identity.user.id,
      workspaceId: identity.membership.workspaceId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const sessionReq: any = {
      path: '/api/links', method: 'GET', endpointPolicy: 'repository:read',
      get: (name: string) => name.toLowerCase() === 'cookie' ? `__Host-omnilink_session=${session.sessionId}` : undefined,
    };
    const accounts = new SqliteAccountStore(db);
    expect(await resolveContext(accounts, sessionReq)).toEqual({ continued: true });
    expect(sessionReq.securityContext).toMatchObject({
      actor: { id: identity.user.id, kind: 'user' },
      workspace: { id: identity.membership.workspaceId, role: 'owner' },
      authMethod: 'session',
    });

    const token = db.createServiceToken({
      userId: identity.user.id,
      workspaceId: identity.membership.workspaceId,
      name: 'Reader',
      scopes: ['repository:read'],
    });
    const tokenReq: any = {
      path: '/api/links', method: 'GET', endpointPolicy: 'repository:read',
      get: (name: string) => name.toLowerCase() === 'authorization' ? `Bearer ${token.token}` : undefined,
    };
    expect(await resolveContext(accounts, tokenReq)).toEqual({ continued: true });
    expect(tokenReq.securityContext).toMatchObject({
      actor: { id: token.id, kind: 'service' },
      workspace: { id: identity.membership.workspaceId },
      authMethod: 'service-token',
    });
  });

  it('rejects missing scopes, expired/revoked credentials, and non-bearer syntax', async () => {
    const db = database();
    const identity = db.upsertOidcUser({ issuer: 'https://id.example.test', subject: 'two' });
    const token = db.createServiceToken({
      userId: identity.user.id,
      workspaceId: identity.membership.workspaceId,
      name: 'Reader',
      scopes: ['repository:read'],
    });
    const req: any = {
      path: '/api/links', method: 'POST', endpointPolicy: 'repository:write',
      get: (name: string) => name.toLowerCase() === 'authorization' ? `Bearer ${token.token}` : undefined,
    };
    const accounts = new SqliteAccountStore(db);
    const refused = { continued: false, status: 401 };
    expect(await resolveContext(accounts, req)).toEqual(refused);
    req.endpointPolicy = 'repository:read';
    expect(await resolveContext(accounts, req)).toEqual({ continued: true });
    expect(db.revokeServiceToken(token.id, identity.user.id, identity.membership.workspaceId)).toBe(true);
    delete req.securityContext;
    expect(await resolveContext(accounts, req)).toEqual(refused);
    expect(req.securityContext).toBeUndefined();
  });

  it('refuses a session that is revoked while it is being looked up', async () => {
    const db = database();
    const { user, membership } = db.upsertOidcUser({ issuer: 'https://id.example.test', subject: 'three' });
    const { sessionId } = db.createSession({ userId: user.id, workspaceId: membership.workspaceId, expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const accounts = new SqliteAccountStore(db);
    accounts.getMembership = async (userId, workspaceId) => { db.revokeSession(sessionId); return db.getMembership(userId, workspaceId); };
    const req: any = { path: '/api/links', get: (name: string) => (name.toLowerCase() === 'cookie' ? `__Host-omnilink_session=${sessionId}` : undefined) };
    expect(await resolveContext(accounts, req)).toEqual({ continued: false, status: 401 });
    expect(req.securityContext).toBeUndefined();
  });

  it('lets nobody in while account storage is failing', async () => {
    const failure = new Error('connection lost');
    const accounts = { getServiceToken: () => Promise.reject(failure), getSession: () => Promise.reject(failure) } as unknown as AccountStore;
    for (const [header, value] of [['authorization', 'Bearer token'], ['cookie', '__Host-omnilink_session=session']]) {
      const req: any = { path: '/api/links', endpointPolicy: 'repository:read', get: (name: string) => (name.toLowerCase() === header ? value : undefined) };
      expect(await resolveContext(accounts, req)).toEqual({ continued: false, error: failure });
      expect(req.securityContext).toBeUndefined();
    }
  });

  it.each(['/api/links', '/API/LINKS/', '/AUTH/LOGOUT/'])('requires same-origin session mutations on %s', (path) => {
    const middleware = createCsrfMiddleware('https://app.example.test');
    const sessionReq: any = {
      method: 'POST', path, securityContext: { authMethod: 'session' },
      get: (name: string) => name.toLowerCase() === 'origin' ? 'https://evil.example.test' : undefined,
    };
    const res = responseStub();
    middleware(sessionReq, res, vi.fn());
    expect(res.statusCode).toBe(403);

    const serviceReq: any = { ...sessionReq, securityContext: { authMethod: 'service-token' } };
    const next = vi.fn();
    middleware(serviceReq, responseStub(), next);
    expect(next).toHaveBeenCalledOnce();
  });
});
