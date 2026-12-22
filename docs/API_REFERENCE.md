# OmniLink AI - REST API & Schema Reference

OmniLink AI exposes a RESTful API with runtime **Zod** schema validation, global error boundaries, and SQLite transaction safety.

The development server defaults to `http://127.0.0.1:4000`. The container listens on port 3000. Multi-user requests require an authenticated browser session or a scoped service token. Session writes require the configured origin. The web client sends its expected workspace ID as `X-OmniLink-Workspace`. A mismatch returns HTTP 409 before the operation runs. Only the authenticated context selects the workspace.

Local mode has no login, so it answers HTTP 403 to requests that a browser sends for another website, and to public host names it does not know. The app, the OmniLink extension, and scripts or Apple Shortcuts that use `localhost`, an IP address or a home network name work without setup. If you use a public name, or a proxy that answers `Cross-site request rejected`, set `OMNILINK_APP_ORIGIN` to the full address you open and restart.

---

## 📑 1. Bookmarks & CRUD Endpoints

### `GET /api/links`
Retrieve bookmarks with optional sorting and filtering.
- **Query Parameters**:
  - `q` (string): Search query
  - `category` (string): Filter by category
  - `platform` (string): Filter by platform (`github`, `paper`, `article`, `youtube`, `reddit_post`, `instagram_short`, etc.)
  - `tag` (string): Filter by tag
  - `readStatus` (string): `unread` | `reading` | `read` | `all`
  - `isFavorite` (boolean): `true` | `false`
  - `isArchived` defaults to active links. Use `true` for archived links only, or `all` for a complete listing.
  - `view=library` omits `readerSnapshot` and includes an opaque `readerVersion` on bookmarks with saved articles. Omit `view` to include the saved articles for backups.
- **Response**: `{ "links": LinkItem[], "total": number }`

The web app uses `GET /api/links?isArchived=all&view=library`. This includes archived bookmarks and preserves filtering and sort order. Local clients should reuse an ETag only for the same query and representation.

### `GET /api/stats`

The dashboard counts all bookmarks in the active workspace, including archived bookmarks. It returns `totalLinks`, `unreadCount`, `favoritesCount`, `archivedCount`, `platformCounts` (also returned as `platformBreakdown`), `categoriesBreakdown`, `topCategories` and up to 15 `topTags`. In local mode, send the previous stats ETag in `If-None-Match` to receive HTTP 304 when the data is unchanged.

### `POST /api/links`
Add a new bookmark with automatic AI metadata extraction and background vector indexing.
- **Request Body (Zod `CreateLinkSchema`)**:
  ```json
  {
    "url": "https://github.com/astral-sh/uv",
    "title": "Astral UV",
    "notes": "Fast Python package manager",
    "tags": ["python", "rust", "cli"],
    "category": "Dev & Tech",
    "autoAiExtract": true
  }
  ```
- **Response (201 Created)**: `{ "link": LinkItem }`

### `PUT /api/links/:id`
Update an existing bookmark's metadata or status.
- **Request Body (Zod `UpdateLinkSchema`)**: Partial `LinkItem` fields.
- **Response**: `{ "link": LinkItem }`

### `POST /api/links/merge/:id`

Send `{"mode":"smart","tags":["news"],"notes":"Second note"}` to combine tags and append a new note. Use `"overwrite"` to replace supplied fields. The server returns the updated bookmark in `link`. Clients should check the returned bookmark ID before replacing a cached copy. If the response is lost, refresh the library before retrying.

### `DELETE /api/links/:id`
Permanently delete a bookmark and its associated vector embeddings.
- **Response**: `{ "success": true, "id": string }`

### `POST /api/links/batch`
Perform batch status changes, categorization, or deletion across multiple links.
- **Request Body (Zod `BatchActionSchema`)**:
  ```json
  {
    "ids": ["link-1", "link-2"],
    "action": "markRead"
  }
  ```

Supported actions are `delete`, `archive`, `unarchive`, `markRead`, `markUnread`, `setCategory` and `addTag`. Pass `value` for a category or tag.

### `POST /api/import`

Requires an owner session or `repository:admin` service token in multi-user mode. Supply `{"links": [...], "mode": "merge"}` as JSON. Use the records returned by `GET /api/links?isArchived=all`. The browser decrypts encrypted backups locally before upload. The import request limit is 50 MiB. A malformed record returns 400 with its position. An oversized request returns 413.

| Existing URLs | Input URLs | Mode | Result |
| --- | --- | --- | --- |
| A | A, B, B | `merge` or omitted | A, B with `count=1`, `skipped=2`, `total=2` |
| A | B, C | `replace` | B, C with `count=2`, `skipped=0`, `total=2` |
| A | B, B | `replace` | 400 and A remains |
| A | empty array | `replace` | Empty library, including after restart |

Only use `replace` to overwrite the current workspace. The entire change commits in one transaction. Existing URLs in a merge retain their metadata. Colliding IDs for distinct links are regenerated. Success returns `{ "success": true, "count": 1, "skipped": 2, "total": 2 }` for the first example. The server rebuilds the text index during insertion. Vector embeddings are separate and may require reindexing.

### Staged restore

For larger backups the browser sends a sequence of requests to the same server process. Each request requires the same owner or admin token and workspace. All routes below use POST and JSON. The example imports two records, A and B.

| Route | Request | Response |
| --- | --- | --- |
| `/api/import/stage` | `{ "mode": "merge", "total": 2, "offset": 0, "links": [A] }` | `{ "uploadId": "…", "received": 1 }` |
| `/api/import/stage` | `{ "uploadId": "…", "mode": "merge", "total": 2, "offset": 1, "links": [B] }` | `{ "uploadId": "…", "received": 2 }` |
| `/api/import/commit` | `{ "uploadId": "…" }` | One atomic import with the same counts as the single request. |
| `/api/import/cancel` | `{ "uploadId": "…" }` before commit | `{ "success": true }` and staged data discarded. |

Each batch must be nonempty. The browser targets 4 MiB per batch, keeping each article intact. Requests over 50 MiB and uploads over 256 MiB of validated JSON records return 413. Offsets count bookmarks. Out-of-order batches, changed mode or total and incomplete commits return 409. Duplicate URLs across batches in `replace` cause a rollback and 400.

Multi-user servers check a two-second processing budget between records during the final staged import. Exceeding it returns 503 and rolls back the entire transaction. A single SQLite operation, commit or rollback can extend the actual elapsed time. Local single-user restores have no time budget.

Temporary SQLite storage is discarded on cancellation, final commit, process exit or ten minutes without an accepted batch. The process allows four active uploads, with at most two per hosted workspace. Excess uploads return 429. Unknown, expired and inaccessible uploads return 404. Restart from the original file after interruption. If the final response was lost, inspect the library before retrying.


---

### `GET /api/rss/feeds`

Returns the workspace subscriptions. Each feed has a stable `id`. Match it to the bookmark's `feedId`, since multiple feeds may have the same title. `unreadCount` excludes archived posts. `repoItemsCount` includes every post from that feed.

### `POST /api/rss/feeds`

Send the feed URL and optional title, site URL, description, category, default tags, AI preference, poll interval and initial sync preference. With a known feed URL, the following request saves the subscription without fetching posts immediately.

```json
{
  "url": "https://example.org/feed.xml",
  "title": "Project notes",
  "defaultTags": ["engineering"],
  "autoAiExtract": false,
  "initialSync": false,
  "pollIntervalMinutes": 60
}
```

Local background polling checks due times once a minute. Manual sync ignores the schedule. A single-feed sync can return an `error` alongside zero new items. Check `errors` after syncing all feeds because some subscriptions may have succeeded.

## ⚡ 2. Mobile Ingress & Quick Capture

### `POST /api/share/quick`
Fast headless ingress for Apple Shortcuts, Android Share Targets, Raycast, and Webhook bots.
- **Request Body**:
  ```json
  {
    "url": "https://instagram.com/reel/123",
    "title": "Optional Title",
    "notes": "Optional notes or commentary",
    "tags": ["design", "mobile-share"]
  }
  ```
- **GET**: in local mode, opening this address in a browser fills in the **Add link** window instead of saving. Scripts must use `POST`.
- **Features**: Automatically handles strings where the URL is embedded inside the `text` parameter. Deduplicates against existing bookmarks.
- **Response (201 Created)**:
  ```json
  {
    "success": true,
    "message": "Saved: \"Astral UV\"",
    "link": LinkItem
  }
  ```

---

## 🔍 3. Hybrid Search & Vector Retrieval

### `POST /api/ai/search/hybrid`
Search your repository using FTS5 lexical BM25 + Gemini Dense Vectors + Reciprocal Rank Fusion (RRF).
- **Request Body (Zod `HybridSearchSchema`)**:
  ```json
  {
    "query": "vector database sqlite",
    "category": "Dev & Tech",
    "platform": "all",
    "readStatus": "all",
    "limit": 10
  }
  ```
- **Response**:
  ```json
  {
    "results": [
      {
        "link": LinkItem,
        "rrfScore": 0.03278,
        "ftsRank": 1,
        "vectorSimilarity": 0.89,
        "matchReasons": [
          "FTS5 Lexical Match (Rank #1)",
          "Semantic Vector Match (89% similarity, Rank #1)"
        ]
      }
    ]
  }
  ```

### `GET /api/ai/embeddings/status`
Inspect real-time vector embedding index telemetry.
- **Response**:
  ```json
  {
    "total": 120,
    "indexed": 120,
    "unindexed": 0,
    "isIndexing": false
  }
  ```

### `POST /api/ai/embeddings/reindex`
Index every bookmark that has no vector from the current embedding model. The response waits for the run to end. Send `{"background": true}` to get `202` at once and poll `GET /api/ai/embeddings/status`, where `indexing` is true during a run.

### `GET /api/settings/ai`
The provider, models and embedding model in use, which fields an environment variable fixes (`locked`), which providers have a key, and a `revision` to send back when saving. Keys and server addresses are never returned. Multi-user servers return only `{ "editable": false }`.

### `PUT /api/settings/ai`
Save a choice. Local mode only; multi-user servers return `403` and use the environment. Requires `Content-Type: application/json`.
- **Request Body**:
  ```json
  {
    "revision": "3f1c9a0b7d2e4c55",
    "provider": "anthropic",
    "models": { "fast": "", "standard": "", "reasoning": "claude-sonnet-5-6" },
    "embedding": "google:gemini-embedding-001"
  }
  ```
- `provider` is `google`, `openai`, `anthropic`, `ollama`, `openrouter` or `none`. An empty model uses the provider's default. `embedding` is `provider:model` or `none`.
- `revision` must match the latest `GET`; otherwise the settings changed in the meantime and the answer is `409`.
- A choice that cannot work, such as a provider without a key, returns `400` and changes nothing. Changing to another embedding model starts re-indexing.

### `POST /api/settings/ai/test`
Takes the same body without `revision`, saves nothing, and makes one small call to each distinct model. Your provider may charge for them. Returns `results` with `target`, `model`, `ok`, `seconds` and `error`.

---

## 📖 4. Offline Reader Mode & Readability

### `GET /api/links/:id/saved-reader`

Returns `{ id, url, updatedAt, readerVersion, snapshot }` for an existing saved copy in the current workspace. Returns HTTP 404 if the bookmark or saved copy is unavailable. This endpoint never contacts the original site. Reload the listing if the URL or reader version changed.

### `GET /api/links/:id/reader`
Returns the stored article or attempts to extract it from the original site when missing.
- **Response**: `{ "snapshot": ReaderSnapshot }`

### `POST /api/links/:id/reader/snapshot`
Trigger a fresh Mozilla Readability DOM parse and Markdown generation for a link.
- **Response**: `{ "snapshot": ReaderSnapshot }`

---

## 💬 5. AI RAG & Synthesis

### `GET /api/ai/usage`

The active workspace's monthly allowance resets at midnight UTC on the first day of the month. `used` counts completed units. `reserved` holds capacity for pending requests. Failed and released attempts consume no capacity. For a limit of 100 with 30 used and 10 reserved, `remaining` is 60. Local mode returns null for both limit and remaining. Live requests and provider calls renew their reservations every minute. A reservation stops reducing available capacity five minutes after its last renewal or creation. A restart preserves fresh reservations because another process may still be working. A pending call that crosses the UTC month boundary reserves capacity in the new month until it finishes or expires.

### `GET /api/ai/orchestrator-stats`

In multi-user mode, `stats.telemetrySource` is `persisted-attempts`. Totals cover completed and failed attempts in the current UTC month for the active workspace. The newest 30 entries omit prompt content and provider error details. Cost, latency and fallback measurements are unavailable. Local mode reports in-memory session activity.

### `POST /api/ai/ask`
Ask questions over your entire personal knowledge repository with grounded hybrid search citations.
- **Request Body (Zod `AskRepoSchema`)**:
  ```json
  {
    "question": "What tools do I have bookmarked for SQLite embeddings?",
    "category": "Dev & Tech"
  }
  ```
- **Response**:
  ```json
  {
    "answer": "Based on your library...",
    "modelUsed": "gemini-helium",
    "sources": [
      {
        "id": "link-1",
        "title": "sqlite-vec repository",
        "url": "https://github.com/asg017/sqlite-vec",
        "category": "Dev & Tech",
        "similarity": 0.91,
        "score": 0.032
      }
    ]
  }
  ```

---

## 🛡️ 6. Error Responses

When a request fails schema validation or resource lookup, OmniLink returns structured error JSON:

```json
// HTTP 400 Bad Request (Validation Failure)
{
  "error": "Validation failed: url (Invalid url)",
  "issues": [
    {
      "code": "invalid_string",
      "path": ["url"],
      "message": "Invalid url"
    }
  ]
}

// HTTP 404 Not Found
{
  "error": "Link not found."
}
```
