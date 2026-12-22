import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalRequestGuard } from '../server/localRequestGuard';
import { loadRuntimeConfig } from '../server/runtimeConfig';

let server: http.Server | undefined;
afterEach(() => new Promise<void>((resolve) => { server ? server.close(() => resolve()) : resolve(); }));

interface Ask { method?: string; path?: string; headers: Record<string, string>; env?: Record<string, string> }

/** Send exact headers; fetch would not let a test set Host, Origin or Sec-Fetch-Site. */
async function ask({ method = 'POST', path = '/api/links', headers, env = {} }: Ask): Promise<number> {
  const app = express();
  app.use(createLocalRequestGuard(loadRuntimeConfig(env)));
  app.use((_req, res) => { res.sendStatus(200); });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server!.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => { res.resume(); resolve(res.statusCode!); }).on('error', reject).end();
  });
}

const network = { OMNILINK_HOST: '0.0.0.0', OMNILINK_UNSAFE_ALLOW_REMOTE_NO_AUTH: 'true' };
const local = 'localhost:4000';

// The browser headers below were recorded from Chromium.
describe('local request guard', () => {
  it.each<[string, Ask]>([
    ['the app reading on localhost', { method: 'GET', headers: { host: local, 'sec-fetch-site': 'same-origin' } }],
    ['the app writing on localhost', { headers: { host: local, origin: 'http://localhost:4000', 'sec-fetch-site': 'same-origin' } }],
    ['a typed address', { method: 'GET', headers: { host: local, 'sec-fetch-site': 'none' } }],
    ['the extension reading', { method: 'GET', headers: { host: local, 'sec-fetch-site': 'none' } }],
    ['the extension writing', { headers: { host: local, origin: 'chrome-extension://abc', 'sec-fetch-site': 'none' } }],
    ['the extension writing to a network address', { env: network, headers: { host: '192.168.1.5:3000', origin: 'chrome-extension://abc' } }],
    ['curl on this computer', { headers: { host: local } }],
    ['curl over IPv6', { headers: { host: '[::1]:4000' } }],
    ['Apple Shortcuts on the network', { env: network, headers: { host: '192.168.1.5:3000' } }],
    ['the app on a plain HTTP network address', { env: network, headers: { host: '192.168.1.5:3000', origin: 'http://192.168.1.5:3000' } }],
    ['the app on a home server name', { env: network, headers: { host: 'tower.local:3000', origin: 'http://tower.local:3000' } }],
    ['the app through an HTTPS proxy that replaces Host', { headers: { host: 'omnilink:3000', origin: 'https://links.example.com', 'sec-fetch-site': 'same-origin' } }],
    ['the app through an HTTPS proxy that keeps Host', { headers: { host: 'links.example.com', origin: 'https://links.example.com', 'sec-fetch-site': 'same-origin' } }],
    ['an HTTP proxy that sends X-Forwarded-Host', { env: network, headers: { host: 'omnilink:3000', 'x-forwarded-host': 'links.example.com', origin: 'http://links.example.com' } }],
    ['an HTTP proxy with a configured address', { env: { ...network, OMNILINK_APP_ORIGIN: 'http://links.example.com' }, headers: { host: 'omnilink:3000', origin: 'http://links.example.com' } }],
    ['Shortcuts through a proxy with a configured address', { env: { OMNILINK_APP_ORIGIN: 'https://links.example.com' }, headers: { host: 'links.example.com' } }],
    ['Shortcuts through a proxy that drops the port', { env: { OMNILINK_APP_ORIGIN: 'https://links.example.com:8443' }, headers: { host: 'links.example.com' } }],
    ['a health check under any name', { method: 'GET', path: '/api/health', headers: { host: 'anything.example.com' } }],
    ['a link to the app from another site', { method: 'GET', path: '/?url=https://a.test', headers: { host: local, 'sec-fetch-site': 'cross-site' } }],
  ])('allows %s', async (_name, request) => {
    expect(await ask(request)).toBe(200);
  });

  it.each<[string, Ask]>([
    ['a form on another site', { headers: { host: local, origin: 'http://evil.test', 'sec-fetch-site': 'cross-site' } }],
    ['a hidden image on another site', { method: 'GET', path: '/api/share/quick?url=https://a.test', headers: { host: local, 'sec-fetch-site': 'cross-site' } }],
    ['another app on a different local port', { headers: { host: local, origin: 'http://localhost:5173', 'sec-fetch-site': 'same-site' } }],
    ['a path in different letter case', { path: '/API/Links/', headers: { host: local, 'sec-fetch-site': 'cross-site' } }],
    ['another site to a network address', { env: network, headers: { host: '192.168.1.5:3000', origin: 'http://evil.test' } }],
    ['a sandboxed page', { env: network, headers: { host: '192.168.1.5:3000', origin: 'null' } }],
    ['another site when an address is configured', { env: { ...network, OMNILINK_APP_ORIGIN: 'http://links.example.com' }, headers: { host: 'links.example.com', origin: 'http://evil.test' } }],
    ['DNS rebinding, reading', { method: 'GET', headers: { host: 'evil.test:4000' } }],
    ['DNS rebinding, writing', { headers: { host: 'evil.test:4000', origin: 'http://evil.test:4000' } }],
    ['DNS rebinding of a server on the network, such as Docker', { env: network, headers: { host: 'evil.test:3000', origin: 'http://evil.test:3000' } }],
    ['DNS rebinding when an address is configured', { env: { ...network, OMNILINK_APP_ORIGIN: 'https://links.example.com' }, headers: { host: 'evil.test:3000' } }],
    ['a page whose browser reports no site but an origin', { headers: { host: local, origin: 'null', 'sec-fetch-site': 'none' } }],
    ['DNS rebinding that claims to be proxied', { headers: { host: 'evil.test:4000', origin: 'http://evil.test:4000', 'x-forwarded-host': local } }],
    ['a public name that contains a private one', { headers: { host: 'localhost.evil.test:4000' } }],
    ['sign-out from another site', { path: '/auth/logout', headers: { host: local, 'sec-fetch-site': 'cross-site' } }],
  ])('refuses %s', async (_name, request) => {
    expect(await ask(request)).toBe(403);
  });

  it('ignores an unusable OMNILINK_APP_ORIGIN in local mode instead of failing to start', () => {
    for (const value of ['', 'links.example.com', 'ftp://a.test', 'chrome://x']) {
      expect(loadRuntimeConfig({ OMNILINK_APP_ORIGIN: value }).appOrigin).toBeNull();
    }
    expect(loadRuntimeConfig({ OMNILINK_APP_ORIGIN: 'http://links.example.com/' }).appOrigin).toBe('http://links.example.com');
  });
});
