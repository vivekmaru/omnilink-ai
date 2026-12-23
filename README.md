# OmniLink AI - Personal Knowledge Repository & Intelligent Link Hub

OmniLink AI is an intelligent, searchable personal link repository, knowledge base, and AI context engine designed for collecting, indexing, and querying links from **GitHub repositories**, **ArXiv & academic papers**, **Reddit discussions & comments**, **Instagram Reels**, **YouTube videos**, **Twitter/X**, and technical articles.

Engineered with a refined **Linear × Raycast × Arc** dark developer aesthetic, OmniLink AI pairs high information density and keyboard-driven navigation with a native **SQLite WAL + FTS5 BM25 + Dense Vector Embeddings + Reciprocal Rank Fusion (RRF) Hybrid Search Engine** and a **Model Context Protocol (MCP)** server for Claude Desktop, Cursor, and AI agents.

---

## ⚡ Core Highlights & Capabilities

### 🔍 1. Native SQLite + Hybrid Search Engine (BM25 + Dense Vectors + RRF)
- **High-Performance SQLite Backend**: Backed by `better-sqlite3` with `PRAGMA journal_mode = WAL`, synchronous writes, foreign key cascading, and ACID durability.
- **FTS5 Lexical Search**: Full-text BM25 index across `title`, `url`, `category`, `tags`, `notes`, and `summary` with automated SQLite synchronization triggers.
- **Dense Vector Semantic Embeddings**: Search by meaning with embeddings from Gemini, OpenAI, OpenRouter or your own Ollama server (and offline `term-hash-v1` fallback). *(See [docs/HYBRID_SEARCH_AND_EMBEDDINGS.md](docs/HYBRID_SEARCH_AND_EMBEDDINGS.md) for architectural details).*
- **Reciprocal Rank Fusion (RRF)**: Merges lexical full-text rankings and dense vector semantic similarities using the formula:
  $$\text{RRF}(d) = \frac{1}{60 + \text{rank}_{\text{FTS}}(d)} + \frac{1}{60 + \text{rank}_{\text{Vector}}(d)}$$
- **Background Indexing Worker**: Automatically calculates and persists vector embeddings for newly ingested links without blocking UI threads.

### 📖 2. Full-Page Readability & Offline Reader Mode
- **DOM Sanitization & Main Body Extraction**: Powered by Mozilla `@mozilla/readability` and `JSDOM` to strip ads, paywalls, analytics trackers, and scripts.
- **Markdown Archiving**: Automatically transforms articles into clean GitHub Flavored Markdown using `turndown` and stores snapshots directly in SQLite (`reader_snapshot`).
- **Distraction-Free Reader View**: In-app reading interface with editorial serif typography, word count, estimated reading time, and 1-click Markdown copy for Obsidian/Notion.

### 🤖 3. Model Context Protocol (MCP) Server for AI Agents
- **Native STDIO Transport**: Runs via `@modelcontextprotocol/sdk` (`npm run mcp`), allowing **Claude Desktop**, **Cursor**, **Antigravity**, **Zed**, and autonomous AI agents to query and save knowledge directly to OmniLink.
- **Exposed Agent Tools**:
  - `search_repository`: Hybrid search across personal bookmarks with RRF ranking.
  - `save_bookmark`: Save URLs, auto-extract metadata, and index embeddings in real-time.
  - `get_article_snapshot`: Retrieve clean, distraction-free Markdown article snapshots.
  - `ask_repository`: Grounded RAG synthesis with source citations over your library.
  - `list_recent_bookmarks`: Browse bookmarks by reading status and category.
  - `get_repository_stats`: Inspect repository health, unread inbox, and vector index status.
- **Exposed MCP Resources**: `omnilink://library/stats`, `omnilink://library/unread`.

### 📱 4. Mobile Quick Share & Apple Shortcuts Ingress Hub
- **W3C Web Share Target API**: PWA manifest (`manifest.json`) and Service Worker (`sw.js`) add OmniLink to the Android share sheet once installed. iPhone and iPad use Apple Shortcuts instead.
- **Apple Shortcuts Endpoint (`POST /api/share/quick`)**: 1-tap capture from iPhone, iPad, Apple Watch, or Mac with automatic AI analysis and OS notifications.
- **Multi-Surface Setup Hub**: Interactive in-app guide with live camera QR code scanner, cURL automation snippets, and webhook integrations.

### 🌐 5. Production Chrome Extension (Manifest V3)
- **Load Unpacked (`extension/`)**: Ready-to-use Manifest V3 extension with active tab reader, auto-tagging suggestions, and right-click context menus.
- **Omnibox Address Bar Search (`ol <keyword>`)**: Type `ol <query>` in Chrome's URL bar (e.g. `ol sqlite` or `ol rag`) to perform live hybrid search and navigate directly from browser suggestions.
- **Chrome Native Side Panel**: Embedded companion panel (`sidepanel.html`) with instant search, recent feed, and 1-click **"+ Save Current Tab"** action.

### 🗂️ 6. Multi-View Knowledge Engine & Developer Workflows
- **Card Grid View**: Refined 3-column cards with source badges, insight chips, quiet tags, and hover actions.
- **Compact List View**: High-density engineering table for rapid batch triage.
- **Kanban Board**: Drag-and-drop workflow across Unread, Reading, and Reviewed lanes.
- **Semantic Topic Clusters**: Run a clustering request on demand. The server uses your AI provider or a heuristic fallback.
- **Conversational Ask Repo AI**: Natural language RAG synthesis grounded over your library with similarity badges.
- **RSS & Atom Feed Ingestion**: Subscribe to developer blogs, import or export OPML, and select a feed’s unread count to see its active unread articles. Clear the feed filter to return to the library. Local mode checks each minute for subscriptions due to sync. Manual sync runs immediately. Multi-user mode requires manual sync.
- **Zero-Knowledge Encrypted Backups**: Client-side AES-GCM 256-bit passphrase vault encryption.

---

## 🛠️ Quick Start & Installation

### 1. Prerequisites
- **Node.js**: 22.22.2+ on the 22.x line, 24.15+ on 24.x, or 26.x. CI uses Node 22
- **npm** for the same install as CI and Docker. Bun can also run the package scripts.
- *(Optional)* **An AI provider**: Google Gemini, Anthropic Claude, OpenAI, OpenRouter or Ollama. See [Choosing an AI provider](docs/AI_PROVIDERS.md).

### 2. Setup & Run Locally

```bash
# Clone the repository
git clone https://github.com/vivekmaru/omnilink-ai.git
cd omnilink-ai

# Install dependencies
npm ci

# Create your settings file. To use AI, add a provider's key to it.
cp .env.example .env

# Start the full-stack dev server (Vite + Express + SQLite WAL)
npm run dev
```

Open [http://127.0.0.1:4000](http://127.0.0.1:4000) in your browser. If you added a key, choose the provider in **Settings > AI models**.

---

## Editing and deleting bookmarks

If a save fails, the article editor keeps your edits for retry. If the connection drops during a save, choose **Reload library** to check the server copy. The editor retains unsaved fields. You have six seconds to undo a deletion before the browser sends it to the server. A rejected deletion puts the bookmark back in the list.

Device-only drafts stay in this browser and do not sync automatically. Save them to the server before clearing browser storage or switching accounts. Server backups exclude these drafts.

## Read saved articles

The web app downloads the bookmark list first. Opening a bookmark with a saved article loads its text from OmniLink. The browser keeps opened copies in the workspace cache when space allows.

In **local single-user mode** on a trusted device, open a saved article while connected and select **Read cached articles offline on this device**. This requires a production build on HTTPS or loopback with service workers enabled. Confirm the article says it is available offline. The setting applies to all cached articles. Anyone using this browser profile can read them.

Reopen OmniLink or a saved article URL without a connection to read cached text. Reconnect to see current versions, edit bookmarks or load external media. Browser storage limits or clearing site data can remove copies. Turning the setting off disables offline launch. Sign-out and workspace changes clear access. Multi-user deployments always require a live session at startup.

## Back up and restore bookmarks

Open **Settings → Backup** while connected to your server. Both the JSON and encrypted downloads include active and archived bookmarks, notes and saved reader snapshots. You need the passphrase to decrypt an encrypted file. Restore merges by exact URL and leaves existing entries intact. A status message shows additions, skips and the new total. Choose a file and confirm the bookmark count before restoring.

For backups over 50 MiB, OmniLink uploads bookmarks in batches. You can cancel during upload. A single transaction saves all batches after upload finishes. If you lose the connection during the final save, reload the library to check the result before retrying.

On a shared server, a staged import that exceeds the two-second processing budget rolls back. Use a smaller backup if you see this warning.

The browser reads and decrypts the whole file in memory. Use a device with enough free memory. The file limit is 384 MiB including formatting or encryption, with up to 256 MiB of decoded bookmark records. Each bookmark and its saved article must fit in one 50 MiB request. See the [restore API](docs/API_REFERENCE.md#staged-restore).

For full disaster recovery, stop all writers including MCP and copy the whole `data/` directory. The browser export covers bookmarks only. Accounts, service tokens, RSS subscriptions and vector indexes live separately.

## 🧪 Testing & Verification

OmniLink AI features a comprehensive **Vitest** automated testing suite covering all architectural layers:

```bash
# Run unit & integration test suites
npm test

# Run tests in watch mode
npm run test:watch

# Run TypeScript typecheck & production build
npm run lint && npm run build

# Test the built HTTP server with disposable SQLite libraries
npm run smoke:library
```

---

## 🔌 Connecting to Claude Desktop / Cursor (MCP)

Add OmniLink to your `claude_desktop_config.json` (on macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "omnilink": {
      "command": "npm",
      "args": ["--prefix", "/absolute/path/to/omnilink-ai", "run", "--silent", "mcp"]
    }
  }
}
```

Restart Claude Desktop, and Claude will now have direct access to `search_repository`, `save_bookmark`, `get_article_snapshot`, and `ask_repository`!

---

## 📚 Documentation & Integration Guides

- 🤖 [**Choosing an AI provider**](docs/AI_PROVIDERS.md)
- 🔒 [**Why a website could reach your local OmniLink**](docs/LOCAL_API_SECURITY.md)
- [**Engineering roadmap and current validation**](docs/SECURITY_PERFORMANCE_AUDIT_2026-08-30.md#engineering-roadmap)
- 🛡️ [**Security & Performance Audit (2026-08-30)**](docs/SECURITY_PERFORMANCE_AUDIT_2026-08-30.md)
- 🧭 [**Phase 1 Security Boundary Plan**](docs/PHASE_1_SECURITY_BOUNDARY_PLAN.md)
- 📖 [**Architecture & Technical Specification**](ARCHITECTURE.md)
- 🤖 [**AI Agent Integration & Surface Guide**](AGENTS.md)
- 🖥️ [**Unraid Server Deployment & 1-Click Update Guide**](docs/UNRAID_DEPLOYMENT_GUIDE.md)
- 🚀 [**Production Deployment Guide (Docker / Compose / Fly.io)**](docs/DEPLOYMENT_GUIDE.md)
- 🔌 [**Model Context Protocol (MCP) Integration Guide**](docs/MCP_INTEGRATION_GUIDE.md)
- 📱 [**Mobile Quick Share & Apple Shortcuts Guide**](docs/MOBILE_QUICK_SHARE_GUIDE.md)
- 🌐 [**Chrome Extension Setup & Omnibox Guide**](docs/CHROME_EXTENSION_GUIDE.md)
- 📡 [**REST API Reference & Zod Schemas**](docs/API_REFERENCE.md)

---

## 🏗️ Project Structure

```
OmniLink-AI/
├── data/                      # SQLite database storage (omnilink.db, WAL, backups)
├── docs/                      # Comprehensive integration & usage guides
│   ├── API_REFERENCE.md
│   ├── CHROME_EXTENSION_GUIDE.md
│   ├── MCP_INTEGRATION_GUIDE.md
│   └── MOBILE_QUICK_SHARE_GUIDE.md
├── extension/                 # Manifest V3 Chrome Extension package
│   ├── icons/                 # Distinct PNG & SVG extension icons
│   ├── background.js          # Service worker (Context menus & Omnibox 'ol')
│   ├── popup.html / popup.js  # 1-click active tab saver
│   ├── sidepanel.html / .js   # Native Chrome Side Panel dashboard
│   └── manifest.json          # Manifest V3 configuration
├── public/                    # PWA static assets & web manifest
│   ├── icon.svg               # Scalable vector logo
│   ├── manifest.json          # W3C Web Share Target manifest
│   └── sw.js                  # PWA Service Worker
├── server/                    # Node.js Express & Backend Services
│   ├── db.ts                  # SQLite WAL + FTS5 + Embeddings database engine
│   ├── ai/                    # AI providers, saved settings and response schemas
│   ├── hybridSearch.ts        # FTS5 BM25 + embeddings + RRF
│   ├── mcpServer.ts           # Official Model Context Protocol (MCP) STDIO server
│   ├── readabilityService.ts  # Mozilla Readability DOM parsing & Markdown archiver
│   ├── modelOrchestrator.ts   # Model routing & fallback chain
│   └── validators.ts          # Strict Zod schemas & XSS sanitizers
├── src/                       # React 19 Frontend Application
│   ├── components/            # UI components, modals, and views
│   ├── services/              # API clients, crypto vault, tag heuristics
│   ├── utils/                 # URL normalization, share parsers
│   ├── App.tsx                # Code-split application root
│   └── index.css              # Dark theme CSS tokens & variables
├── tests/                     # Vitest automated test suites
├── server.ts                  # Main Express REST backend server
├── vite.config.ts             # Vite build & Rollup chunking configuration
└── package.json               # Scripts and dependencies
```

---

## 📄 License
MIT License. Built for high-leverage research, knowledge archiving, and AI-assisted workflows.
