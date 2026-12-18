import { GoogleGenAI } from '@google/genai';
import { LOCAL_WORKSPACE_ID, OmniLinkDB, omniDb } from './db';
import { LinkItem } from '../src/types';
import { AiQuotaExceededError, beginAiProviderAttempt, recordAiProviderAttempt } from './aiUsage';

/** Neural embedding model used when a Gemini key is configured. */
export const GEMINI_EMBEDDING_MODEL = 'gemini-embedding-001';
/** Local deterministic fallback used without a key or when the provider fails. */
export const HASH_EMBEDDING_MODEL = 'term-hash-v1';
export const EMBEDDING_DIMENSIONS = 768;
/** Stop calling the provider after this many failures in a row, so an outage is not retried for every bookmark. */
const MAX_CONSECUTIVE_REFRESH_FALLBACKS = 3;

/** A vector together with the model that actually produced it. */
export interface EmbeddingResult {
  vector: number[];
  model: string;
}

export interface EmbeddingStatus {
  total: number;
  /** Bookmarks with a vector from the current model. */
  indexed: number;
  /** Bookmarks with a vector from another model, skipped by semantic search. */
  stale: number;
  /** Bookmarks with no vector at all. */
  unindexed: number;
  percentage: number;
  model: string;
  models: Array<{ model: string; dimensions: number; count: number }>;
}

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

export class HybridSearchEngine {
  private db: OmniLinkDB;
  private isIndexing: boolean = false;

  constructor(db: OmniLinkDB = omniDb) {
    this.db = db;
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

  /**
   * The model new vectors should come from. Stored vectors from any other
   * model are stale: they cannot be compared with this model's query vectors.
   */
  static currentEmbeddingModel(genAi: GoogleGenAI | null): string {
    return genAi ? GEMINI_EMBEDDING_MODEL : HASH_EMBEDDING_MODEL;
  }

  // Generate embedding using Gemini gemini-embedding-001 (768-d MRL)
  async generateEmbedding(text: string, genAi: GoogleGenAI | null): Promise<number[]> {
    return (await this.embed(text, genAi)).vector;
  }

  /**
   * Generate an embedding and report which model produced it. A provider
   * failure falls back to the local hash vector, and the result says so,
   * because the two kinds of vector must never be compared with each other.
   */
  async embed(text: string, genAi: GoogleGenAI | null): Promise<EmbeddingResult> {
    if (!text || !text.trim()) {
      return { vector: new Array(EMBEDDING_DIMENSIONS).fill(0), model: HASH_EMBEDDING_MODEL };
    }

    if (genAi) {
      const attempt = { model: GEMINI_EMBEDDING_MODEL, inputCharacters: text.length };
      const reservationId = beginAiProviderAttempt(attempt);
      let vector: number[] | undefined;
      try {
        type Vector = { values?: number[] };
        const response: { embeddings?: Vector[]; embedding?: Vector } = await genAi.models.embedContent({
          model: attempt.model,
          contents: text,
          config: { outputDimensionality: EMBEDDING_DIMENSIONS },
        });
        const values = response?.embeddings?.[0]?.values ?? response?.embedding?.values;
        if (Array.isArray(values) && values.length > 0) vector = values;
      } catch (err) {
        if (err instanceof AiQuotaExceededError) throw err;
        console.warn('[HybridSearch] Gemini embedding failed, falling back to term hash vector:', err);
      } finally {
        recordAiProviderAttempt({ ...attempt, status: vector ? 'completed' : 'failed', attempt: 1, reservationId });
      }
      if (vector) return { vector, model: GEMINI_EMBEDDING_MODEL };
    }

    // Fallback deterministic pseudo-vector (768-d term frequency hashing) for offline operation
    return { vector: this.generateDeterministicHashVector(text, EMBEDDING_DIMENSIONS), model: HASH_EMBEDDING_MODEL };
  }

  // Deterministic term frequency hashing vector (Offline / No API Key fallback)
  private generateDeterministicHashVector(text: string, dimensions: number = 768): number[] {
    const vec = new Float32Array(dimensions);
    const tokens = text.toLowerCase().split(/[^\w]+/).filter((t) => t.length > 2);

    if (tokens.length === 0) return Array.from(vec);

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      let hash = 0;
      for (let j = 0; j < token.length; j++) {
        hash = (hash << 5) - hash + token.charCodeAt(j);
        hash |= 0;
      }
      const idx = Math.abs(hash) % dimensions;
      const sign = (hash & 1) === 0 ? 1.0 : -1.0;
      vec[idx] += sign * (1.0 / Math.sqrt(tokens.length));
    }

    // Normalize
    let norm = 0;
    for (let i = 0; i < dimensions; i++) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let i = 0; i < dimensions; i++) vec[i] /= norm;
    }

    return Array.from(vec);
  }

  /**
   * Index a single link embedding in the database. Returns the model that
   * produced the stored vector, or null when nothing was stored.
   */
  async indexLink(link: LinkItem, genAi: GoogleGenAI | null, workspaceId: string = LOCAL_WORKSPACE_ID): Promise<string | null> {
    try {
      const text = HybridSearchEngine.formatLinkForEmbedding(link);
      const { vector, model } = await this.embed(text, genAi);
      // Label the vector with the model that actually made it, not the one we
      // asked for: a failed Gemini call yields a hash vector.
      this.db.storeEmbedding(link.id, vector, model, text, workspaceId, link.url);
      return model;
    } catch (err) {
      if (err instanceof AiQuotaExceededError) throw err;
      console.warn(`[HybridSearch] Failed to index link ${link.id}:`, err);
      return null;
    }
  }

  /**
   * Older versions labelled a hash fallback vector as `gemini-embedding-001`
   * whenever a key was configured but the Gemini call failed. Those vectors
   * are exactly reproducible from their stored text, so find them and put the
   * right label on them. Returns how many rows were corrected.
   */
  repairMislabeledHashEmbeddings(workspaceId: string = LOCAL_WORKSPACE_ID): number {
    let repaired = 0;
    for (const row of this.db.getEmbeddingsWithText(workspaceId, HASH_EMBEDDING_MODEL)) {
      if (!row.textChunk || row.vector.length !== EMBEDDING_DIMENSIONS) continue;
      const expected = new Float32Array(this.generateDeterministicHashVector(row.textChunk, EMBEDDING_DIMENSIONS));
      if (HybridSearchEngine.sameVector(row.vector, expected)) {
        this.db.relabelEmbedding(row.linkId, workspaceId, HASH_EMBEDDING_MODEL);
        repaired++;
      }
    }
    if (repaired > 0) {
      console.log(`[HybridSearch] Relabelled ${repaired} fallback vectors that were stored under another model name.`);
    }
    return repaired;
  }

  private static sameVector(a: Float32Array, b: Float32Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  /**
   * Summarise vector coverage for the model searches use now. `stale` counts
   * bookmarks whose vector came from another model: semantic search skips
   * them until they are re-indexed, but keyword search still finds them.
   */
  getEmbeddingStatus(genAi: GoogleGenAI | null, workspaceId: string = LOCAL_WORKSPACE_ID): EmbeddingStatus {
    const model = HybridSearchEngine.currentEmbeddingModel(genAi);
    const total = this.db.count(workspaceId);
    const models = this.db.getEmbeddingModelCounts(workspaceId);
    const embedded = models.reduce((sum, entry) => sum + entry.count, 0);
    const indexed = models
      .filter((entry) => entry.model === model && entry.dimensions === EMBEDDING_DIMENSIONS)
      .reduce((sum, entry) => sum + entry.count, 0);
    return {
      total,
      indexed,
      stale: embedded - indexed,
      unindexed: Math.max(total - embedded, 0),
      percentage: total > 0 ? Math.round((indexed / total) * 100) : 100,
      model: `${model} (${EMBEDDING_DIMENSIONS}-d)`,
      models,
    };
  }

  // Run background indexing for all unindexed bookmarks
  async runBackgroundIndexing(genAi: GoogleGenAI | null, workspaceId: string = LOCAL_WORKSPACE_ID): Promise<{ indexed: number; total: number }> {
    if (this.isIndexing) {
      return { indexed: 0, total: this.db.count(workspaceId) };
    }

    this.isIndexing = true;
    let count = 0;
    try {
      this.repairMislabeledHashEmbeddings(workspaceId);
      // With a provider model active, vectors from any other model (the hash
      // fallback, or a previous provider model) are re-embedded. Without one,
      // only missing vectors are filled: a hash vector never replaces a real one.
      const currentModel = HybridSearchEngine.currentEmbeddingModel(genAi);
      const refreshOtherModels = currentModel !== HASH_EMBEDDING_MODEL;
      const missingIds = this.db.getUnindexedLinkIds(workspaceId);
      const missing = new Set(missingIds);
      const staleIds = refreshOtherModels
        ? this.db.getUnindexedLinkIds(workspaceId, currentModel).filter((id) => !missing.has(id))
        : [];
      console.log(`[HybridSearch] Found ${missingIds.length} bookmarks without vectors and ${staleIds.length} with vectors from another model. Starting background indexing...`);

      let provider = genAi;
      let consecutiveFallbacks = 0;
      for (const id of [...missingIds, ...staleIds]) {
        const isStale = !missing.has(id);
        // After repeated provider failures, keep filling missing vectors with
        // the local fallback, but leave stale ones for the next run.
        if (isStale && !provider) break;
        const link = this.db.getLinkById(id, workspaceId);
        if (!link) continue;

        const storedModel = await this.indexLink(link, provider, workspaceId);
        count++;
        if (provider && storedModel === HASH_EMBEDDING_MODEL) {
          consecutiveFallbacks++;
          if (consecutiveFallbacks >= MAX_CONSECUTIVE_REFRESH_FALLBACKS) {
            console.warn(`[HybridSearch] ${currentModel} kept failing. Remaining vectors will be refreshed on the next run.`);
            provider = null;
          }
        } else {
          consecutiveFallbacks = 0;
        }
        // Non-blocking yield
        if (count % 5 === 0) {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      console.log(`[HybridSearch] Background indexing complete! Indexed ${count} bookmarks.`);
    } catch (err) {
      if (err instanceof AiQuotaExceededError) throw err;
      console.error('[HybridSearch] Error during background indexing:', err);
    } finally {
      this.isIndexing = false;
    }

    return { indexed: count, total: this.db.count(workspaceId) };
  }

  // HYBRID SEARCH: BM25 Lexical (FTS5) + Dense Vector Semantic (gemini-embedding-001) + Reciprocal Rank Fusion (RRF)
  async search(
    query: string,
    genAi: GoogleGenAI | null,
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
      const queryResult = await this.embed(trimmedQuery, genAi);
      queryEmbedding = new Float32Array(queryResult.vector);

      // Only compare with vectors from the same model. Vectors from another
      // model share the dimension but not the space, so their scores are noise.
      const allEmbeddings = this.db.getAllEmbeddings(workspaceId, {
        model: queryResult.model,
        dimensions: queryEmbedding.length,
      });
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
