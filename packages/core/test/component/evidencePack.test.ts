import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { RETRIEVAL_LIMIT } from "../../src/answer/fastPath"
import { EXTRACTED_UNIT_KINDS } from "../../src/ingest/extractContext"
import { memorySecrets } from "../../src/platform/secrets"
import { chunksHolding } from "../../src/store/chunks"
import type { Db } from "../../src/store/index"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"
import { replyText, SMALL_REPLIES } from "./smallReplies"
import { ownConnection, until } from "./support"

// A search whose hits name ENG-101 and state the cap on webhook retries, the kickoff among them.
const QUERY = "ENG-101 webhook retries cap"
const MOST_HITS = 8
// The kickoff's label line once it is read: the owner and the due date it states, which the ticket's record has since replaced.
const KICK_OFF_LABEL = "source: slack · title: #billing-migration, 2026-10-01 09:45 · date: 2026-10-01 · visibility: public"
const KICK_OFF_MARKS = " · superseded: owner of ENG-101 on 2026-10-10, due date of ENG-101 on 2026-11-05"
// The cap's topic as the answer model reads its record: the design document's 5, then the thread's 3 that replaced it.
const DECISION_LABEL = "record of a decision · visibility: public"
const CAP_LINES = [
  "decision (gdrive), written 2026-10-05, replaced on 2026-10-28: Webhook retries are capped at 5",
  "decision (slack), written 2026-10-28, the latest read: Decision: cap webhook retries at 3"
]

type Packed = MethodResult<"dev.packEvidence">

/** A whole core with the small workspace loaded and a key for the scripted OpenAI, which nothing has read for claims. */
async function loadedCore() {
  const secrets = memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" })
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
  const ended = new Set<string>()
  testCore.client.on("answer.done", ({ answerId }) => void ended.add(answerId))
  await testCore.client.subscribe(["answer.done"])
  const { accountId } = await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  return { ...testCore, db: ownConnection(testCore), accountId, ended }
}

type LoadedCore = Awaited<ReturnType<typeof loadedCore>>

/** The key of the unit whose chunks hold an object. */
function unitOf(db: Db, object: { source: string; objectId: string }): string | undefined {
  return chunksHolding(db, object)[0]?.unitKey
}

/** Puts every unit the core lists to the model once, in the listing's order, each answered by the reply written for it. */
async function readEveryUnit({ client, providers, db, accountId }: LoadedCore): Promise<MethodResult<"dev.extractUnit">[]> {
  const { units } = await client.call("dev.listUnits", { accountId })
  const readings: MethodResult<"dev.extractUnit">[] = []
  for (const unit of units) {
    const written = SMALL_REPLIES.find((reply) => unitOf(db, reply) === unitOf(db, unit))
    if (written === undefined) throw new Error("a unit the core lists has no reply written for it")
    providers.openai.extractReply([replyText(written)])
    readings.push(await client.call("dev.extractUnit", { accountId, ...unit }))
  }
  return readings
}

/** Packs the hits of a search of the query, as many as asked for, as the fast path would, or with room for as many excerpts as given. */
async function packed({ client }: LoadedCore, query: string, limit: number, mostExcerpts?: number): Promise<Packed> {
  const { hits, legs } = await client.call("search.query", { query, limit })
  const found = hits.map(({ chunkId, legs: foundBy }) => ({ chunkId, legs: foundBy }))
  return client.call("dev.packEvidence", { hits: found, legs, ...(mostExcerpts === undefined ? {} : { mostExcerpts }) })
}

/** An excerpt as the evidence block holds it: its number, label and marks on a line, then its text. */
function block({ n, label, marks, text }: Packed["excerpts"][number]): string {
  return `[E${n}] ${label}${marks}\n${text}`
}

describe("a loaded workspace whose every unit is read once, in the order the core lists them", () => {
  test("lists each unit the reading reads once, oldest first by its newest version, and the model is asked of each once", async () => {
    const testCore = await loadedCore()
    const { client, db, providers, accountId } = testCore
    const kinds = EXTRACTED_UNIT_KINDS.map(() => "?").join(", ")
    const byAge = db.all<{ unitKey: string }>(
      `SELECT unit_key AS unitKey FROM chunk WHERE ordinal = 0 AND visibility <> 'dm' AND unit_kind IN (${kinds}) ORDER BY ts, unit_key`,
      ...EXTRACTED_UNIT_KINDS
    )

    const { units } = await client.call("dev.listUnits", { accountId })
    const readings = await readEveryUnit(testCore)

    expect(units.map((unit) => unitOf(db, unit))).toEqual(byAge.map(({ unitKey }) => unitKey))
    expect(units).toHaveLength(SMALL_REPLIES.length)
    expect(readings.map(({ outcome }) => outcome)).toEqual(units.map(() => "read"))
    expect(providers.openai.extractRequests).toHaveLength(units.length)
    expect(db.all("SELECT unit_key AS unitKey FROM extraction_run ORDER BY unit_key")).toEqual(
      byAge.map(({ unitKey }) => ({ unitKey })).sort((one, other) => (one.unitKey < other.unitKey ? -1 : 1))
    )
  })

  test("packs a search's hits with the record of the cap's topic and the kickoff marked with what the ticket replaced, asking no model", async () => {
    const testCore = await loadedCore()
    await readEveryUnit(testCore)
    const extractions = testCore.providers.openai.extractRequests.length

    const pack = await packed(testCore, QUERY, MOST_HITS)

    const kickOff = pack.excerpts.find(({ label }) => label === KICK_OFF_LABEL)
    const topic = pack.excerpts.find(({ kind }) => kind === "topic_record")
    expect(kickOff).toMatchObject({ kind: "hit", marks: KICK_OFF_MARKS, cut: false })
    expect(topic).toMatchObject({ label: DECISION_LABEL, marks: "", text: CAP_LINES.join("\n") })
    expect(pack.excerpts.map(({ kind }) => kind)).toEqual(["hit", "hit", "hit", "hit", "hit", "hit", "item_record", "topic_record"])
    expect(pack.excerpts.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    for (const excerpt of pack.excerpts) expect(pack.evidence).toContain(block(excerpt))
    // Six hits and two records fill the eight places: the two hits after them have none.
    expect(pack.dropped.map(({ why }) => why)).toEqual(["no_room", "no_room"])
    expect(testCore.providers.openai.requests).toEqual([])
    expect(testCore.providers.openai.extractRequests).toHaveLength(extractions)
  })

  test("given room for eleven excerpts, packs the same eight hits whole and the three records they bring, and leaves none out", async () => {
    const testCore = await loadedCore()
    await readEveryUnit(testCore)
    const { hits } = await testCore.client.call("search.query", { query: QUERY, limit: MOST_HITS })

    const pack = await packed(testCore, QUERY, MOST_HITS, 11)

    // The two hits the fast path's eight leave out name a third item, whose record joins too.
    expect(pack.excerpts.map(({ kind }) => kind)).toEqual([...hits.map(() => "hit"), "item_record", "topic_record", "item_record"])
    expect(pack.excerpts.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(pack.excerpts.slice(0, MOST_HITS).map(({ chunkId }) => chunkId)).toEqual(hits.map(({ chunkId }) => chunkId))
    expect(pack.excerpts.every(({ cut }) => !cut)).toBe(true)
    expect(pack.excerpts.find(({ label }) => label === KICK_OFF_LABEL)).toMatchObject({ marks: KICK_OFF_MARKS })
    expect(pack.excerpts.find(({ kind }) => kind === "topic_record")).toMatchObject({ label: DECISION_LABEL, text: CAP_LINES.join("\n") })
    expect(pack.dropped).toEqual([])
    for (const excerpt of pack.excerpts) expect(pack.evidence).toContain(block(excerpt))
  })

  test("given room for fewer excerpts than the hits, ends the pack there: the records come only of the hits it holds", async () => {
    const testCore = await loadedCore()
    await readEveryUnit(testCore)

    const pack = await packed(testCore, QUERY, MOST_HITS, 3)

    expect(pack.excerpts.map(({ n }) => n)).toEqual([1, 2, 3])
    expect(pack.dropped.length + pack.excerpts.filter(({ kind }) => kind === "hit").length).toBe(MOST_HITS)
    expect(pack.dropped.every(({ why }) => why === "no_room")).toBe(true)
  })

  test("gives the evidence block the fast path sends its model for the same question, whose search finds the same hits", async () => {
    const testCore = await loadedCore()
    await readEveryUnit(testCore)
    const pack = await packed(testCore, QUERY, RETRIEVAL_LIMIT)
    testCore.providers.openai.reply(["NOT_RECORDED\n"])

    const { answerId } = await testCore.client.call("answer.ask", { question: QUERY })
    await until(testCore, () => testCore.ended.has(answerId))

    const [request] = testCore.providers.openai.requests
    expect(request?.messages[0]?.text).toContain(`\n\n${pack.evidence}\n\nQuestion: ${QUERY}`)
    expect(pack.excerpts.some(({ kind }) => kind === "topic_record")).toBe(true)
    expect(pack.excerpts.some(({ marks }) => marks.startsWith(" · superseded: "))).toBe(true)
  })
})
