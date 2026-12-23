# AGENTS.md - Agent Integration & Architecture Guide

This document defines the agent architecture, tool matrix, and development rules for AI agents (Claude, Cursor, Antigravity, Zed, Copilot) interacting with or developing **OmniLink AI**.

---

## 🎯 When to Use What: Surface Decision Matrix

| Use Case / Scenario | Recommended Interface | Why |
| :--- | :--- | :--- |
| **Agent needs to retrieve user knowledge / bookmarks** | **MCP Server (`search_repository`)** | Fast hybrid BM25 + dense vector semantic search with RRF ranking. |
| **Agent needs to synthesize answer from user's library** | **MCP Server (`ask_repository`)** | Synthesizes an answer from matching bookmarks and returns Markdown source links. |
| **Agent needs full clean article text** | **MCP Server (`get_article_snapshot`)** | Reads a saved Markdown snapshot or attempts live extraction. |
| **Agent saves reference link during research** | **MCP Server (`save_bookmark`)** | Saves bookmark metadata, indexes it, and attempts a reader snapshot. |
| **User browsing the web in Chrome** | **Chrome Extension (`extension/`)** | 1-click save, active tab reader, address bar omnibox (`ol <query>`). |
| **User on mobile (iOS / Android / Mac Shortcuts)** | **Mobile Quick Share API (`POST /api/share/quick`)** | Accepts shared links from Shortcuts and other API clients. Supported PWAs can also use the native share sheet. |
| **Visual link curation, batch triage, Reader Mode** | **Web Application UI (`http://127.0.0.1:4000`)** | Grid, list, and Kanban views with a dark theme and topic clusters. |
| **Self-hosted server / NAS deployment** | **Multi-arch Docker Image (`ghcr.io/vivekmaru/omnilink-ai`)** | Container with embedded SQLite, a persistent data volume, and an Unraid template. |

---

## 🤖 MCP (Model Context Protocol) Agent Tools Reference

Run `npm run mcp` from the repository directory to start the separate stdio process. It opens the SQLite database relative to its working directory. Local mode uses the local workspace. Multi-user mode requires a service token with the appropriate tool scopes and uses the workspace assigned to that token. See the [MCP integration guide](docs/MCP_INTEGRATION_GUIDE.md).

| Tool | Inputs | Behavior |
| --- | --- | --- |
| `search_repository` | Required `query`. Optional `category`, `platform`, `readStatus`, `limit` (default 10). | Combines BM25 and vector similarity through Reciprocal Rank Fusion. |
| `ask_repository` | Required `question`. Optional `category`. | Uses up to six matches for synthesis and returns source links. Falls back to a bookmark list when generation is unavailable. |
| `get_article_snapshot` | Required `id_or_url` string. | Returns Markdown and reading metadata from a saved snapshot or live extraction. |
| `save_bookmark` | Required `url`. Optional `title`, `notes`, `tags`, `category`. | Saves and indexes the link, then starts reader extraction in the background. |
| `list_recent_bookmarks` | Optional `category`, `readStatus` (default `all`), `limit` (default 15). | Lists recent bookmarks using the supplied filters. |
| `get_repository_stats` | No inputs. | Reports bookmark totals, reading status, and embedding coverage. |

The `readStatus` filter accepts `all`, `unread`, `reading`, and `read`. Search and listing accept a `limit` from 1 to 50.

---

## 🏗️ Codebase Directory Structure & Responsibilities

For AI coding agents modifying this repository:

```
omnilink-ai/
├── server.ts                   # Express API and web app entry point
├── server/
│   ├── auth/                   # Password and OIDC login, sessions, service tokens
│   ├── runtimeConfig.ts        # Runtime mode and listener settings
│   ├── securityBoundary.ts     # Endpoint policies and workspace context
│   ├── db.ts                   # SQLite schema, migrations, and workspace queries
│   ├── storage/                # Async storage interfaces used by the server
│   ├── asyncRoutes.ts          # Route registration that catches async errors
│   ├── hybridSearch.ts         # Embeddings, cosine similarity, and rank fusion
│   ├── ai/                     # Provider config, saved settings, AI SDK clients and response schemas
│   ├── aiSettingsRoutes.ts     # Settings screen API (local mode only)
│   ├── modelOrchestrator.ts    # Role routing, retries and fallbacks across providers
│   ├── aiUsage.ts              # Workspace AI admission and usage tracking
│   ├── readabilityService.ts   # Article extraction and Markdown snapshots
│   ├── outboundUrlPolicy.ts    # Shared controls for outbound fetches
│   ├── rssService.ts           # RSS discovery, feeds, and sync
│   └── mcpServer.ts            # Separate MCP stdio process
├── src/                        # Vite, React 19, and Tailwind CSS v4
│   ├── components/             # Web UI, reader, AI, and settings views
│   ├── services/               # API client, export, and client-side encryption
│   └── types.ts                # Shared TypeScript interfaces
├── extension/                  # Chrome extension with popup, side panel, and omnibox
├── unraid/                     # Unraid deployment template and Compose example
├── docs/                       # Integration and deployment guides
└── .github/workflows/          # GitHub Actions workflows
```

---

## 🔒 Rules for API Routes

Local mode has no login, and any website can make the browser send requests to it. See [why and how](docs/LOCAL_API_SECURITY.md).

- Put API routes under `/api/`, where `server/localRequestGuard.ts` covers them.
- Never change bookmarks in a GET route.
- Register routes with `routes.get(...)` and the other `asyncRoutes` methods, never `app.get(...)`. Express 4 lets an error in an async handler stop the server.
- Always `await` storage calls. In `if (!token)`, a forgotten `await` lets everyone in, and TypeScript does not report it. `npm run lint` catches most cases, but not `promise === null` or a promise passed as a value.
- Never send `Access-Control-Allow-Origin: *` or echo the caller's `Origin`.

---

## 🛠️ Developer Agent Commands

Always run these standard commands when modifying code:

| Action | Command |
| :--- | :--- |
| **Run Development Server** | `npm run dev` |
| **Run Test Suite** | `npm test` |
| **Typecheck & Lint** | `npm run lint` |
| **Production Build** | `npm run build` |
| **Start MCP Server Standalone** | `npm run mcp` |

---

## 📦 Commit & Release Guidelines

This repository uses **Conventional Commits** automated by **Google Release Please**:

* `feat: ...` ➔ Minor version release (`1.1.0`)
* `fix: ...` ➔ Patch version release (`1.0.1`)
* `feat!: ...` or `BREAKING CHANGE:` ➔ Major version release (`2.0.0`)
* `docs:`, `chore:`, `refactor:`, `test:` ➔ Updated in changelog without unnecessary version bumps
