# Phase 1B authentication deployment

OmniLink has two deliberately separate runtime modes.

- `local` is the default: loopback-only, login-free, one synthetic `local-default` workspace, and unlimited local AI usage.
- `multi-user` enables login (managed OIDC or the built-in password provider), server-side sessions, workspace-scoped service tokens, tenant-filtered persistence, and quota admission. Startup fails before binding if its release configuration or provider discovery is incomplete.

## Multi-user environment contract

Set these values in the deployment secret manager, not in source control:

```dotenv
OMNILINK_MODE=multi-user
OMNILINK_HOST=0.0.0.0
OMNILINK_APP_ORIGIN=https://links.example.com
OMNILINK_OIDC_ISSUER=https://identity.example.com
OMNILINK_OIDC_CLIENT_ID=omnilink-production
OMNILINK_OIDC_AUDIENCE=omnilink-production
OMNILINK_OIDC_REDIRECT_URI=https://links.example.com/auth/callback
OMNILINK_SESSION_SECRET=<at-least-32-random-characters>
OMNILINK_SESSION_STORE=sqlite
OMNILINK_AI_QUOTA_MONTHLY_UNITS=1000000
```

`OMNILINK_OIDC_CLIENT_SECRET` is optional for providers that register OmniLink as a confidential client. Set `OMNILINK_OIDC_TOKEN_ENDPOINT_AUTH_METHOD` to `client_secret_post` or `client_secret_basic` to match that registration; public clients use `none`. `OMNILINK_OIDC_DISCOVERY_URL` can replace `OMNILINK_OIDC_ISSUER` when a provider uses a nonstandard discovery URL; the discovered issuer is still used for exact ID-token validation.

The provider application must allow exactly the configured callback URI and use Authorization Code flow. OmniLink generates PKCE S256, state, and nonce values for every login. The application origin must be HTTPS in staging/production so the `Secure`, `HttpOnly`, `SameSite=Lax` session cookie can be stored.

## Built-in password login

Self-hosters without an identity provider can use OmniLink's own email + password login instead of OIDC. It uses the same server-side sessions, personal workspaces, service tokens, and quota admission as OIDC mode; none of the `OMNILINK_OIDC_*` values are needed.

```dotenv
OMNILINK_MODE=multi-user
OMNILINK_AUTH_PROVIDER=password
OMNILINK_HOST=0.0.0.0
OMNILINK_APP_ORIGIN=https://links.example.com
OMNILINK_SESSION_SECRET=<at-least-32-random-characters>
OMNILINK_AI_QUOTA_MONTHLY_UNITS=1000000
# first-user (default): only the first account can sign up, then sign-up closes.
# open: anyone who can reach the server can create an account.
# disabled: no new accounts.
OMNILINK_PASSWORD_SIGNUP=first-user
```

On a fresh install the sign-in page offers "Create the owner account"; after that it shows a normal sign-in form. Passwords need at least 10 characters and are stored as salted scrypt hashes in `password_credentials`. Sign-in and sign-up require a same-origin `Origin` header, return the same error for unknown emails and wrong passwords, and are rate limited per client address and per account (in memory, per process). Attempts are counted before the password hash is checked, so a burst of concurrent requests cannot exceed the limits.

Behind a reverse proxy, set `OMNILINK_TRUST_PROXY` so the client address comes from `X-Forwarded-For` instead of the proxy's own address. Without it, every visitor shares one rate-limit bucket. Use the number of proxy hops (`1` for a single Caddy or nginx in front of OmniLink) or the proxy's address or subnet (`loopback`, `10.0.0.0/8`). `true` is rejected because it would trust addresses any client can forge.

### Create the owner account before going public

With `first-user`, whoever signs up first owns the server. On a server that is already public, that could be a stranger. Create your account from the server itself, before you open the port, start the proxy or connect the tunnel.

1. Start OmniLink with the settings above.
2. On the server, open `bash`. With Docker, run `docker exec -it omnilink-ai bash`.
3. Run this with your own address after `Origin:` and your port after `localhost:`. It must match `OMNILINK_APP_ORIGIN` exactly.

   ```bash
   read -rp "Email: " email; read -rsp "Password: " password; echo
   curl http://localhost:3000/auth/password/signup \
     -H "Origin: https://links.example.com" \
     --data-urlencode "email=$email" --data-urlencode "password=$password"
   # -> {"authenticated":true}
   ```

4. Check that sign-up is now closed, then make the server public:

   ```bash
   curl http://localhost:3000/auth/providers
   # -> {"provider":"password","signupOpen":false,"needsSetup":false}
   ```

If step 3 answers `Sign-up is closed on this server.` and you have no account yet, someone else signed up first. Take the server offline and start again with an empty data folder.

## Staging release gate

Run the repository gates before building the image:

```bash
npm run lint
# -> TypeScript exits 0
npm test
# -> all Vitest files pass
npm run build
# -> Vite and the server bundle exit 0
```

Then deploy to a staging OIDC tenant and verify:

1. An anonymous API request returns `401` while `/health` remains available.
2. Login redirects to the configured provider and callback creates a personal workspace.
3. A state-changing browser request with a foreign `Origin` returns `403`.
4. Two staging identities cannot retrieve each other's links, snapshots, feeds, stats, FTS results, or embeddings.
5. An exhausted test quota returns `429` before any Gemini request.
6. A service token stops working immediately after revocation and never appears in a URL or token-list response.
7. The extension token is stored in `chrome.storage.local`; MCP receives its token through `OMNILINK_SERVICE_TOKEN`.
8. The Phase 2 outbound-network adversarial checks in `docs/PHASE_2_OUTBOUND_NETWORKING.md` pass without logging target URLs or content.

Do not change the reverse proxy or container port from loopback-only publication until this gate passes.

## Service tokens

An authenticated workspace owner creates tokens through `POST /api/auth/tokens`, lists metadata through `GET /api/auth/tokens`, and revokes one through `DELETE /api/auth/tokens/:id`. The creation response displays the raw `olst_...` value once; SQLite stores only its SHA-256 hash and short prefix.

Choose only the scopes a client needs: `repository:read`, `repository:write`, `repository:delete`, `ai:execute`, and `repository:admin`. Send the credential only as `Authorization: Bearer <token>`.

## Rollback

To remove remote access without changing tenant data:

1. Stop the public reverse proxy or tunnel.
2. Set `OMNILINK_MODE=local` and `OMNILINK_HOST=127.0.0.1`.
3. Remove `OMNILINK_UNSAFE_ALLOW_REMOTE_NO_AUTH` and restart.
4. Confirm `/health` only from the local host.

Existing tenant rows remain in SQLite. Local mode resolves only `local-default`, so it cannot expose another workspace during rollback.
