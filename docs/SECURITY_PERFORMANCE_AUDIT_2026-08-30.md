# Security and Performance Audit

**Date:** 2026-08-30  
**Scope:** Express API, SQLite and FTS access, vector search, AI orchestration, reader extraction, RSS ingestion, browser extension rendering, deployment configuration, and production dependencies.

## Engineering roadmap

Updated 13 December 2026 against `72d57fc` and the library UI changes. The August findings below describe the original system. Use [the current architecture](../ARCHITECTURE.md) for implemented behavior and the [product requirements](../PRD.md) for intended features.

OmniLink helps developers and researchers capture, read and retrieve links across the web app, extension, mobile and MCP clients. Preserving the library and isolating each workspace take priority over new retrieval features. Small work fits one component, medium work crosses components, and large work needs a migration or coordinated rollout.

### Implemented changes

| Priority and evidence | Change and impact | Acceptance evidence | Effort |
| --- | --- | --- | --- |
| P0 · `POST /api/import` committed delete before insert. A synthetic failed replacement left zero links and embeddings. | Validate before writing. One immediate SQLite transaction restores the selected workspace and its search index or rolls back. Colliding IDs get new IDs. Late snapshot and embedding writes check the original URL. | [Database tests](../tests/db.test.ts) force a mid-write failure and verify links, FTS and embeddings. [HTTP smoke test](../scripts/smoke-library.mjs) covers invalid, repeated and large restores. | M |
| P0 · HTTP route spelling affected access checks. Session responses were eligible for service worker caching. | Normalize route policy and AI admission, check expected workspace against the session before mutation and cache public assets only. Deny development access to private storage. | Policy, password, client and service worker regressions. A synthetic Vite database request returned 403. | M |
| P0 · The baseline npm audit reported 2 critical, 8 high and 8 moderate findings. No PR verification job existed. | [PR #26](https://github.com/vivekmaru/omnilink-ai/pull/26) refreshes both locks and gates container publication. | Clean npm install, tests, typecheck and build passed. Both audits reported zero findings at verification time. | S |
| P0 · Multi-user AI activity previously came from process-wide logs. Failed attempts consumed quota. | [PR #9](https://github.com/vivekmaru/omnilink-ai/pull/9) uses monthly workspace totals, reserves pending units, releases failures and returns only the newest 30 redacted entries. | SQLite tests cover two workspaces, an empty workspace, restart, retries and 40 attempts with tied timestamps. All 156 tests passed serially. | M |
| P1 · An interrupted process held eight of ten units after restart. A missing embedding also left a pending charge. | Expire holds after five minutes without renewal. Keep active calls reserved across response completion and release failed embeddings. | [Recovery tests](../tests/aiReservationRecovery.test.ts) cover SQLite restart, legacy rows, concurrent calls, HTTP background work and UTC rollover. | M |
| P1 · Rejected bookmark edits and deletes appeared successful. | [PR #29](https://github.com/vivekmaru/omnilink-ai/pull/29) preserves edits for retry, restores rejected deletes and keeps local drafts separate. | Client tests and browser checks covered rejection, retry, undo and concurrent changes. The merged tree at `a7fedab` matches the 275-test integration build. | M |
| P1 · RSS sync refreshed only feed metadata. Matching a display title mixed subscriptions. The request validator dropped subscription settings. | Refresh links on ingestion, filter by feed ID, count active unread items in SQL and respect the AI switch and polling interval. | Chromium verified two equal titles, clearing the filter and navigation from Settings with simulated sync and a real library server. HTTP smoke checks settings on restart. | M |
| P1 · Default listing hid archives from backup. The browser treated rejected imports as successful. Startup could reseed a cleared library. | Fetch all records for backup, refresh after merge, show actual counts and persist completion of local bootstrap. | Chromium verified archived reader reload, JSON and encrypted downloads, merge, duplicate retry, invalid input and re-export. Restart test preserved an empty library with a stale JSON mirror. | M |
| P2 · Revalidation and writes loaded redundant copies of the workspace. Tests could open a developer's SQLite file. | Use SQLite change counters before listing, remove unused in-memory mirror and redirect test storage to temporary directories. | Separate-connection invalidation test, distinct active and full listing validators, test sentinel unchanged. | S |

Local validation on [PR #27](https://github.com/vivekmaru/omnilink-ai/pull/27) passed 224 tests in 27 files on Node 26.5.1, typecheck, production build and the built-server smoke script. In one sequential loopback comparison, each server loaded the same 1,000 synthetic links with 4,000 characters of reader text per link. After five warm-ups, 31 unchanged conditional requests to `GET /api/links` returned 304. Median latency changed from 10.43 ms to 0.44 ms and p95 from 16.61 ms to 0.81 ms. This measures local revalidation only. The branch also includes dependency changes.

The combined #26, #27 and #9 tree passed 236 tests plus typecheck, build and the compiled smoke test. The RSS branch on #27 passed 232 tests in 29 files and the same checks. These results use isolated data and synthetic requests.

### Dashboard statistics on first load

The web app requests `GET /api/stats` alongside the bookmark list. The dashboard previously loaded every saved article a second time. It now reads the six columns needed for counts and rankings in one workspace query. The full bookmark listing still includes saved articles.

Local Node 26.5.1 comparison against `a7fedab`, using the same SQLite files with 4,000 characters of reader text per bookmark. Each case used three warm-ups followed by 21 sequential HTTP 200 requests on new loopback connections. Timings include reading and parsing the stats response. The serialized results matched byte for byte at both sizes.

| Bookmarks | Previous median | New median | Previous p95 | New p95 | Response bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 9.14 ms | 3.24 ms | 9.60 ms | 4.54 ms | 1,285 |
| 10,000 | 173.26 ms | 31.69 ms | 199.21 ms | 39.34 ms | 1,330 |

### Initial bookmark download

The web app now requests `view=library` and loads saved article bodies on demand. A local comparison with the full listing on `4c16d2f` used Node 26.5.1 and the same SQLite files upgraded in place. One quarter of bookmarks were archived. Each had 4,000 characters of saved reader text. Three warm-ups preceded 21 HTTP 200 requests per case over fresh loopback connections, measured through JSON parsing. The sizes are uncompressed JSON. Every bookmark field apart from the body and its version marker matched in the same order.

| Bookmarks | Full bytes | Compact bytes | Full median | Compact median | Full p95 | Compact p95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 4,603,690 | 477,800 | 20.06 ms | 7.20 ms | 24.64 ms | 11.23 ms |
| 10,000 | 46,096,691 | 4,827,801 | 397.54 ms | 61.05 ms | 558.38 ms | 78.10 ms |

These timings cover the listing API. Savings depend on saved article size. Chromium checks covered retry, offline reopening during a session, archived articles, edits and matching JSON and decrypted backups including unopened articles.

### Transfer size on slower connections

The direct server now offers gzip for the complete compact listing. [HTTP smoke tests](../scripts/smoke-library.mjs) compare decoded responses, encoding preferences, HEAD and conditional requests. A separate synthetic fixture used varied IDs, URLs, notes and summaries, tied timestamps, 25% archived links and no saved articles. Its byte counts are independent of the reader measurements above.

| Bookmarks | Plain bytes | Gzip bytes | Reduction | Loopback median, plain → gzip | Loopback p95, plain → gzip |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 551,876 | 133,788 | 75.8% | 6.67 → 9.71 ms | 7.23 → 15.82 ms |
| 10,000 | 5,529,135 | 1,332,700 | 75.9% | 56.74 → 112.52 ms | 78.11 → 174.67 ms |

Node 26.5.1 made three warm-ups and 21 HTTP 200 requests per encoding on fresh connections, timed through JSON parsing. The decoded bytes matched on every request. Compression adds CPU work on fast connections. On a second run the 10,000-link medians were 61.39 ms plain and 177.81 ms gzip.

In headless Chromium at a simulated 10 Mbps and 30 ms latency, the median listing request fell from 482 to 147 ms. Median time from navigation to insertion of all 750 active cards fell from 1,020 to 697 ms. Five fresh browser contexts per build alternated between `8c6a921` and gzip using the 1,000-link fixture. A reverse proxy that already compresses JSON may deliver little additional benefit.

### Rendering large bookmark grids

The grid animates the first 24 cards and uses CSS `content-visibility: auto` on later cards so the browser can defer offscreen layout. All matches remain in the DOM for browser Find and selection. An open menu disables containment on that card so it can extend past the card border. [Scroll restoration](../src/utils/libraryScroll.ts) saves the first visible row and its offset because estimated heights can change when returning from an article.

Local headless Chromium, 1440 × 900, production builds against `2c67ac6`. Each pair used fresh browser contexts and alternated build order. The synthetic bookmarks had a mix of short and wrapping titles and summaries, with one quarter archived. Times are medians in milliseconds. The grid measurement starts at the end of the listing response and ends on the second animation frame after the cards enter the DOM. Selection starts with a synthetic Shift-click and ends on the second animation frame. These timings exclude the network and do not measure physical display latency.

| Bookmarks | Active cards | Trials per build | Grid before → after | First selection before → after |
| ---: | ---: | ---: | ---: | ---: |
| 1,000 | 750 | 5 | 151 → 48 | 56 → 25 |
| 10,000 | 7,500 | 3 | 1,703 → 437 | 563 → 197 |

With 750 short cards at 390, 1024 and 1440 pixels wide, all nine returns after scrolling, jumping or opening a saved link through the add dialog landed within one pixel of the previous location. The [scroll tests](../tests/libraryScroll.test.ts) cover new input, cancellation, missing cards and changed row heights. The 7,500-card page still had 117,316 DOM elements. Reducing that count needs separate checks for search, keyboard access, scroll restoration and selection across the entire result.

### Selecting and updating cards

[LinkGrid](../src/components/LinkGrid.tsx) reuses cards when their bookmark and selection state stay the same. A grid attribute controls checkbox visibility. The current handlers run even when a card stays mounted through an edit or a menu stays open across updates. [Component tests](../tests/linkGrid.test.tsx) cover both cases.

Five paired trials compared the production build with `4d3d238` in headless Chromium at 1440 × 900. Each trial used a fresh context with 7,500 active cards from 10,000 synthetic bookmarks. The builds alternated order. Each median runs from the synthetic click to the second animation frame, measured in milliseconds.

| Interaction in order | Before | After |
| --- | ---: | ---: |
| Shift-click the first card | 241 | 43 |
| Click a second card | 191 | 46 |
| Deselect the first card | 167 | 47 |
| Clear selection with Done | 266 | 51 |
| Open Add Link | 133 | 64 |

Keeping one hidden button per card increased the initial DOM from 117,316 to 124,816 elements. Median grid time from response completion to the second animation frame was 525 ms before and 460 ms after in this run. At 390, 1024 and 1440 pixels wide, Chromium also verified pointer targets, keyboard toggling, starring, filtered selection and return to the previous row.

### Browser memory and library usability

The grid keeps every matching bookmark in the document for browser Find. It uses fewer elements per card and mounts menu controls, icons and listeners only when a menu opens. The existing offscreen layout optimization and scroll restoration still apply.

These are medians from three fresh headless Chromium contexts per production build on the same machine at 1440 × 900. The local fixture had 10,000 synthetic links, every fourth archived, every fifth starred and a mix of short and wrapping text. After the listing settled, each context ran `HeapProfiler.collectGarbage`, counted all document elements and read `Runtime.getHeapUsage`. Heap figures measure separate Chromium counters. The [Motorola comparison](LIBRARY_DEVICE_CHECK.md#motorola-comparison) records phone timings and sampled renderer memory separately.

| Measure | Before at `72d57fc` | After | Reduction |
| --- | ---: | ---: | ---: |
| Active bookmarks in the document | 7,500 | 7,500 | 0% |
| Document elements | 124,816 | 57,314 | 54.1% |
| JavaScript heap used, bytes | 45,002,280 | 22,802,092 | 49.3% |
| Chromium embedder heap used, bytes | 84,409,528 | 46,077,448 | 45.4% |

List view also keeps every bookmark mounted. A shared column layout lets Chromium skip layout of offscreen rows. The row minimum height includes its divider to prevent cumulative scroll drift. Using the same fixture, each run switched to List, waited for 7,500 rows and allowed 500 ms before garbage collection.

| List measure | Before at `72d57fc` | After | Reduction |
| --- | ---: | ---: | ---: |
| Document elements | 292,829 | 195,328 | 33.3% |
| JavaScript heap used, bytes | 92,572,180 | 72,015,584 | 22.2% |
| Chromium embedder heap used, bytes | 471,810,080 | 145,479,128 | 69.2% |

The following checks use disposable local data. For the scrolling checks, the fixture contains 1,000 links with 750 active cards.

| Scenario | Action | Expected result |
| --- | --- | --- |
| Selection across filters | Select A, search for only B, switch to List, then clear search | Both checkboxes are clear. A stays deselected and batch actions cannot affect it. |
| Narrow library | Open Topic clusters at 390 px, search for a saved title, then switch to List | Matching bookmarks appear. The layout switch remains reachable. |
| Keyboard and scrolling | Scroll or jump down the grid, open Actions, press Escape, open a title and go back | Focus returns to Actions on Escape. The previous row returns within two pixels at 390, 1024 and 1440 px with short and mixed titles. |
| List accessibility | Find the final title, select it, clear it, copy the URL, open with Enter and return | The title stays searchable. The selection header reflects the visible rows. Back restores the last row at 320, 390, 768, 1024 and 1440 px. |
| Capture | At 320 × 480, open Add link and enter a duplicate URL. In bulk mode paste one saved URL and the same new URL twice | Save and Cancel stay visible. Exact matches offer merge or replace. Only one new bookmark is submitted. |
| Recovery | Return HTTP 503 on the first listing with no cached data, restore the endpoint, then retry | A retry prompt leads to the library. An empty successful listing instead offers Add link and Restore backup. |

### Large encrypted restore

At `f9907ed`, a synthetic 54,029,196-byte import returned HTTP 413. The [staged restore](API_REFERENCE.md#staged-restore) accepted the same 54 bookmarks in Chromium after a 72,043,343-byte encrypted download. Interrupting the second batch preserved the single existing bookmark. Retrying used 14 batches and one commit. After restart, all 55 bookmarks, saved reader text and the local JSON mirror matched. The browser still needs memory to decrypt the full file.

### Open work in priority order

| Priority | Evidence and effect | Approach and dependency | Acceptance | Effort |
| --- | --- | --- | --- | --- |
| P1 · Verified on Moto G54 | With 7,500 bookmarks, clearing a List filter took 2,546 ms and returning from the reader took 2,571 ms. | Defer layout in groups of 32 rows, share icons and reuse unchanged rows. Keep every title in the document for Find and keyboard access. | [Paired phone checks](LIBRARY_DEVICE_CHECK.md#motorola-comparison) measured 804 ms to clear and 1,000 ms to return. The final title moved 0 px after Back at both library sizes. | M |
| P1 · Verified locally | Trusted local users can opt in to read cached articles after an offline restart. | The service worker keeps public assets only. The read-only view opens cached text after a connection failure. Hosted workspaces still require a live session. | Chromium verified a cold restart, article links and reconnect. Tests cover sign-out, session denial, workspace switches and draft retention. | M |
| P1 | Phase 1 and 2 still need deployed identity and outbound-network acceptance. | Use a staging identity provider and controlled networking fixtures under the [release checklist](PHASE_2_OUTBOUND_NETWORKING.md). | Verify two workspaces, revocation, denied destinations, bounded replies and redacted diagnostics. | M |
| P2 | Phase 3 admission is present. Background indexing still uses a process-wide busy flag in `server/hybridSearch.ts`. | Schedule bounded work per workspace after quota accounting is reconciled. | Simultaneous workspaces make progress with independent cancellation, retry and budget accounting. | M |
| P2 | Phase 4 remains open. The compact listing still returns every bookmark and vector search scans the workspace. | Add opt-in cursor pages with stable ordering. Preserve complete exports and full-library filtering. | Page through tied timestamps without gaps or duplicates. Record p50, p95 and transferred bytes at 1k and 10k links against the same fixture. | L |
| P2 | Phase 5 lacks hosted image and device acceptance. The baseline entry JS measured 304.73 kB raw and 89.12 kB gzip against an unspecified 150 kB target. | Verify Linux images on both target architectures and define the bundle metric with product owners. | Fresh start, persistent restart and read/write smoke pass. CI reports both raw and compressed sizes. | M |
| P3 | Web search filters substrings in `src/App.tsx`. Hybrid retrieval is available through HTTP and MCP. | Offer explicit hybrid search alongside local filtering after quota handling is stable. | A semantic match appears, filters still work, offline fallback and quota errors are visible. | M |
| P3 | Extension and mobile clients use separate ingress paths and setup instructions. | Exercise current extension, installed PWA and Shortcut with scoped credentials on target devices. | Each surface saves once, reports duplicates and handles revocation without exposing a credential. | M |
| P4 | The PRD describes automatic embedding-based clustering. Current groups are requested manually and use model output or heuristics. | Compare opt-in persisted grouping against current results on a consented sample after retrieval benchmarks. | Record grouping quality, rebuild time and cost before choosing a default. | L |

### Reproduce verification

Use a clean checkout and the Node version in the [README](../README.md). Run `npm ci`, `npm run lint`, `npm test`, `npm run build`, `npm run smoke:library` and `npm audit`. The smoke script starts disposable loopback servers, uses synthetic libraries without provider keys and removes its temporary storage. Run `bun audit` for the Bun lock. Local checks do not cover live provider behavior or production deployment. The release proposal [#8](https://github.com/vivekmaru/omnilink-ai/pull/8) is managed by Release Please.

## August 2026 audit summary

OmniLink is currently safe only when it is treated as a trusted, single-user local application. Its HTTP server binds to all interfaces and the deployment documentation supports public hosting and tunnels, but the API has no application authentication or authorization. In that deployment model, anyone who can reach the service can read or mutate the repository, trigger externally billable AI operations, and initiate outbound requests.

The two release-blocking risks for any remote deployment are:

1. No authentication or authorization on repository, administrative, or AI endpoints.
2. Server-side request forgery exposure in reader and RSS fetch paths.

The main performance risks are unbounded expensive operations, full-repository in-memory filtering and serialization, linear vector scans, and unbounded external response parsing. These are static risks; production impact has not been measured because representative data volume, concurrency, and latency objectives have not yet been defined.

## Current product decision

The current testing phase has one trusted user and does not require authentication. The near-term supported posture is therefore **local single-user mode**. The eventual target is a multi-user service with:

- an authenticated identity for every request;
- isolated storage for each user's repository;
- per-user AI usage metering and quotas;
- explicit authorization for administrative and destructive operations.

Until authentication is implemented, remote unauthenticated exposure through a public reverse proxy, tunnel, or public container host is unsupported.

## Findings

### High: no application authentication or authorization

All API routes are registered without authentication middleware. This includes repository reads and writes, delete and batch operations, import/replace, RSS management, reader extraction, AI generation, and embedding reindexing.

**Evidence**

- `server.ts:357-448` exposes complete repository listing and search.
- `server.ts:719-835` exposes update, delete, reader extraction, and batch mutation.
- `server.ts:1302-1567` exposes AI extraction, clustering, Q&A, search, and reindexing.
- `server.ts:1633-1656` exposes import and replacement.
- Production deployment documentation describes reverse proxies, public hosting, and Cloudflare Tunnel access.

**Impact**

Any network client that can reach the service can obtain personal repository data, alter or delete it, trigger AI spending, or initiate expensive work.

**Smallest remediation**

Keep the current build local-only, then add a request identity and workspace boundary before enabling public access. Protect every non-health API route once authentication is introduced, with stronger policy checks for destructive, administrative, and billable operations.

### High: server-side request forgery in reader and RSS fetching

User-controlled HTTP(S) URLs are fetched by the server without rejecting private or special-purpose IP ranges. Redirect destinations are not revalidated.

**Evidence**

- `server/readabilityService.ts:420-438` fetches a stored URL and consumes the response.
- `server/rssService.ts:517-628` fetches a discovery URL, discovered URLs, and common-path candidates.
- `server/rssService.ts:644-680` fetches a stored feed URL during synchronization.
- Bookmark, quick-share, AI extraction, and MCP flows can persist or fetch attacker-selected URLs.

**Impact**

A reachable attacker could use the service to probe loopback, private-network, link-local, or cloud metadata services, including through redirects or DNS changes.

**Smallest remediation**

Centralize outbound HTTP in a guarded fetch utility that validates schemes and resolved addresses, revalidates redirects, and enforces timeout, redirect, response-size, and content-type limits.

### Medium: unbounded expensive and externally billable operations

AI extraction, clustering, repository Q&A, semantic search, embedding reindexing, and RSS synchronization have no request rate limit, per-user budget, concurrency admission, or job deduplication.

**Evidence**

- `server.ts:1302-1567` contains synchronous AI and reindex endpoints.
- `server.ts:1345-1407` serializes the entire repository into a clustering prompt.
- `server/hybridSearch.ts:190-230` creates a query embedding and scans all stored embeddings for each non-empty search.
- RSS sync endpoints can perform multiple external fetches and AI operations per request.

**Impact**

Repeated or concurrent requests can exhaust Gemini quota, saturate CPU, increase memory pressure, and duplicate background work.

**Smallest remediation**

Add authenticated per-user rate and usage policy, concurrency guards, and asynchronous job admission for long-running operations. In local mode, use the same interfaces with an unlimited local policy.

### Medium: repository list paths do not scale with repository size

`GET /api/links` clones, filters, and sorts the complete in-memory repository and returns all matching objects. Reader snapshots may be included in list responses.

**Evidence**

- `server.ts:357-447` performs full-array filtering and sorting without pagination.
- `server.ts:298-318` refreshes the entire SQLite repository into memory after mutations.

**Impact**

CPU, allocation, serialization, response size, and browser memory grow with total repository size. Actual severity needs measurement against expected repository sizes.

**Smallest remediation**

Move filtering and sorting into SQLite, add cursor pagination and strict result limits, and separate lightweight list projections from reader-snapshot detail responses.

### Medium: external response bodies and parsers are not size-bounded

Reader and RSS paths call `response.text()` without limiting bytes before passing content to JSDOM, Readability, or feed regex parsers.

**Evidence**

- `server/readabilityService.ts:420-448`
- `server/rssService.ts:528-580`
- `server/rssService.ts:666-680`

**Impact**

A large, compressed, chunked, or slow response can cause excessive memory consumption and parser/garbage-collection pressure.

**Smallest remediation**

Apply byte-limited streaming, reject oversized `Content-Length`, and cap decompressed and parsed content before DOM or XML processing.

### Medium: import accepts arbitrary, unbounded repository records

The import route validates only that `links` is an array. Individual records and array length are not validated, and replace mode assigns directly to the in-memory repository rather than transactionally rebuilding SQLite state.

**Evidence**

- `server.ts:1633-1656`
- Global JSON and form payload limits are 10 MB at `server.ts:34-35`.

**Impact**

Malformed imports can create invalid in-memory state, cause memory and serialization pressure, and diverge from SQLite persistence.

**Smallest remediation**

Validate bounded import records, normalize them, import through a SQLite transaction, and rebuild caches and embeddings consistently.

### Low: operational information leakage

Health responses expose repository and Gemini configuration state, while the global error handler returns raw error messages and request paths.

**Evidence**

- `server.ts:38-53`
- `server.ts:2269-2280`

**Smallest remediation**

Return minimal liveness data and generic production errors. Keep detailed diagnostics in structured server logs correlated by request ID.

## Dependency and build evidence

The audit baseline on 2026-08-30 was:

- `npm run lint`: passed.
- `npm test`: 11 test files and 38 tests passed.
- `npm run build`: passed.
- `npm audit --omit=dev`: no reported production dependency vulnerabilities across 317 production dependencies.

This dependency result is a point-in-time registry check, not a guarantee that every dependency or runtime configuration is secure.

## Material unknowns

- Expected bookmark counts and reader-snapshot sizes.
- Expected concurrent users and requests per user.
- Target AI budget and quota reset period.
- Whether multi-user storage means one physical database per user or logical tenant isolation in a shared database.
- Future hosting topology and whether multiple application instances must write concurrently.
- External reverse-proxy protections that may exist outside this repository.

## Remediation sequence

1. Phase 1: define and enforce the application security boundary while preserving local single-user mode. **Implemented; staging OIDC verification remains.**
2. Phase 2: centralize and secure outbound networking. **Implemented; adversarial staging verification remains.**
3. Phase 3: meter, limit, and queue expensive work.
4. Phase 4: paginate data access and improve storage/search scalability.
5. Phase 5: add adversarial regression tests and production release gates.

Phase 1 details are in `docs/PHASE_1_SECURITY_BOUNDARY_PLAN.md` and `docs/PHASE_1B_AUTHENTICATION.md`. The implemented Phase 2 controls, complete outbound inventory, and remaining release gate are in `docs/PHASE_2_OUTBOUND_NETWORKING.md`.
