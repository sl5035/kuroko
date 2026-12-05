import { createHash } from "node:crypto"
import type { EmbeddingProvider, EmbedRequest, ProviderName } from "../models/types"

const WORD = /[\p{L}\p{N}]+/gu

/**
 * The vector of a text, made without a model: each word adds to the one position its hash names, more the oftener it occurs,
 * and the whole is scaled to unit length. Texts that share words lie near each other, and a text always gets the same vector.
 */
export function hashEmbedding(text: string, dimensions: number): Float32Array {
  const counts = new Map<string, number>()
  for (const word of wordsOf(text)) counts.set(word, (counts.get(word) ?? 0) + 1)
  const vector = new Float32Array(dimensions)
  for (const [word, count] of counts) {
    const position = createHash("sha256").update(word).digest().readUInt32BE(0) % dimensions
    // A word said ten times is not ten times what the text is about.
    vector[position] = (vector[position] ?? 0) + 1 + Math.log(count)
  }
  const length = Math.hypot(...vector)
  return vector.map((weight) => weight / length)
}

/** An embedding provider that needs no model and no network: it gives every text the vector `hashEmbedding` makes of it. */
export class HashEmbedder implements EmbeddingProvider {
  constructor(readonly name: ProviderName = "openai") {}

  /** Counts every word as one token. */
  embed({ texts, dimensions }: EmbedRequest): Promise<{ vectors: Float32Array[]; inputTokens: number }> {
    const inputTokens = texts.reduce((words, text) => words + wordsOf(text).length, 0)
    return Promise.resolve({ vectors: texts.map((text) => hashEmbedding(text, dimensions)), inputTokens })
  }
}

/** A text's words in lower case. One with no word in it counts as a single empty word, so that its vector has unit length too. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [""]
}
