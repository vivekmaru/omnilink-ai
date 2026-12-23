import { isIP } from 'node:net';
import type { RequestHandler } from 'express';
import type { RuntimeConfig } from './runtimeConfig';
import { normalizeRoutePath } from './securityBoundary';

const EXTENSION_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\//;
// Names a public website cannot own, so DNS rebinding cannot use them.
const PRIVATE_NAME = /(^|\.)(localhost|local|lan|home|internal|home\.arpa)$/;

/** A Host header as a URL, so letter case and port 80 compare like those in an origin. */
function parseHost(value: string): URL | null {
  try {
    return new URL(`http://${value.trim()}`);
  } catch {
    return null;
  }
}

function isPrivateName(hostname: string): boolean {
  const name = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return isIP(name) !== 0 || !name.includes('.') || PRIVATE_NAME.test(name);
}

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host || null;
  } catch {
    return null; // "null", sent by sandboxed pages
  }
}

/**
 * Local mode has no login, so a website open in the same browser must not be
 * able to use the API. docs/LOCAL_API_SECURITY.md explains the attacks.
 * Browsers describe each request in headers that pages cannot change:
 *
 * | Client                                   | Sec-Fetch-Site    | Origin          | Result  |
 * | ---------------------------------------- | ----------------- | --------------- | ------- |
 * | The app on localhost or HTTPS            | same-origin       | its own or none | allowed |
 * | Typed address, or a link in another app  | none              | none            | allowed |
 * | Browser extension                        | none              | extension       | allowed |
 * | Another website, or another local port   | cross-, same-site | theirs or none  | refused |
 * | The app on a plain HTTP network address  | not sent          | matches Host    | allowed |
 * | Another website to such an address       | not sent          | differs         | refused |
 * | curl, Apple Shortcuts, scripts           | not sent          | none            | allowed |
 *
 * DNS rebinding points a website's own name at this server, so its requests
 * look like the app's. Public names other than OMNILINK_APP_ORIGIN are therefore
 * refused, unless the browser reports a same-origin request. It reports that
 * only for localhost and HTTPS, and rebinding can use neither.
 *
 * Not covered: some requests that a page makes by GET look like a script's or
 * like the app's own, for example an image in a saved article. In local mode a
 * GET must therefore never change bookmarks, beyond saving a copy of an article.
 */
export function createLocalRequestGuard({ appOrigin }: Pick<RuntimeConfig, 'appOrigin'>): RequestHandler {
  const app = appOrigin ? new URL(appOrigin) : null;

  return (req, res, next) => {
    const path = normalizeRoutePath(req.path);
    if (path === '/api/health' || !(path.startsWith('/api/') || path.startsWith('/auth/'))) return next();

    const origin = req.get('origin');
    if (origin && EXTENSION_ORIGIN.test(origin)) return next();

    const site = req.get('sec-fetch-site');
    if (site) {
      if (site === 'same-origin' || (site === 'none' && !origin)) return next();
      res.status(403).json({ error: 'Cross-site request rejected.' });
      return;
    }

    const hostHeader = req.get('host');
    const host = hostHeader ? parseHost(hostHeader) : null;
    // Ports are ignored here because proxies often drop them.
    if (hostHeader && !(host && (host.hostname === app?.hostname || isPrivateName(host.hostname)))) {
      res.status(403).json({ error: 'Unknown address. If you use OmniLink at this address, set OMNILINK_APP_ORIGIN to it on the server.' });
      return;
    }

    if (origin) {
      const from = originHost(origin);
      // A proxy may replace Host. Pages cannot add X-Forwarded-Host to a cross-site request.
      const forwarded = req.get('x-forwarded-host')?.split(',')[0];
      const own = [host?.host, app?.host, forwarded ? parseHost(forwarded)?.host : null];
      if (!from || !own.includes(from)) {
        res.status(403).json({ error: 'Cross-site request rejected. If you use a proxy, set OMNILINK_APP_ORIGIN to your address on the server.' });
        return;
      }
    }
    next();
  };
}
