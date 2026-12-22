import { LOCAL_WORKSPACE_ID, OmniLinkDB, omniDb } from './db';
import { LinkItem } from '../src/types';
import { TERM_HASH_EMBEDDING_MODEL, termHashVector } from './termHash';
import { GEMINI_EMBEDDING_PROFILE } from './ai/config';
import { configuredAi } from './ai';
import { describeProviderError, wasProbablyBilled, type AiEmbedder } from './ai/providers';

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

export class HybridSearchEngine {
  private db: OmniLinkDB;
  private isIndexing: boolean = false;
  private currentRun: Promise<void> = Promise.resolve();
  private resolveActiveModel: () => string;
  static readonly MAX_CONSECUTIVE_INDEX_FAILURES = 3;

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
      const attempt = { model: embedder.model, inputCharacters: text.length };
      const reservationId = beginAiProviderAttempt(attempt);
      let vector: number[] | undefined;
      let billed = false;
      try {
        const values = await embedder.embed(text);
        if (Array.isArray(values) && values.length > 0) vector = values;
      } catch (err) {
        if (err instanceof AiQuotaExceededError) throw err;
        // A timed-out call was probably still billed; charge its input.
        billed = wasProbablyBilled(err);
        console.warn(`[HybridSearch] Provider embedding failed, falling back to term hash vector: ${describeProviderError(err)}`);
      } finally {
        recordAiProviderAttempt({ ...attempt, status: vector ? 'completed' : billed ? 'failed_billed' : 'failed', attempt: 1, reservationId });
      }
      if (vector) return { vector, model: embedder.profile };
    }

    // Fallback deterministic pseudo-vector (768-d term frequency hashing) for offline operation
    return { vector: this.generateDeterministicHashVector(text, 768), model: TERM_HASH_EMBEDDING_MODEL };
  }

  // Deterministic term frequency hashing vector (Offline / No API Key fallback)
  private generateDeterministicHashVector(text: string, dimensions: number = 768): number[] {
    return Array.from(termHashVector(text, dimensions));
  }

  // Index single link embedding in database. A vector from any model other
  // than the active one is discarded: search would never compare against it,
  // and leaving the row missing lets the next background run retry.
  async indexLink(link: LinkItem, embedder: AiEmbedder | null, workspaceId: string = LOCAL_WORKSPACE_ID): Promise<boolean> {
    try {
      const text = HybridSearchEngine.formatLinkForEmbedding(link);
      const { vector, model } = await this.embedText(text, embedder);
      if (model !== this.activeEmbeddingModel()) return false;
      this.db.storeEmbedding(link.id, vector, model, text, workspaceId, link.url);
      return true;
    } catch (err) {
      if (err instanceof AiQuotaExceededError) throw err;
      console.warn(`[HybridSearch] Failed to index link ${link.id}:`, err);
      return false;
    }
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
    try {
      const activeModel = this.activeEmbeddingModel();
      const unindexedIds = this.db.getUnindexedLinkIds(workspaceId, activeModel);
      console.log(`[HybridSearch] Found ${unindexedIds.length} bookmarks without ${activeModel} embeddings. Starting background indexing...`);
      for (let i = 0; i < unindexedIds.length; i++) {
        // Stop paying for vectors the library no longer wants.
        if (this.activeEmbeddingModel() !== activeModel) break;
        const link = this.db.getLinkById(unindexedIds[i], workspaceId);
        if (!link) continue;
        if (await this.indexLink(link, embedder, workspaceId)) {
          count++;
          consecutiveFailures = 0;
        } else if (++consecutiveFailures >= HybridSearchEngine.MAX_CONSECUTIVE_INDEX_FAILURES) {
          // A bad key or an outage would otherwise cost one failed call per
          // bookmark on every run. Stop; the next run starts over.
          console.warn(`[HybridSearch] Stopping background indexing after ${consecutiveFailures} consecutive failures.`);
          break;
        }
        // Non-blocking yield
        if ((i + 1) % 5 === 0) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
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
