import { describe, expect, test } from "vitest"
import { chunkUnit, type Chunk } from "../../src/ingest/chunker"
import type { Unit, UnitKind, UnitPart } from "../../src/ingest/units"
import { KurokoError } from "../../src/platform/errors"
import { seededRandom, type Random } from "../../src/platform/random"
import { at } from "./support"

const HALF_A_CHARACTER = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

function unitOf(kind: UnitKind, texts: string[], title = "#launch: When does the rollout start?"): Unit {
  const parts = texts.map((text, index) => ({ objectId: `object-${index + 1}`, eventSeq: 10 + index, text }))
  return { key: "thread:object-1", kind, source: "slack", title, titleObjectId: null, url: null, visibility: "public", ts: at(5), parts }
}

function texts(chunks: Chunk[]): string[] {
  return chunks.map((chunk) => chunk.text)
}

/** What each span of a chunk covers, in order. */
function covered(chunk: Chunk): string[] {
  return chunk.spans.map((span) => chunk.text.slice(span.start, span.end))
}

describe("chunkUnit", () => {
  test("keeps a short unit in one chunk: its parts joined by a line break, each under its own span", () => {
    const unit = unitOf("thread", ["Maya: Hello", "Theo: Hi"])

    expect(chunkUnit(unit)).toEqual([
      {
        ordinal: 0,
        title: "#launch: When does the rollout start?",
        text: "Maya: Hello\nTheo: Hi",
        spans: [
          { objectId: "object-1", eventSeq: 10, start: 0, end: 11 },
          { objectId: "object-2", eventSeq: 11, start: 12, end: 20 }
        ],
        ts: at(5)
      }
    ])
  })

  test("ends a chunk where the next part would no longer fit, and numbers the chunks in order", () => {
    const unit = unitOf("window", ["a".repeat(10), "b".repeat(10), "c".repeat(10), "d".repeat(10)])

    const exactly = chunkUnit(unit, { maxChars: 21 })
    const oneShort = chunkUnit(unit, { maxChars: 20 })

    expect(texts(exactly)).toEqual([`${"a".repeat(10)}\n${"b".repeat(10)}`, `${"c".repeat(10)}\n${"d".repeat(10)}`])
    expect(exactly.map((chunk) => chunk.ordinal)).toEqual([0, 1])
    expect(exactly[1]?.spans).toEqual([
      { objectId: "object-3", eventSeq: 12, start: 0, end: 10 },
      { objectId: "object-4", eventSeq: 13, start: 11, end: 21 }
    ])
    expect(texts(oneShort)).toEqual(["a".repeat(10), "b".repeat(10), "c".repeat(10), "d".repeat(10)])
  })

  test("fills chunks of 1600 characters unless told otherwise", () => {
    const chunks = chunkUnit(
      unitOf(
        "window",
        Array.from({ length: 100 }, () => "m".repeat(100))
      )
    )

    expect(chunks.map((chunk) => chunk.spans.length)).toEqual([15, 15, 15, 15, 15, 15, 10])
    expect(Math.max(...chunks.map((chunk) => chunk.text.length))).toBe(15 * 100 + 14)
  })

  test("gives every chunk the unit's title and time", () => {
    const chunks = chunkUnit(unitOf("thread", ["one", "two", "three"]), { maxChars: 5 })

    expect(chunks.map((chunk) => [chunk.title, chunk.ts])).toEqual(
      Array.from({ length: 3 }, () => ["#launch: When does the rollout start?", at(5)])
    )
  })

  test("a part with no text is in no chunk beside parts that have some, and a unit with no part has no chunks", () => {
    expect(chunkUnit(unitOf("window", ["", "x", ""]))).toMatchObject([{ text: "x", spans: [{ objectId: "object-2", start: 0, end: 1 }] }])
    expect(chunkUnit(unitOf("window", []))).toEqual([])
  })

  test("a unit whose parts hold no text at all keeps one chunk with no text, so that it can still be found by its title", () => {
    expect(chunkUnit(unitOf("document", [""], "Quarterly pineapple plan"))).toEqual([
      {
        ordinal: 0,
        title: "Quarterly pineapple plan",
        text: "",
        spans: [{ objectId: "object-1", eventSeq: 10, start: 0, end: 0 }],
        ts: at(5)
      }
    ])
    expect(chunkUnit(unitOf("issue", [""], "ENG-7"), { maxChars: 2 })).toMatchObject([{ title: "ENG-7", text: "" }])
  })

  test.each([1, 0, -5, 2.5, Number.NaN])("refuses maxChars = %s", (maxChars) => {
    expect(() => chunkUnit(unitOf("window", ["text"]), { maxChars })).toThrow(KurokoError)
    expect(() => chunkUnit(unitOf("window", ["text"]), { maxChars })).toThrow(`maxChars = ${maxChars} is not an integer of at least 2`)
  })
})

describe("chunkUnit on a part that is too long", () => {
  const PARAGRAPHS = "First paragraph here.\n\nSecond paragraph is here.\n\nThird one."
  const SENTENCES = "One sentence here. Another sentence follows. A third one ends it."

  test("divides it after a paragraph, taking as many paragraphs as fit", () => {
    expect(texts(chunkUnit(unitOf("comment", [PARAGRAPHS]), { maxChars: 55 }))).toEqual([
      "First paragraph here.\n\nSecond paragraph is here.\n\n",
      "Third one."
    ])
    expect(texts(chunkUnit(unitOf("comment", [PARAGRAPHS]), { maxChars: 40 }))).toEqual([
      "First paragraph here.\n\n",
      "Second paragraph is here.\n\nThird one."
    ])
  })

  test("divides a long paragraph after a sentence", () => {
    expect(texts(chunkUnit(unitOf("comment", [SENTENCES]), { maxChars: 50 }))).toEqual([
      "One sentence here. Another sentence follows. ",
      "A third one ends it."
    ])
  })

  test("divides a long sentence after a word, and a long word wherever the room ends", () => {
    expect(texts(chunkUnit(unitOf("comment", ["alpha beta gamma delta epsilon zeta"]), { maxChars: 20 }))).toEqual([
      "alpha beta gamma ",
      "delta epsilon zeta"
    ])
    expect(texts(chunkUnit(unitOf("comment", ["x".repeat(50)]), { maxChars: 20 }))).toEqual([
      "x".repeat(20),
      "x".repeat(20),
      "x".repeat(10)
    ])
  })

  test("passes over a break that would leave most of the room empty for a lesser break further on", () => {
    expect(texts(chunkUnit(unitOf("comment", [`Hi.\n\n${SENTENCES}`]), { maxChars: 50 }))).toEqual([
      "Hi.\n\nOne sentence here. Another sentence follows. ",
      "A third one ends it."
    ])
  })

  test("divides the span with the part: each chunk's span is the piece it holds", () => {
    const chunks = chunkUnit(unitOf("comment", [SENTENCES]), { maxChars: 50 })

    expect(chunks.map((chunk) => chunk.spans)).toEqual([
      [{ objectId: "object-1", eventSeq: 10, start: 0, end: 45 }],
      [{ objectId: "object-1", eventSeq: 10, start: 0, end: 20 }]
    ])
  })

  test("the rest of a divided part starts a chunk of its own, and the part after it may join that chunk", () => {
    const chunks = chunkUnit(unitOf("thread", ["short", SENTENCES, "tail"]), { maxChars: 50 })

    expect(texts(chunks)).toEqual(["short", "One sentence here. Another sentence follows. ", "A third one ends it.\ntail"])
    expect(chunks[2]?.spans).toEqual([
      { objectId: "object-2", eventSeq: 11, start: 0, end: 20 },
      { objectId: "object-3", eventSeq: 12, start: 21, end: 25 }
    ])
  })

  test("never cuts a character that takes two code units in half", () => {
    const chunks = chunkUnit(unitOf("comment", ["🚀".repeat(10)]), { maxChars: 5 })

    expect(texts(chunks)).toEqual(Array.from({ length: 5 }, () => "🚀🚀"))
  })
})

describe("chunkUnit on a document", () => {
  const PLAN = [
    "Intro line.",
    "",
    "# Goals",
    "",
    "We launch in two steps.",
    "",
    "## Step one",
    "",
    "Rotate the keys.",
    "",
    "## Step two ##",
    "",
    "Tell everyone.",
    "",
    "# Risks",
    "",
    "None yet.",
    ""
  ].join("\n")

  test("cuts it at its headings, and titles each chunk with the headings above it", () => {
    const chunks = chunkUnit(unitOf("document", [PLAN], "Launch plan"))

    expect(chunks.map((chunk) => [chunk.title, chunk.text])).toEqual([
      ["Launch plan", "Intro line.\n\n"],
      ["Launch plan › Goals", "# Goals\n\nWe launch in two steps.\n\n"],
      ["Launch plan › Goals › Step one", "## Step one\n\nRotate the keys.\n\n"],
      ["Launch plan › Goals › Step two", "## Step two ##\n\nTell everyone.\n\n"],
      ["Launch plan › Risks", "# Risks\n\nNone yet.\n"]
    ])
    expect(texts(chunks).join("")).toBe(PLAN)
    expect(chunks.map((chunk) => chunk.spans)).toEqual(
      chunks.map((chunk) => [{ objectId: "object-1", eventSeq: 10, start: 0, end: chunk.text.length }])
    )
  })

  test("a heading with nothing under it stays with the section that follows", () => {
    const text = "\n# Launch plan\n\n## Goals\n\nShip it.\n\n## Later\n\n### Much later\nMore.\n"

    expect(chunkUnit(unitOf("document", [text], "Plans")).map((chunk) => [chunk.title, chunk.text])).toEqual([
      ["Plans › Launch plan › Goals", "\n# Launch plan\n\n## Goals\n\nShip it.\n\n"],
      ["Plans › Launch plan › Later › Much later", "## Later\n\n### Much later\nMore.\n"]
    ])
  })

  test("a heading that ends the text is a section alone", () => {
    const chunks = chunkUnit(unitOf("document", ["# Goals\nShip it.\n# Appendix\n"], "Plans"))

    expect(chunks.map((chunk) => [chunk.title, chunk.text])).toEqual([
      ["Plans › Goals", "# Goals\nShip it.\n"],
      ["Plans › Appendix", "# Appendix\n"]
    ])
  })

  test("a line that starts with # inside a code fence is no heading, nor is one without a space after the #", () => {
    const text = "# Setup\n\n```sh\n# install what is needed\nnpm ci\n```\n\n#launch is the channel\n\n# Usage\n\nRun it.\n"

    expect(chunkUnit(unitOf("document", [text], "Guide")).map((chunk) => [chunk.title, chunk.text])).toEqual([
      ["Guide › Setup", "# Setup\n\n```sh\n# install what is needed\nnpm ci\n```\n\n#launch is the channel\n\n"],
      ["Guide › Usage", "# Usage\n\nRun it.\n"]
    ])
  })

  test("a section that is too long is divided like any other part, each piece under the section's title", () => {
    const text = `# Goals\n\n${"We launch in two steps. ".repeat(10)}\n\n# Risks\n\nNone yet.\n`

    const chunks = chunkUnit(unitOf("document", [text], "Launch plan"), { maxChars: 100 })

    expect(chunks.map((chunk) => chunk.title)).toEqual([
      "Launch plan › Goals",
      "Launch plan › Goals",
      "Launch plan › Goals",
      "Launch plan › Risks"
    ])
    expect(texts(chunks).join("")).toBe(text)
    expect(Math.max(...chunks.map((chunk) => chunk.text.length))).toBeLessThanOrEqual(100)
  })

  test.each([
    ["# Title #", "Title"],
    ["#\tTabbed\t##\t", "Tabbed"],
    ["# Spaced   out   ###   ", "Spaced   out"],
    ["# C#", "C#"],
    ["# A # in the middle", "A # in the middle"],
    ["# ##", "##"],
    ["   ###### Deep", "Deep"],
    ["# Ends as Windows ends a line\r", "Ends as Windows ends a line"],
    ["# Ends in a space that does not break\u00a0", "Ends in a space that does not break"]
  ])("reads the heading %j as %j, without the hashes and the blanks that close it", (line, title) => {
    expect(chunkUnit(unitOf("document", [`${line}\nBody.\n`], "Plans")).map((chunk) => chunk.title)).toEqual([`Plans › ${title}`])
  })

  test.each(["#", "# ", "#\t \t", "# \u00a0", "####### Seven", "    # Indented four", "#Tight", "# Broken\rin two"])(
    "does not read %j as a heading",
    (line) => {
      expect(chunkUnit(unitOf("document", [`${line}\nBody.\n`], "Plans")).map((chunk) => chunk.title)).toEqual(["Plans"])
    }
  )

  // A pattern that tries every way to divide the run would take minutes here; the run is read once.
  test.each([
    ["spaces", " ", "Next"],
    ["tabs", "\t", "Next"],
    // Only a space or a tab sets closing hashes apart from the title.
    ["spaces that do not break", "\u00a0", `Next ${"\u00a0".repeat(200_000)}##`]
  ])("reads a heading line that holds a very long run of %s without stalling", (_what, blank, closed) => {
    const run = blank.repeat(200_000)

    const text = `Intro.\n# Notes${run}end\nBody.\n# Next ${run}##${run}\nMore.\n# Last${run}end#\nDone.\n`

    const chunks = chunkUnit(unitOf("document", [text], "Plans"))

    expect([...new Set(chunks.map((chunk) => chunk.title))]).toEqual([
      "Plans",
      `Plans › Notes${run}end`,
      `Plans › ${closed}`,
      `Plans › Last${run}end#`
    ])
  })

  test("only a document is cut at headings", () => {
    expect(chunkUnit(unitOf("comment", ["# Goals\n\nShip it.\n\n# Risks\n\nNone yet."]))).toMatchObject([
      { title: "#launch: When does the rollout start?", text: "# Goals\n\nShip it.\n\n# Risks\n\nNone yet." }
    ])
  })
})

const WORDS = [
  "rollout",
  "keys",
  "Monday",
  "staging",
  "naïve",
  "it",
  "a",
  "résumé",
  "🚀",
  "日本語",
  "x".repeat(37),
  "https://example.test/a/b?c=d"
]
const SEPARATORS = [" ", " ", " ", ". ", "? ", "! ", '." ', "\n", "\n\n", "\n\n\n", " \n \n", "\t", ", ", "\r\n"]
const LINES = ["# Goals", "## Step one", "### Details ###", "```", "#launch", "- an item", "# "]
const KINDS: UnitKind[] = ["thread", "window", "issue", "pull_request", "comment", "document", "meeting"]

function pick<T>(random: Random, items: readonly T[]): T {
  const item = items[random.int(items.length)]
  if (item === undefined) throw new Error("nothing to pick from")
  return item
}

function generatedText(random: Random): string {
  let text = ""
  const tokens = random.int(60)
  for (let i = 0; i < tokens; i++) {
    const kind = random.int(10)
    if (kind === 0) text += `\n${pick(random, LINES)}\n`
    else text += `${pick(random, WORDS)}${pick(random, SEPARATORS)}`
  }
  return text
}

function hasText(unit: Unit): boolean {
  return unit.parts.some((part) => part.text !== "")
}

function generatedUnit(random: Random): Unit {
  const kind = pick(random, KINDS)
  const count = kind === "document" ? 1 : random.int(7)
  const parts: UnitPart[] = Array.from({ length: count }, (_, index) => ({
    objectId: `object-${index}`,
    eventSeq: 100 + index,
    text: generatedText(random)
  }))
  const title = "A made-up unit"
  return { key: "thread:object-0", kind, source: "slack", title, titleObjectId: null, url: null, visibility: "public", ts: at(5), parts }
}

describe("chunkUnit, over generated units", () => {
  const CASES = Array.from({ length: 400 }, (_, index) => {
    const random = seededRandom(1000 + index)
    return { seed: 1000 + index, unit: generatedUnit(random), maxChars: 2 + random.int(index % 2 === 0 ? 40 : 400) }
  })

  test("the generator produces what the properties need: long parts, several parts, headings, empty texts, units with no text", () => {
    const parts = CASES.flatMap(({ unit }) => unit.parts)

    expect(CASES.some(({ unit }) => unit.parts.length > 0 && !hasText(unit))).toBe(true)
    expect(CASES.some(({ unit }) => unit.parts.length === 0)).toBe(true)
    expect(CASES.some(({ unit, maxChars }) => unit.parts.some((part) => part.text.length > 4 * maxChars))).toBe(true)
    expect(CASES.some(({ unit }) => unit.parts.length > 3)).toBe(true)
    expect(CASES.some(({ unit }) => unit.kind === "document" && /^# Goals$/m.test(unit.parts[0]?.text ?? ""))).toBe(true)
    expect(parts.some((part) => part.text === "")).toBe(true)
    expect(parts.some((part) => part.text.includes("🚀"))).toBe(true)
  })

  test("every character of every part lands in exactly one chunk, in order", () => {
    for (const { seed, unit, maxChars } of CASES) {
      const chunks = chunkUnit(unit, { maxChars })
      for (const part of unit.parts) {
        const pieces = chunks.flatMap((chunk) =>
          chunk.spans.filter((span) => span.objectId === part.objectId).map((span) => chunk.text.slice(span.start, span.end))
        )
        expect(pieces.join(""), `seed ${seed}, ${part.objectId}`).toBe(part.text)
      }
    }
  })

  test("a chunk's text is exactly what its spans cover, joined by line breaks: each span really is its part's text there", () => {
    for (const { seed, unit, maxChars } of CASES) {
      for (const chunk of chunkUnit(unit, { maxChars })) {
        expect(covered(chunk).join("\n"), `seed ${seed}, chunk ${chunk.ordinal}`).toBe(chunk.text)
        expect(covered(chunk).every((piece) => piece !== "") || !hasText(unit), `seed ${seed}, chunk ${chunk.ordinal}`).toBe(true)
      }
    }
  })

  test("no chunk is longer than maxChars, and none is empty unless its unit has no text at all, which leaves one", () => {
    for (const { seed, unit, maxChars } of CASES) {
      const chunks = chunkUnit(unit, { maxChars })
      for (const chunk of chunks) {
        expect(chunk.text.length, `seed ${seed}, chunk ${chunk.ordinal}`).toBeLessThanOrEqual(maxChars)
        if (hasText(unit)) expect(chunk.text.length, `seed ${seed}, chunk ${chunk.ordinal}`).toBeGreaterThan(0)
      }
      if (!hasText(unit))
        expect(
          chunks.map((chunk) => chunk.text),
          `seed ${seed}`
        ).toEqual(unit.parts.length === 0 ? [] : [""])
    }
  })

  test("chunks are numbered from 0 in order, and each span names its part's object and event", () => {
    for (const { seed, unit, maxChars } of CASES) {
      const chunks = chunkUnit(unit, { maxChars })
      const events = new Map(unit.parts.map((part) => [part.objectId, part.eventSeq]))

      expect(
        chunks.map((chunk) => chunk.ordinal),
        `seed ${seed}`
      ).toEqual(chunks.map((_, index) => index))
      for (const span of chunks.flatMap((chunk) => chunk.spans)) expect(span.eventSeq, `seed ${seed}`).toBe(events.get(span.objectId))
    }
  })

  test("a chunk holds each object at most once, and never half of a character", () => {
    for (const { seed, unit, maxChars } of CASES) {
      for (const chunk of chunkUnit(unit, { maxChars })) {
        const objects = chunk.spans.map((span) => span.objectId)
        expect(new Set(objects).size, `seed ${seed}, chunk ${chunk.ordinal}`).toBe(objects.length)
        expect(HALF_A_CHARACTER.test(chunk.text), `seed ${seed}, chunk ${chunk.ordinal}`).toBe(false)
      }
    }
  })

  test("a chunk carries its unit's time, and its unit's title, which only a document's headings add to", () => {
    for (const { seed, unit, maxChars } of CASES) {
      for (const chunk of chunkUnit(unit, { maxChars })) {
        expect(chunk.ts, `seed ${seed}`).toBe(unit.ts)
        if (unit.kind === "document") expect(chunk.title.startsWith(unit.title), `seed ${seed}`).toBe(true)
        else expect(chunk.title, `seed ${seed}`).toBe(unit.title)
      }
    }
  })

  test("gives the same chunks for the same unit every time", () => {
    for (const { unit, maxChars } of CASES.slice(0, 40)) expect(chunkUnit(unit, { maxChars })).toEqual(chunkUnit(unit, { maxChars }))
  })
})
