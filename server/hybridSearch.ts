import { LOCAL_WORKSPACE_ID, OmniLinkDB, omniDb } from './db';
import { LinkItem } from '../src/types';
import { TERM_HASH_EMBEDDING_MODEL, termHashVector } from './termHash';
import { GEMINI_EMBEDDING_PROFILE } from './ai/config';
import { configuredAi } from './ai';
import { EMBEDDING_BATCH, describeProviderError, isTimeout, wasProbablyBilled, type AiEmbedder } from './ai/providers';

export { TERM_HASH_EMBEDDING_MODEL };
import { AiQuotaExceededError, beginAiProviderAttempt, recordAiProviderAttempt } from './aiUsage';

export interface HybridSearchResult {
  link: LinkItem;
  rrfScore: number;
  ftsRank: number | null;
  vectorSimilarity: number | null;
  matchReasons: string[];
}

export interface HybridSearchOptions {
  limit?: number;
  category?: string;
  platform?: string;
  readStatus?: string;
  minScore?: number;
}

export const GEMINI_EMBEDDING_MODEL = GEMINI_EMBEDDING_PROFILE;

/** A vector and the name of the model that actually produced it. */
export interface EmbeddingResult {
  vector: number[];
  model: string;
}

/**
 * The embedding model the library should be indexed with. Vectors from
 * different models are not comparable, so search, indexing and coverage
 * counts all key off this one value.
 */
/** The embedding profile the library should be indexed with in this process. */
export function activeEmbeddingProfile(): string {
  return configuredAi()?.embedder?.profile ?? TERM_HASH_EMBEDDING_MODEL;
}

interface IndexItem {
  link: LinkItem;
  text: string;
}

interface BatchLimit {
  links: number;
  characters: number;
}

function isVector(value: number[] | undefined): boolean {
  return Array.isArray(value) && value.length > 0;
}

export class HybridSearchEngine {
  private db: OmniLinkDB;
  private isIndexing: boolean = false;
  private currentRun: Promise<void> = Promise.resolve();
  private resolveActiveModel: () => string;
  /** Shrinks after a timeout. Kept between runs, so a slow provider is not asked for a full batch each time. */
  private batchLimit: BatchLimit = { ...EMBEDDING_BATCH };
  /** Set when a paid call could not be counted towards the quota. */
  private usageUnrecorded = false;
  static readonly MAX_CONSECUTIVE_INDEX_FAILURES = 3;
  private static readonly MAX_EDIT_RETRIES = 2;

  constructor(
    db: OmniLinkDB = omniDb,
    resolveActiveModel: () => string = activeEmbeddingProfile,
  ) {
    this.db = db;
    this.resolveActiveModel = resolveActiveModel;
  }

  activeEmbeddingModel(): string {
    return this.resolveActiveModel();
  }

  // Format link content into a rich text chunk for high-fidelity embedding
  static formatLinkForEmbedding(link: LinkItem): string {
    const parts: string[] = [
      `Title: ${link.title}`,
      `Category: ${link.category}`,
      `Platform: ${link.platform}`,
    ];

    if (link.tags && link.tags.length > 0) {
      parts.push(`Tags: ${link.tags.join(', ')}`);
    }

    if (link.summary?.tldr) {
      parts.push(`Summary: ${link.summary.tldr}`);
    }

    if (link.summary?.keyTakeaways && link.summary.keyTakeaways.length > 0) {
      parts.push(`Takeaways: ${link.summary.keyTakeaways.join('; ')}`);
    }

    if (link.notes && link.notes.trim()) {
      parts.push(`User Notes: ${link.notes.trim()}`);
    }

    return parts.join('\n');
  }

  // Cosine Similarity between two Float32 vectors
  static cosineSimilarity(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  // Reciprocal Rank Fusion (RRF) formula: (1 / (k + ftsRank)) + (1 / (k + vectorRank))
  static computeRrfScore(ftsRank: number | null, vectorRank: number | null, k = 60): number {
    let score = 0;
    if (ftsRank !== null && ftsRank > 0) {
      score += 1.0 / (k + ftsRank);
    }
    if (vectorRank !== null && vectorRank > 0) {
      score += 1.0 / (k + vectorRank);
    }
    return score;
  }

  async generateEmbedding(text: string, embedder: AiEmbedder | null): Promise<number[]> {
    return (await this.embedText(text, embedder)).vector;
  }

  // Embed with the configured provider, falling back to term hashing.
  // The result names the model that produced the vector, which differs from
  // the requested one whenever the provider call fails.
  async embedText(text: string, embedder: AiEmbedder | null): Promise<EmbeddingResult> {
    if (!text || !text.trim()) {
      return { vector: new Array(768).fill(0), model: embedder ? embedder.profile : TERM_HASH_EMBEDDING_MODEL };
    }

    if (embedder) {
      const { value, error } = await this.metered(embedder, text.length, () => embedder.embed(text), isVector);
      if (value) return { vector: value, model: embedder.profile };
      if (error) {
        console.warn(`[HybridSearch] Provider embedding failed, falling back to term hash vector: ${describeProviderError(error)}`);
      }
    }

    // Fallback deterministic pseudo-vector (768-d term frequency hashing) for offline operation
    return { vector: this.generateDeterministicHashVector(text, 768), model: TERM_HASH_EMBEDDING_MODEL };
  }

  /** Admit, make and record one provider call. A failed or unusable reply gives no value. */
  private async metered<T>(
    embedder: AiEmbedder,
    inputCharacters: number,
    call: () => Promise<T>,
    usable: (value: T) => boolean,
  ): Promise<{ value?: T; error?: unknown }> {
    const attempt = { model: embedder.model, inputCharacters };
    const reservationId = await beginAiProviderAttempt(attempt);
    let value: T | undefined;
    let error: unknown;
    let replied = false;
    try {
      const reply = await call();
      replied = true;
      if (usable(reply)) value = reply;
    } catch (err) {
      if (err instanceof AiQuotaExceededError) throw err;
      error = err;
    } finally {
      // A timed-out call or an unusable reply was probably still billed; charge its input.
      const status = value !== undefined ? 'completed' : replied || wasProbablyBilled(error) ? 'failed_billed' : 'failed';
      if (!await recordAiProviderAttempt({ ...attempt, status, attempt: 1, reservationId })) this.usageUnrecorded = true;
    }
    return { value, error };
  }

  // Deterministic term frequency hashing vector (Offline / No API Key fallback)
  private generateDeterministicHashVector(text: string, dimensions: number = 768): number[] {
    return Array.from(termHashVector(text, dimensions));
  }

  // Index single link embedding in database. A vector from any model other
  // than the active one is discarded: search would never compare against it,
  // and leaving the row missing lets the next background run retry.
  async indexLink(link: LinkItem, embedder: AiEmbedder | null, workspaceId: string = LOCAL_WORKSPACE_ID): Promise<boolean> {
    let result = await this.embedAndStore(link, embedder, workspaceId);
    // The link changed during the call. Bulk changes do not index links, and
    // an older vector would count as indexed, so embed the new text here.
    for (let retry = 0; result === 'outdated' && retry < HybridSearchEngine.MAX_EDIT_RETRIES; retry++) {
      const current = this.db.getLinkById(link.id, workspaceId);
      if (!current) return false;
      try {
        result = await this.embedAndStore(current, embedder, workspaceId);
      } catch (err) {
        // Callers undo a new bookmark when the quota refuses its first call.
        // By now someone has edited it, so it must stay.
        if (err instanceof AiQuotaExceededError) return false;
        throw err;
      }
    }
    return result === 'stored';
  }

  private async embedAndStore(link: LinkItem, embedder: AiEmbedder | null, workspaceId: string): Promise<'stored' | 'outdated' | 'failed'> {
    try {
      const text = HybridSearchEngine.formatLinkForEmbedding(link);
      const { vector, model } = await this.embedText(text, embedder);
      if (model !== this.activeEmbeddingModel()) return 'failed';
      return this.storeIfCurrent({ link, text }, vector, model, workspaceId) ? 'stored' : 'outdated';
    } catch (err) {
      if (err instanceof AiQuotaExceededError) throw err;
      console.warn(`[HybridSearch] Failed to index link ${link.id}:`, err);
      return 'failed';
    }
  }

  /** Store a vector unless its link was edited or deleted while the vector was being made. */
  private storeIfCurrent({ link, text }: IndexItem, vector: number[], model: string, workspaceId: string): boolean {
    const current = this.db.getLinkById(link.id, workspaceId);
    if (!current || current.url !== link.url || HybridSearchEngine.formatLinkForEmbedding(current) !== text) return false;
    this.db.storeEmbedding(link.id, vector, model, text, workspaceId, link.url);
    return true;
  }

  /**
   * Links with their text, read as they are needed and grouped to fit one
   * provider call. `limit` is read for each link, so it can shrink mid-run.
   */
  private *batches(ids: string[], workspaceId: string, limit: BatchLimit): Generator<IndexItem[]> {
    let batch: IndexItem[] = [];
    let characters = 0;
    for (const id of ids) {
      const link = this.db.getLinkById(id, workspaceId);
      if (!link) continue;
      const text = HybridSearchEngine.formatLinkForEmbedding(link);
      if (batch.length > 0 && (batch.length >= limit.links || characters + text.length > limit.characters)) {
        yield batch;
        batch = [];
        characters = 0;
      }
      batch.push({ link, text });
      characters += text.length;
    }
    if (batch.length > 0) yield batch;
  }

  /** Index one batch with a single provider call. Gives the links it did not store, or why the call failed. */
  private async indexBatch(batch: IndexItem[], embedder: AiEmbedder, workspaceId: string): Promise<IndexItem[] | 'failed' | 'timed out'> {
    const texts = batch.map(({ text }) => text);
    let vectors: number[][] | undefined;
    let error: unknown;
    try {
      ({ value: vectors, error } = await this.metered(
        embedder,
        texts.reduce((sum, text) => sum + text.length, 0),
        () => embedder.embedMany(texts),
        (reply) => reply.length === texts.length && reply.every(isVector),
      ));
    } catch (err) {
      // The quota has no room for the whole batch, but may fit some of its links.
      if (err instanceof AiQuotaExceededError) return 'failed';
      throw err;
    }
    if (!vectors) {
      console.warn(`[HybridSearch] Embedding ${batch.length} bookmarks in one call failed, trying them one by one: ${error ? describeProviderError(error) : 'incomplete reply'}`);
      return isTimeout(error) ? 'timed out' : 'failed';
    }
    if (embedder.profile !== this.activeEmbeddingModel()) return batch;
    return batch.filter((item, index) => {
      try {
        return !this.storeIfCurrent(item, vectors[index], embedder.profile, workspaceId);
      } catch (err) {
        console.warn(`[HybridSearch] Failed to index link ${item.link.id}:`, err);
        return true;
      }
    });
  }

  get indexing(): boolean {
    return this.isIndexing;
  }

  /** Resolves when the current background run, if any, has ended. */
  whenIdle(): Promise<void> {
    return this.isIndexing ? this.currentRun : Promise.resolve();
  }

  // Run background indexing for bookmarks with no vector from the active model.
  // After a model change this re-embeds the library; INSERT OR REPLACE keeps
  // one vector per bookmark, so old-model rows are replaced as it goes.
  async runBackgroundIndexing(embedder: AiEmbedder | null, workspaceId: string = LOCAL_WORKSPACE_ID): Promise<{ indexed: number; total: number }> {
    if (this.isIndexing) {
      return { indexed: 0, total: this.db.count(workspaceId) };
    }

    let finished = () => {};
    this.currentRun = new Promise((resolve) => { finished = resolve; });
    this.isIndexing = true;
    let count = 0;
    let consecutiveFailures = 0;
    let gaveUp = false;
    let timedOut = false;
    try {
      const activeModel = this.activeEmbeddingModel();
      const unindexedIds = this.db.getUnindexedLinkIds(workspaceId, activeModel);
      console.log(`[HybridSearch] Found ${unindexedIds.length} bookmarks without ${activeModel} embeddings. Starting background indexing...`);
      // Stop paying for vectors the library no longer wants.
      const outdated = () => this.activeEmbeddingModel() !== activeModel;
      // Nobody is watching this run, so do not let it spend uncounted.
      this.usageUnrecorded = false;
      const mustStop = () => outdated() || this.usageUnrecorded;
      const limit = this.batchLimit;
      const changed = new Set<string>();
      let triedAlone = 0;

      const indexAll = async (ids: string[]): Promise<void> => {
        for (const batch of this.batches(ids, workspaceId, limit)) {
          if (mustStop()) return;
          if (embedder && batch.length > 1) {
            const result = await this.indexBatch(batch, embedder, workspaceId);
            if (Array.isArray(result)) {
              count += batch.length - result.length;
              result.forEach(({ link }) => changed.add(link.id));
              consecutiveFailures = 0;
              continue;
            }
            // Too much for this provider in one call, so ask for less from here on.
            if (result === 'timed out') {
              timedOut = true;
              limit.links = Math.ceil(limit.links / 2);
              limit.characters = Math.ceil(limit.characters / 2);
            }
          }
          // One text can make a provider refuse the whole batch, so a failed
          // batch never holds up its links: each gets its own call.
          for (const { link: { id } } of batch) {
            if (mustStop()) return;
            const link = this.db.getLinkById(id, workspaceId);
            if (!link) continue;
            const result = await this.embedAndStore(link, embedder, workspaceId);
            if (result === 'stored') count++;
            if (result === 'outdated') changed.add(id);
            if (result !== 'failed') {
              consecutiveFailures = 0;
            } else if (++consecutiveFailures >= HybridSearchEngine.MAX_CONSECUTIVE_INDEX_FAILURES) {
              // A bad key or an outage would otherwise cost a failed call per
              // bookmark on every run. The next run starts over.
              console.warn(`[HybridSearch] Stopping background indexing after ${consecutiveFailures} consecutive failures.`);
              gaveUp = true;
              return;
            }
            // Let requests through while hashing locally. Counted across the
            // run, because a batch of long links can hold fewer than five.
            if (++triedAlone % 5 === 0) await new Promise((r) => setTimeout(r, 100));
          }
        }
      };

      await indexAll(unindexedIds);
      // Bulk tag and category changes do not index the links they touch, so a
      // link changed mid-run may still have no vector. Try those once more.
      if (!gaveUp && changed.size > 0) {
        await indexAll(this.db.getUnindexedLinkIds(workspaceId, activeModel).filter((id) => changed.has(id)));
      }
      if (this.usageUnrecorded) console.warn('[HybridSearch] Stopped background indexing because AI usage could not be recorded.');
      if (!gaveUp && !timedOut) this.batchLimit = { ...EMBEDDING_BATCH };
      console.log(`[HybridSearch] Background indexing finished. Indexed ${count} of ${unindexedIds.length} bookmarks.`);
    } catch (err) {
      if (err instanceof AiQuotaExceededError) throw err;
      console.error('[HybridSearch] Error during background indexing:', err);
    } finally {
      this.isIndexing = false;
      finished();
    }

    return { indexed: count, total: this.db.count(workspaceId) };
  }

  // HYBRID SEARCH: BM25 Lexical (FTS5) + Dense Vector Semantic (configured embedding model) + Reciprocal Rank Fusion (RRF)
  async search(
    query: string,
    embedder: AiEmbedder | null,
    options: HybridSearchOptions = {},
    workspaceId: string = LOCAL_WORKSPACE_ID,
  ): Promise<HybridSearchResult[]> {
    const { limit = 10, category, platform, readStatus, minScore = 0.001 } = options;
    const trimmedQuery = query ? query.trim() : '';

    if (!trimmedQuery) {
      // Empty query: return most recent bookmarks
      const all = this.db.getAllLinks(workspaceId).slice(0, limit);
      return all.map((l) => ({
        link: l,
        rrfScore: 1.0,
        ftsRank: null,
        vectorSimilarity: null,
        matchReasons: ['Recent bookmark'],
      }));
    }

    // Step 1: Lexical Search via SQLite FTS5 (BM25)
    const ftsMatches = this.db.searchFts(trimmedQuery, 30, workspaceId);
    const ftsRankMap = new Map<string, number>();
    ftsMatches.forEach((m, idx) => {
      ftsRankMap.set(m.id, idx + 1); // 1-indexed rank
    });

    // Step 2: Dense Vector Semantic Search
    let queryEmbedding: Float32Array | null = null;
    const vectorScoresMap = new Map<string, number>();
    const vectorRankMap = new Map<string, number>();

    try {
      // Only compare against vectors from the model that embedded the query.
      // A hash vector scored against neural vectors of the same length gives
      // plausible-looking but meaningless similarities.
      const query = await this.embedText(trimmedQuery, embedder);
      queryEmbedding = new Float32Array(query.vector);

      const allEmbeddings = this.db.getAllEmbeddings(workspaceId, query.model);
      const scored: Array<{ linkId: string; sim: number }> = [];

      for (const item of allEmbeddings) {
        const sim = HybridSearchEngine.cosineSimilarity(queryEmbedding, item.vector);
        if (sim > 0.1) {
          scored.push({ linkId: item.linkId, sim });
        }
      }

      // Sort by similarity DESC
      scored.sort((a, b) => b.sim - a.sim);

      scored.slice(0, 30).forEach((item, idx) => {
        vectorScoresMap.set(item.linkId, item.sim);
        vectorRankMap.set(item.linkId, idx + 1);
      });
    } catch (embErr) {
      if (embErr instanceof AiQuotaExceededError) throw embErr;
      console.warn('[HybridSearch] Vector search step error:', embErr);
    }

    // Step 3: Reciprocal Rank Fusion (RRF)
    // Formula: RRF_Score = (1 / (60 + FTS_Rank)) + (1 / (60 + Vector_Rank))
    const K = 60;
    const candidateIds = new Set<string>([...ftsRankMap.keys(), ...vectorRankMap.keys()]);
    const fusedResults: HybridSearchResult[] = [];

    for (const id of candidateIds) {
      const link = this.db.getLinkById(id, workspaceId);
      if (!link) continue;

      // Apply metadata filters if specified
      if (category && category !== 'all' && link.category !== category) continue;
      if (platform && platform !== 'all' && link.platform !== platform) continue;
      if (readStatus && readStatus !== 'all' && link.readStatus !== readStatus) continue;

      const ftsRank = ftsRankMap.get(id) || null;
      const vecRank = vectorRankMap.get(id) || null;
      const vecSim = vectorScoresMap.get(id) || null;

      let rrfScore = 0;
      const matchReasons: string[] = [];

      if (ftsRank !== null) {
        rrfScore += 1.0 / (K + ftsRank);
        matchReasons.push(`FTS5 Lexical Match (Rank #${ftsRank})`);
      }
      if (vecRank !== null) {
        rrfScore += 1.0 / (K + vecRank);
        const pct = vecSim !== null ? Math.round(vecSim * 100) : 0;
        matchReasons.push(`Semantic Vector Match (${pct}% similarity, Rank #${vecRank})`);
      }

      if (rrfScore >= minScore) {
        fusedResults.push({
          link,
          rrfScore,
          ftsRank,
          vectorSimilarity: vecSim,
          matchReasons,
        });
      }
    }

    // Sort by RRF score DESC
    fusedResults.sort((a, b) => b.rrfScore - a.rrfScore);

    return fusedResults.slice(0, limit);
  }
}

export const hybridSearchEngine = new HybridSearchEngine();
