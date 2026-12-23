# OmniLink AI Architecture

## System overview

The React and TypeScript web app supports grid, list and Kanban views, topic clusters, bookmark triage, and a reader for saved article snapshots. Express serves the API and runs Vite as middleware in development. The production build serves the compiled frontend and the same API. The default local URL is `http://127.0.0.1:4000`. The Docker image sets `PORT=3000` and uses `/app/data` for persistent storage.

```mermaid
flowchart TD
    Web["React web app and PWA"] --> Http["Express HTTP API"]
    Extension["Chrome extension"] --> Http
    Shortcuts["Shortcuts and quick-share clients"] --> Http
    Agents["MCP clients"] --> Mcp["Separate MCP stdio process"]

    Http --> HttpContext["Local workspace or authenticated HTTP context"]
    Mcp --> McpContext["Local workspace or scoped service token"]
    HttpContext --> Repository["Workspace-scoped repository operations"]
    McpContext --> Repository

    Repository --> SQLite["SQLite WAL · links, FTS5, embeddings, identities and AI usage"]
    Repository --> Search["Hybrid search · BM25, vector similarity and rank fusion"]
    Search --> SQLite
    Search --> Embeddings["Provider embeddings or deterministic term hashing"]
    Repository --> AI["Configured AI provider and feature-specific fallbacks"]
    Repository --> Reader["Reader extraction and saved snapshots"]
    Reader --> SQLite
    HttpContext --> Rss["RSS discovery and sync"]
    Rss --> Repository
```

## Storage and hybrid search

The database lives at `data/omnilink.db` relative to the process working directory. [server/db.ts](server/db.ts) defines the schema and runs migrations. SQLite uses WAL mode and enables foreign keys.

Accounts and AI usage are reached through async interfaces, [`AccountStore`](server/storage/accounts.ts) and [`AiUsageStore`](server/storage/aiUsage.ts), so the hosted app can keep them in Postgres. Bookmarks, search and settings still call the database directly.

| Store | Responsibility |
| --- | --- |
| `links` | Stores bookmark metadata and optional Markdown snapshots. URLs are unique within a workspace. |
| `links_fts` | Indexes title, URL, category, tags, notes, and summary. Insert, update, and delete triggers maintain the index. Search joins the index to `links` and restricts results to the active workspace. |
| `embeddings` | Stores each bookmark's vector as a Float32 BLOB with model and workspace metadata. |
| Identity and usage tables | Track users, workspaces, memberships, sessions, service tokens, and AI usage. |

[server/hybridSearch.ts](server/hybridSearch.ts) takes the top 30 FTS5 matches by BM25 rank and compares a query vector against the workspace's stored vectors using cosine similarity. The vector branch keeps up to 30 matches with similarity greater than 0.1. Reciprocal Rank Fusion adds `1 / (60 + rank)` for each list containing a bookmark. Category, platform, and reading status filters apply before the final results are returned.

The configured embedding model produces the vectors, for example Gemini's 768-dimensional `gemini-embedding-001`. Search only compares vectors from the same model, and uses deterministic term hashing when no embedding model is configured. See the [hybrid search and embeddings guide](docs/HYBRID_SEARCH_AND_EMBEDDINGS.md) for the retrieval design.

## HTTP and MCP

[server.ts](server.ts) registers the Express routes for bookmarks, bulk actions, reader snapshots, RSS, import, and AI. [server/modelOrchestrator.ts](server/modelOrchestrator.ts) routes each AI operation to a role (fast, standard or reasoning) and calls that role's configured models through [server/ai](server/ai/), which supports Google, OpenAI, Anthropic, Ollama and OpenRouter. In local mode the provider and models can be chosen in Settings; the choice is stored in the `app_settings` table, never with keys, and the web server and MCP process read it on each use, so no restart is needed. Environment variables win over saved choices. Features such as metadata extraction and repository answers can use heuristic fallbacks.

The web app loads `/api/links?isArchived=all&view=library`. SQLite projects metadata and an opaque `readerVersion` for saved articles. Opening an article reads only that bookmark from `/api/links/:id/saved-reader`. The browser keeps opened bodies alongside the workspace listing when storage permits. Local ETags distinguish the compact list from complete downloads.

For that initial request, Express negotiates gzip or plain JSON using `Accept-Encoding`. The server uses asynchronous level 1 gzip and skips compression below 1 KiB when the client allows plain JSON. Both representations share a weak local ETag. A matching validator returns 304 before the query or compression. Filtered requests, exports and article downloads keep their existing response formats.

Each new or replaced article gets a fresh version, even if a restore reuses the bookmark ID, URL and timestamps. Older rows use the `legacy` marker and the bookmark update time until their snapshot changes. Full listings, local JSON mirrors and backup downloads retain the article content and omit the cache marker.

[server/mcpServer.ts](server/mcpServer.ts) runs in a separate process over stdio with `npm run mcp`. MCP opens SQLite directly. Launch it from the same working directory as the web server to use the same database. See the [agent tool reference](AGENTS.md) and the [MCP integration guide](docs/MCP_INTEGRATION_GUIDE.md).

## Mobile and extension capture

The PWA's [manifest](public/manifest.json) registers a Web Share Target on supported platforms. [src/App.tsx](src/App.tsx) and [src/utils/url.ts](src/utils/url.ts) handle shared title, text, and URL fields. Shortcuts and other clients can send links to `POST /api/share/quick`.

The [Manifest V3 extension](extension/manifest.json) has a popup for the active tab, a side panel for browsing bookmarks, a context menu for saving, and the `ol <query>` omnibox command.

## Security boundaries

Local mode provides a single `local-default` workspace and binds to loopback by default. It has no login, so [server/localRequestGuard.ts](server/localRequestGuard.ts) refuses API requests that a browser sends for another website. It also refuses public host names other than the one in `OMNILINK_APP_ORIGIN`, which stops DNS rebinding. Some GET requests from a page cannot be told apart from a script's, so in local mode a GET must not change bookmarks, beyond saving a copy of an article. In multi-user mode, [server/auth/http.ts](server/auth/http.ts) accepts browser sessions established by password or OIDC login and scoped bearer tokens for service clients. The server derives the workspace from the credential and uses [endpoint policy](server/securityBoundary.ts) to check the session member's role or the token's scope. The HTTP auth stack also checks the origin of session-authenticated write requests.

Multi-user MCP requires a service token at startup. It checks the token's workspace, scope and validity on each invocation. [server/aiUsage.ts](server/aiUsage.ts) applies workspace AI quotas and records provider attempts for the HTTP and MCP paths that call an AI provider.

HTTP and MCP share SQLite quota reservations. [The database](server/db.ts) transfers the initial request reservation to the first provider attempt inside one immediate transaction. Each attempt renews independently every minute, including background embedding work that outlives an HTTP response. Balances ignore holds after five minutes without renewal. The next admission in that workspace marks expired rows released. Old databases use the creation timestamp until a hold is renewed. Completed usage stays charged to the month in which it was recorded.

[server/validators.ts](server/validators.ts) supplies Zod schemas for API request validation. [server/outboundUrlPolicy.ts](server/outboundUrlPolicy.ts) controls outbound URL fetches used for metadata, reader extraction, and RSS. The reader converts extracted article content to Markdown. [src/services/crypto.ts](src/services/crypto.ts) provides client-side passphrase encryption for encrypted exports using PBKDF2 and AES-GCM.
