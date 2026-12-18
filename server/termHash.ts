export const TERM_HASH_EMBEDDING_MODEL = 'term-hash-v1';

/**
 * Deterministic term-frequency hashing used as the `term-hash-v1` embedding
 * when no provider is configured. It is keyword matching, not semantic search.
 * Kept separate so the database layer can recognise these vectors too.
 */
export function termHashVector(text: string, dimensions: number = 768): Float32Array {
  const vec = new Float32Array(dimensions);
  const tokens = text.toLowerCase().split(/[^\w]+/).filter((t) => t.length > 2);

  if (tokens.length === 0) return vec;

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

  let norm = 0;
  for (let i = 0; i < dimensions; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < dimensions; i++) vec[i] /= norm;
  }

  return vec;
}
