/**
 * Text embeddings for finding similar past incidents by meaning rather than shared words.
 * One model, defined here; vectors are compared in code (see TeamAgent.findSimilar).
 */
export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

const MAX_CHARS = 2000;

/** One vector per text, in order. */
export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  const output = await env.AI.run(EMBEDDING_MODEL, {
    text: texts.map((text) => text.slice(0, MAX_CHARS)),
    pooling: "cls",
  });
  const vectors = "data" in output ? output.data : undefined;
  if (!vectors || vectors.length !== texts.length) throw new Error("The embedding model returned no vectors.");
  return vectors;
}

/** Cosine similarity of two vectors, from -1 to 1. */
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}
