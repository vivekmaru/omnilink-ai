import type { AiEmbedder } from '../server/ai/providers';

/** An embedder for tests. A batch calls `embed` once per text unless `embedMany` is given. */
export function fakeEmbedder(
  profile: string,
  embed: (text: string) => Promise<number[]>,
  embedMany: AiEmbedder['embedMany'] = (texts) => Promise.all(texts.map((text) => embed(text))),
): AiEmbedder {
  return { profile, model: profile.split(':').pop()!, embed, embedMany };
}
