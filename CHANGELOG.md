# Changelog

## [1.4.1](https://github.com/vivekmaru/omnilink-ai/compare/omnilink-ai-v1.4.0...omnilink-ai-v1.4.1) (2026-12-23)


### Bug Fixes

* publish a version-tagged image for each release ([#57](https://github.com/vivekmaru/omnilink-ai/issues/57)) ([1369983](https://github.com/vivekmaru/omnilink-ai/commit/1369983623a880224366e60591882cc8cec41cec))

## [1.4.0](https://github.com/vivekmaru/omnilink-ai/compare/omnilink-ai-v1.3.1...omnilink-ai-v1.4.0) (2026-12-23)


### Features

* choose the AI provider and models in Settings ([#49](https://github.com/vivekmaru/omnilink-ai/issues/49)) ([aceef3c](https://github.com/vivekmaru/omnilink-ai/commit/aceef3c6a454ca286024f773b7f384e462fec887))
* read cached articles offline on trusted local devices ([#42](https://github.com/vivekmaru/omnilink-ai/issues/42)) ([b16d2b1](https://github.com/vivekmaru/omnilink-ai/commit/b16d2b12cc17f04fc6ab87b16061fd04a5c805aa))
* restore large bookmark backups with one atomic commit ([#41](https://github.com/vivekmaru/omnilink-ai/issues/41)) ([8bc420d](https://github.com/vivekmaru/omnilink-ai/commit/8bc420d9ec0ba9738a422b23f7624cd10330bf34))
* support Gemini, OpenAI, Anthropic, Ollama and OpenRouter ([#47](https://github.com/vivekmaru/omnilink-ai/issues/47)) ([b21acc3](https://github.com/vivekmaru/omnilink-ai/commit/b21acc383e89aa195352c0d506c5ed806366d231))


### Bug Fixes

* keep bookmark edits made while AI is working ([#53](https://github.com/vivekmaru/omnilink-ai/issues/53)) ([84bf047](https://github.com/vivekmaru/omnilink-ai/commit/84bf047b40412449424566a97a3ae5c1b2263f28))
* only compare search vectors from the same embedding model ([#45](https://github.com/vivekmaru/omnilink-ai/issues/45)) ([9acd2dd](https://github.com/vivekmaru/omnilink-ai/commit/9acd2dddc874dd6aae06dfae907121ca71adb826))
* show billed AI failures as failures in the stats ([#48](https://github.com/vivekmaru/omnilink-ai/issues/48)) ([c001113](https://github.com/vivekmaru/omnilink-ai/commit/c0011136d870a3a72ebe21443011ec48b7237c17))
* stop other websites from using the local API ([#52](https://github.com/vivekmaru/omnilink-ai/issues/52)) ([c74e8bc](https://github.com/vivekmaru/omnilink-ai/commit/c74e8bcd4a93b6935b07dc1040a6415b51fd072a))


### Performance Improvements

* index bookmarks in batches ([#51](https://github.com/vivekmaru/omnilink-ai/issues/51)) ([dfa588a](https://github.com/vivekmaru/omnilink-ai/commit/dfa588a077fd3514d3bbac861d747215623c3cf8))
* speed up large bookmark lists while keeping native Find ([#44](https://github.com/vivekmaru/omnilink-ai/issues/44)) ([78d328c](https://github.com/vivekmaru/omnilink-ai/commit/78d328c0b48db61feaa3ecd7d2e934f41b36f06d))

## [1.3.1](https://github.com/vivekmaru/omnilink-ai/compare/omnilink-ai-v1.3.0...omnilink-ai-v1.3.1) (2026-12-12)


### Bug Fixes

* keep saved articles in sync during library refreshes ([#34](https://github.com/vivekmaru/omnilink-ai/issues/34)) ([8c6a921](https://github.com/vivekmaru/omnilink-ai/commit/8c6a921e0bc077479bf48d09ae51365f137c7c49))
* persist AI usage and preserve quota and network semantics ([#9](https://github.com/vivekmaru/omnilink-ai/issues/9)) ([45172cf](https://github.com/vivekmaru/omnilink-ai/commit/45172cf65dfd8824a623f080226f04f74989b2df))
* protect workspace libraries through backup, restore and reload ([#27](https://github.com/vivekmaru/omnilink-ai/issues/27)) ([a7fedab](https://github.com/vivekmaru/omnilink-ai/commit/a7fedab5e658ce8353556456f2beb1838bd43d15))
* recover abandoned AI reservations and renew active provider calls ([#31](https://github.com/vivekmaru/omnilink-ai/issues/31)) ([e236d1f](https://github.com/vivekmaru/omnilink-ai/commit/e236d1fbc340adf2372fa57b48a20fb437492e0a))
* refresh audited dependencies and verify builds before publishing ([#26](https://github.com/vivekmaru/omnilink-ai/issues/26)) ([ba17141](https://github.com/vivekmaru/omnilink-ai/commit/ba1714146a130d3b7d4bb1fd2e96e4af0ea54533))
* show measured AI activity and make mobile settings easier to navigate ([#38](https://github.com/vivekmaru/omnilink-ai/issues/38)) ([63ae232](https://github.com/vivekmaru/omnilink-ai/commit/63ae232f7f14ed505a8e44ae671582ebd8e52990))


### Performance Improvements

* avoid loading saved articles for dashboard statistics ([#32](https://github.com/vivekmaru/omnilink-ai/issues/32)) ([4c16d2f](https://github.com/vivekmaru/omnilink-ai/commit/4c16d2f446ec46ede072fc041ae13f83f56599ec))
* compress the initial bookmark list for gzip clients ([#35](https://github.com/vivekmaru/omnilink-ai/issues/35)) ([2c67ac6](https://github.com/vivekmaru/omnilink-ai/commit/2c67ac6936f75725e76db18a095c2fc4512b3640))
* defer offscreen bookmark grid layout and restore the visible row ([#36](https://github.com/vivekmaru/omnilink-ai/issues/36)) ([4d3d238](https://github.com/vivekmaru/omnilink-ai/commit/4d3d2386da5456900d371231ff7da3b5c94dd29d))
* download saved article bodies only when opening bookmarks ([#33](https://github.com/vivekmaru/omnilink-ai/issues/33)) ([582b0ee](https://github.com/vivekmaru/omnilink-ai/commit/582b0ee6e6a7f71c02afd29223bca012d09bca04))
* reduce library memory and improve mobile capture and selection ([#39](https://github.com/vivekmaru/omnilink-ai/issues/39)) ([0835925](https://github.com/vivekmaru/omnilink-ai/commit/08359259177a3632a73cb357e654525deb17216d))
* reuse unchanged bookmark cards during selection ([#37](https://github.com/vivekmaru/omnilink-ai/issues/37)) ([72d57fc](https://github.com/vivekmaru/omnilink-ai/commit/72d57fc24263b9712bdd66b3f8ef6516290365d8))

## [1.3.0](https://github.com/vivekmaru/omnilink-ai/compare/omnilink-ai-v1.2.0...omnilink-ai-v1.3.0) (2026-10-08)


### Features

* add built-in password login for multi-user mode ([c1a1304](https://github.com/vivekmaru/omnilink-ai/commit/c1a1304524c5372608b930c90311fab2be8d2f3f))
* add built-in password login for multi-user mode ([f5e1075](https://github.com/vivekmaru/omnilink-ai/commit/f5e107529d84d12ed4370651af97d3482e922e9e))
* add service token management screen ([140cf3f](https://github.com/vivekmaru/omnilink-ai/commit/140cf3fc341a64ece96dc81815172dbdd2f48a50))
* add service token management screen ([d294dfa](https://github.com/vivekmaru/omnilink-ai/commit/d294dfaf40c6af84b4a96f443ab3954d958e1cc5))
* article page with a side panel for summary, tags and notes ([#18](https://github.com/vivekmaru/omnilink-ai/issues/18)) ([96a00dd](https://github.com/vivekmaru/omnilink-ai/commit/96a00dd8043cd21402e88d8c11b3fc412a96d0ba))
* one Settings page at /settings instead of six pop-ups ([7583a6b](https://github.com/vivekmaru/omnilink-ai/commit/7583a6bf47a81405d12b5fc13e0127ff09f534a6))
* open saved links as their own page at /link/:id  ([fda31a7](https://github.com/vivekmaru/omnilink-ai/commit/fda31a723dcfa05ed0aeda6c648046e23cdb64c9))


### Bug Fixes

* key sign-in limits by real client IP and reserve attempts before hashing ([98283eb](https://github.com/vivekmaru/omnilink-ai/commit/98283ebb6799dc2bfef4b8be25a3e83000a8e35a))
* simplify typography and decoration in modal screens ([3823aac](https://github.com/vivekmaru/omnilink-ai/commit/3823aaced03b05ca757123f3c940150743488bc9))
* simplify typography and decoration in modal screens ([90afb5c](https://github.com/vivekmaru/omnilink-ai/commit/90afb5c1b86072dafb9cf3ad3c74e4821b335e8d))

## [1.2.0](https://github.com/vivekmaru/omnilink-ai/compare/omnilink-ai-v1.1.0...omnilink-ai-v1.2.0) (2026-09-03)


### Features

* phase 3 ai ux hardening ([8f0b670](https://github.com/vivekmaru/omnilink-ai/commit/8f0b6704ef265b4a04bf34ba752a8f411f2cc1ab))
* **security:** add managed OIDC and outbound hardening ([9263e5a](https://github.com/vivekmaru/omnilink-ai/commit/9263e5a6e91248bca8a5f95573771609e5bdba66))


### Bug Fixes

* complete Unraid deployment configuration ([869d598](https://github.com/vivekmaru/omnilink-ai/commit/869d598db6af8c9cdb3c6ec418eef3736e6e7637))
* harden quota and metadata UX ([49f75c9](https://github.com/vivekmaru/omnilink-ai/commit/49f75c9e1175ec1fc64a422e0210d4a4be1143fb))
* improve quota admission and metadata fallback ([706a4d6](https://github.com/vivekmaru/omnilink-ai/commit/706a4d6d09763013ae0728e9f916f11fec1ecc9c))
* surface quota errors and clarify AI usage UI ([2557bbd](https://github.com/vivekmaru/omnilink-ai/commit/2557bbd448295eca910071cfbce22a31783ebcc1))

## [1.1.0](https://github.com/vivekmaru/omnilink-ai/compare/omnilink-ai-v1.0.0...omnilink-ai-v1.1.0) (2026-08-30)


### Features

* add bulk bookmark management and interactive rss feed toggle controls ([fc6be32](https://github.com/vivekmaru/omnilink-ai/commit/fc6be3255a4cd6a1b218dd16810dcad2a2f2f1ea))
* Add SQLite + FTS5 BM25 + Gemini Dense Vector Embeddings + RRF Hybrid Search Engine ([7646f3f](https://github.com/vivekmaru/omnilink-ai/commit/7646f3ffd4091556027ad20413763abaf808b396))
* **ai-extract:** add specialized Reddit/GitHub/ArXiv deep scrapers and authoritative extraction prompts ([049483b](https://github.com/vivekmaru/omnilink-ai/commit/049483bca376e877dee9230208527375e12c2e69))
* **ai:** clarify model router modal, add estimated cost & usage breakdown, and gate simulator behind DEV_MODE ([9e3f2e7](https://github.com/vivekmaru/omnilink-ai/commit/9e3f2e70064806426015e196cf7eba5b912e4d2d))
* **deploy:** Add multi-stage Dockerfile, docker-compose.yml, dynamic PORT/healthcheck, and comprehensive Production Deployment Guide ([5d20542](https://github.com/vivekmaru/omnilink-ai/commit/5d20542ee6122855433fb512755216b8081aef7e))
* enhance Ask AI markdown, mobile UX, SWR hydration and ETag caching ([dcc9fa0](https://github.com/vivekmaru/omnilink-ai/commit/dcc9fa0e55ad0b9470ef71d9fcdf613232b75446))
* **extension:** Create production Manifest V3 Chrome Extension package with Omnibox and Side Panel support ([7bd7f55](https://github.com/vivekmaru/omnilink-ai/commit/7bd7f55b491477c0f265cc58625e948d917e0e19))
* **hn:** add full Hacker News thread & Algolia comment tree extractor ([5dbc4f1](https://github.com/vivekmaru/omnilink-ai/commit/5dbc4f1fa4906306df0d874d4bfa6f4122a345d5))
* Initial commit for OmniLink AI smart link repository ([58aa2a2](https://github.com/vivekmaru/omnilink-ai/commit/58aa2a286be5040edcbca81d2dbff8c7bf15d865))
* **mcp:** Implement OmniLink Model Context Protocol (MCP) Server for Claude Desktop, Cursor, and AI agents ([ff09b97](https://github.com/vivekmaru/omnilink-ai/commit/ff09b971bf914782c72fd50915a7c62fa40c1b22))
* **mobile:** Add PWA Web Share Target API, Apple Shortcuts ingress, and upgraded Mobile Ingress Hub ([b11b6dd](https://github.com/vivekmaru/omnilink-ai/commit/b11b6ddad9189ea025ff1abf95e4517efdbc94a1))
* **perf:** Implement React.lazy code-splitting and Vite manualChunks optimization ([ee56c16](https://github.com/vivekmaru/omnilink-ai/commit/ee56c1673b57b0244c5afbeb6ae5c5db56dbf73d))
* **reader:** Add full-page Readability extraction and offline Reader Mode snapshotting ([d8048ab](https://github.com/vivekmaru/omnilink-ai/commit/d8048ab033f82f4134e7940ffcfb463dd7803405))
* **security:** Implement Zod request validation and global API error boundaries ([3d3e9cd](https://github.com/vivekmaru/omnilink-ai/commit/3d3e9cd1e2ab46ac93553ec278fb59781e474b50))
* **ui:** impeccable UI/UX polish, cohesive terracotta design system, tool deduplication, and card actions consistency ([c970d59](https://github.com/vivekmaru/omnilink-ai/commit/c970d590237bb138c0c14ec1221bb65e8c9ca132))
* **unraid:** add Unraid Docker template, GHCR publish workflow, and 1-click update guide ([6acf822](https://github.com/vivekmaru/omnilink-ai/commit/6acf8226933a0c373c78bf7a443e4dd7722e1abb))


### Bug Fixes

* migrate embedding model from deprecated text-embedding-004 to gemini-embedding-001 ([7b7eafa](https://github.com/vivekmaru/omnilink-ai/commit/7b7eafa77e858f1b347c29f2c65568fcbb8c86b7))
* overhaul Reader Mode markdown rendering and anchor modal close button ([2d2d103](https://github.com/vivekmaru/omnilink-ai/commit/2d2d1033f63a07dafd6412110faac494bd986e4e))
* **rss:** enable deep article readability and AI summarization for Hacker News feeds ([65c29a3](https://github.com/vivekmaru/omnilink-ai/commit/65c29a34311ce496282af8a6ad3ad743ebe08190))
* **ui:** overhaul light mode contrast and theme tokens using impeccable guidelines ([c174df2](https://github.com/vivekmaru/omnilink-ai/commit/c174df28f7abc59a9b0d4152989ca9ed6d59f88f))
