import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { asyncRoutes } from '../server/asyncRoutes';

async function answer(register: (routes: ReturnType<typeof asyncRoutes>) => void): Promise<number> {
  const app = express();
  register(asyncRoutes(app));
  app.get('/x', (_req, res) => { res.sendStatus(418); });
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.sendStatus(500); });
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    return (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/x`, { signal: AbortSignal.timeout(2_000) })).status;
  } finally {
    server.close();
  }
}

describe('async routes', () => {
  it.each([
    ['fails after an await', async () => { await null; throw new Error('storage down'); }],
    ['throws at once', () => { throw new Error('storage down'); }],
    ['rejects without a reason', () => Promise.reject()],
  ])('answers with an error when a handler %s, and keeps running', async (_name, handler) => {
    expect(await answer((routes) => routes.get('/x', handler))).toBe(500);
  });

  it('covers every handler of a route, and still lets handlers continue', async () => {
    const fail = async () => { throw new Error('storage down'); };
    expect(await answer((routes) => routes.get('/x', fail, (_req, res) => res.sendStatus(200)))).toBe(500);
    expect(await answer((routes) => routes.get('/x', (_req, _res, next) => next(), (_req, res) => res.sendStatus(200)))).toBe(200);
  });
});
