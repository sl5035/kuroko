import { describe, expect, test } from "vitest"
import { HashEmbedder, hashEmbedding } from "../../src/testing/index"

function lengthOf(vector: Float32Array): number {
  return Math.hypot(...vector)
}

/** How alike two unit vectors are: 1 for the same direction, 0 for nothing in common. */
function alike(first: Float32Array, second: Float32Array): number {
  return first.reduce((sum, value, index) => sum + value * (second[index] ?? 0), 0)
}

describe("hashEmbedding", () => {
  test.each([8, 64, 512, 1_536])("gives a vector of the %i numbers asked for, of unit length", (dimensions) => {
    const vector = hashEmbedding("The billing migration is due on the 21st of November.", dimensions)

    expect(vector).toBeInstanceOf(Float32Array)
    expect(vector).toHaveLength(dimensions)
    expect(lengthOf(vector)).toBeCloseTo(1, 6)
  })

  test("gives the same text the same vector every time", () => {
    const text = "Theo Brandt owns the billing migration now."

    expect(hashEmbedding(text, 256)).toEqual(hashEmbedding(text, 256))
    expect([...hashEmbedding("rollout", 8)]).toEqual([...hashEmbedding("rollout", 8)])
  })

  test("puts a single word wholly at one position, which is the same wherever the word stands", () => {
    const alone = hashEmbedding("rollout", 64)
    const position = alone.indexOf(1)

    expect([...alone].filter((weight) => weight !== 0)).toEqual([1])
    expect(hashEmbedding("the rollout starts on monday", 64)[position]).toBeGreaterThan(0)
    expect(hashEmbedding("monday starts the rollout on", 64)[position]).toBeGreaterThan(0)
  })

  test("puts texts that share words nearer each other than texts that share none", () => {
    const question = hashEmbedding("Who owns the billing migration?", 512)
    const answer = hashEmbedding("Theo Brandt owns the billing migration since October.", 512)
    const unrelated = hashEmbedding("Webhook retries are capped at three attempts.", 512)

    expect(alike(question, answer)).toBeGreaterThan(0.5)
    expect(alike(question, unrelated)).toBeLessThan(0.1)
    expect(alike(question, question)).toBeCloseTo(1, 6)
  })

  test("puts a text nearer the more of its words another shares", () => {
    const text = hashEmbedding("quokka wombat numbat bilby", 512)

    const shared = ["quokka", "quokka wombat", "quokka wombat numbat", "quokka wombat numbat bilby"].map((words) => {
      return alike(text, hashEmbedding(`${words} potoroo`, 512))
    })

    expect(shared).toEqual([...shared].sort((a, b) => a - b))
    expect(new Set(shared).size).toBe(4)
  })

  test("takes words without regard to their case, their order or what stands between them", () => {
    const plain = hashEmbedding("rollout starts monday", 128)

    expect(hashEmbedding("Rollout STARTS Monday", 128)).toEqual(plain)
    expect(hashEmbedding("Monday: starts, rollout!", 128)).toEqual(plain)
    expect(hashEmbedding("  rollout\n\tstarts — monday…", 128)).toEqual(plain)
  })

  test("keeps the digits of a number and the letters of any script as words", () => {
    expect(alike(hashEmbedding("retries capped at 3", 512), hashEmbedding("3", 512))).toBeGreaterThan(0)
    expect(alike(hashEmbedding("café Zürich", 512), hashEmbedding("CAFÉ", 512))).toBeGreaterThan(0)
    expect(alike(hashEmbedding("retries capped at 3", 512), hashEmbedding("5", 512))).toBe(0)
  })

  test("weights a word that is said again more, and less than once more for each time it is said", () => {
    const once = hashEmbedding("rollout monday", 64)
    const thrice = hashEmbedding("rollout rollout rollout monday", 64)
    const rollout = hashEmbedding("rollout", 64).indexOf(1)
    const monday = hashEmbedding("monday", 64).indexOf(1)

    expect((once[rollout] ?? 0) / (once[monday] ?? 0)).toBeCloseTo(1, 6)
    expect((thrice[rollout] ?? 0) / (thrice[monday] ?? 0)).toBeCloseTo(1 + Math.log(3), 5)
    expect(lengthOf(thrice)).toBeCloseTo(1, 6)
  })

  test("gives a text with no word in it a vector of unit length too, the same for every such text", () => {
    const empty = hashEmbedding("", 64)

    expect(lengthOf(empty)).toBe(1)
    expect(hashEmbedding("   ", 64)).toEqual(empty)
    expect(hashEmbedding("?!… —", 64)).toEqual(empty)
  })
})

describe("HashEmbedder", () => {
  test("is named OpenAI's unless it is given another provider's name", () => {
    expect(new HashEmbedder().name).toBe("openai")
    expect(new HashEmbedder("anthropic").name).toBe("anthropic")
  })

  test("gives one vector for each text, in order, of the length the request asks for", async () => {
    const texts = ["The rollout starts on Monday.", "Theo owns billing.", ""]

    const { vectors } = await new HashEmbedder().embed({ model: "made-up-numbat-embedding", dimensions: 32, texts, purpose: "document" })

    expect(vectors).toEqual(texts.map((text) => hashEmbedding(text, 32)))
    expect(vectors.map((vector) => vector.length)).toEqual([32, 32, 32])
  })

  test("counts every word as a token, and a text with no word as one", async () => {
    const embedder = new HashEmbedder()
    const request = { model: "made-up-numbat-embedding", dimensions: 8, purpose: "document" } as const

    expect(await embedder.embed({ ...request, texts: ["The rollout starts on Monday.", "Theo owns billing."] })).toMatchObject({
      inputTokens: 8
    })
    expect(await embedder.embed({ ...request, texts: ["", "…"] })).toMatchObject({ inputTokens: 2 })
    expect(await embedder.embed({ ...request, texts: [] })).toEqual({ vectors: [], inputTokens: 0 })
  })

  test("embeds a question as it embeds a stored text, whatever model it is asked for", async () => {
    const embedder = new HashEmbedder()
    const request = { dimensions: 16, texts: ["Who owns billing?"] }

    const stored = await embedder.embed({ ...request, model: "made-up-numbat-embedding", purpose: "document" })
    const asked = await embedder.embed({ ...request, model: "made-up-other-embedding", purpose: "query" })

    expect(asked).toEqual(stored)
  })
})
