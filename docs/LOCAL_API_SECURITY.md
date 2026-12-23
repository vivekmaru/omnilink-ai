# Why a website could reach your local OmniLink

This explains two attacks on apps that run on your own computer, how OmniLink blocks them, and what to keep in mind when changing the API. The fix is in [`server/localRequestGuard.ts`](../server/localRequestGuard.ts). It applies to local mode, which has no login. Multi-user mode has its own checks.

## The problem in short

An app at `http://localhost:4000` cannot be reached from the internet, so it feels private. But **your browser runs on the same computer**. Any page you open can ask the browser to send a request to `localhost:4000`, and the browser does.

Before the fix, OmniLink answered every request that arrived. With no login, it could not tell its own page from someone else's.

## Attack 1: a page sends a request (cross-site request forgery)

Browsers normally stop one site from *reading* another site's replies. They do not stop it from *sending* some kinds of request: a form, an image or a link needs no permission.

1. You have OmniLink running and open a hostile page in another tab.
2. The page contains a hidden form aimed at `http://localhost:4000/api/links` and submits it.
3. OmniLink accepted form data on its API, so it saved the bookmark.

The page never sees the reply, but the change is made. It could add bookmarks and start AI calls that cost you money. A hidden image was enough for `GET /api/share/quick`, because that address saved a bookmark when it was opened.

## Attack 2: a page pretends to be OmniLink (DNS rebinding)

This one can read replies too, so it is worse.

1. You open `http://evil.example:4000`. The name leads to the attacker's server, which sends you a page.
2. The attacker then changes the name to point to `127.0.0.1`, your own computer.
3. The page sends a request to `http://evil.example:4000/api/links`. For the browser this is still the same site, so it allows everything. The request now arrives at your OmniLink.

The page could read, change and delete the whole library.

## How OmniLink tells requests apart

Browsers add headers that a page cannot change. The guard checks them before the API runs:

| Header | What it says | Rule |
| --- | --- | --- |
| `Sec-Fetch-Site` | Whether the request comes from the same site, another site or you | If present, this decides: refuse other sites and other local ports, allow the rest |
| `Origin` | The address of the page that sent it | If `Sec-Fetch-Site` is missing but `Origin` is present, it must match OmniLink's address |
| `Host` | The name the browser used to reach the server | If `Sec-Fetch-Site` is missing, refuse unknown public names. Allow `localhost`, IP addresses, home network names such as `tower.local`, and `OMNILINK_APP_ORIGIN` |

The `Host` check stops DNS rebinding: the attacker can point their name at your computer, but the request still carries that name. Browsers send `Sec-Fetch-Site` only to `localhost` and HTTPS addresses, and a rebinding page can use neither, so its requests always reach this check.

Scripts and Apple Shortcuts send none of the browser headers and still work. Requests from browser extensions carry an extension address in `Origin` and are always allowed.

**Still possible:** any browser extension you install can call the API. Another site can show OmniLink inside its own page, but saving a link there still needs your click.

## How it was reproduced

The attacks ran in a real Chromium browser against a temporary library:

1. A small web server played the hostile site under the name `evil.test`.
2. Its pages tried a form, a hidden image, a link and a request from another local port. For DNS rebinding, a browser setting pointed `evil.test` at OmniLink, in place of a real DNS change.
3. After each attempt, a script counted the bookmarks in the library.

Before the fix, all seven attempts were accepted. The rebinding page read the library and added a bookmark; deleting was not tried, but nothing would have stopped it. After the fix, all seven got HTTP 403, while the app and the extension kept working.

### Try it on your own install

These commands imitate what the browser sends. Use your own port if it is not 4000.

```bash
# A form on another site. Before the fix this returned 201 and saved a bookmark.
curl -i http://localhost:4000/api/links \
  -H "Origin: http://evil.example" -H "Sec-Fetch-Site: cross-site" \
  -d "url=https://example.com/planted" -d "title=Planted"
# -> 403 Cross-site request rejected.

# DNS rebinding. Before the fix this returned your whole library.
curl -i http://localhost:4000/api/links -H "Host: evil.example:4000"
# -> 403 Unknown address.

# Your own script still works.
curl -i http://localhost:4000/api/links
# -> 200
```

## How to prevent it

**If you use OmniLink**

- Keep it up to date. Version 1.4.0 is the first with this protection.
- Keep local mode on `127.0.0.1` unless you need it on your network. Use [sign-in](PHASE_1B_AUTHENTICATION.md#built-in-password-login) for anything reachable from the internet.
- Set `OMNILINK_APP_ORIGIN` only to an address that is yours.

**If you change OmniLink**

- **Put new API routes under `/api/`.** The guard covers everything there automatically.
- **A GET must never change bookmarks.** Links and images can trigger a GET, and some look exactly like a script's request. Use `POST`, `PUT` or `DELETE`.
- **Do not add `Access-Control-Allow-Origin: *`** or echo back the caller's `Origin`. That lets other sites read replies.
- **When you change the guard,** add the case to `tests/localRequestGuard.test.ts`. It lists every client that must work and every attack that must fail. `npm run smoke:library` also checks that the guard is active in the built server.

**If you build other local tools**

The same applies to any server on your computer, including development servers. "It only listens on localhost" does not protect it from your browser. Check `Host` and `Origin` on every request, or require a secret that other pages cannot know.

## Further reading

- [Cross-site request forgery (OWASP)](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- [`Sec-Fetch-Site` (MDN)](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site)
- [DNS rebinding (Wikipedia)](https://en.wikipedia.org/wiki/DNS_rebinding)
