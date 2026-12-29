import { METHODS, type MethodParams, type MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createRanker } from "../../src/index/ranking"
import { createRetriever } from "../../src/index/retrieval"
import { derivationHandlers } from "../../src/ingest/derive"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { embedBatch } from "../../src/ingest/embed"
import { drain } from "../../src/ingest/jobs"
import { ProviderError } from "../../src/models/types"
import { searchHandlers } from "../../src/server/search"
import { readChunk } from "../../src/store/chunks"
import { codeId, type CodeStore } from "../../src/store/code"
import { openVectorBench, readWith } from "../index/support"
import {
  ACCOUNT,
  append,
  at,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  openBench,
  OTHER_ACCOUNT,
  removal,
  storedChunks,
  type Bench
} from "../ingest/support"
import { errorOf, greetedPeer, KEYWORD_LEGS, modelsOver, type Peer, serveRpc } from "./support"

const NO_SUCH_CHUNK = "no chunk has that id: what it was cut from has changed or gone since the search that found it"

const KICKOFF = message(
  "m-kickoff",
  { text: "The rollout starts on Monday.", createdAt: at(1), url: "https://chat.example.test/launch/m-kickoff" },
  { visibility: "private" }
)
const REPLY = message("m-reply", {
  text: "Monday works for the rollout.",
  createdAt: at(2),
  parentId: "m-kickoff",
  authorName: "Theo Brandt"
})
const TICKET = issue("issue-1", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon.", createdAt: at(3) })

const ALL_LEGS_OK = { exact: "ok", keyword: "ok", vector: "ok" }
const ROLLOUT_NOTE = document("doc-rollout", {
  title: "Launch plan",
  text: "The rollout starts on Monday, and the deploy follows on Tuesday."
})
const LUNCH_NOTE = document("doc-lunch", { title: "Team lunch", text: "Pizza on Friday." })

/** The search methods on a socket, over a store that holds the chunks of these events. It holds no key, so nothing has a vector. */
async function searching(events: Parameters<typeof append>[1]) {
  const bench = openBench()
  append(bench, events)
  await deriveQueued(bench)
  const { models } = modelsOver(bench)
  const { socketPath, logger } = await serveRpc(searchHandlersOver(bench, models))
  return { bench, logger, peer: await greetedPeer(socketPath) }
}

/** The same over a store with the vector extension and an embedding model, in which every chunk of these events has its vector. */
async function searchingByMeaning(events: Parameters<typeof append>[1]) {
  const bench = openVectorBench()
  const { models, providers } = modelsOver(bench, ["openai"])
  append(bench, events)
  await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
  while ((await embedBatch({ ...bench, models })).more);
  const { socketPath, logger } = await serveRpc(searchHandlersOver(bench, models))
  return { bench, logs: [logger, bench.logger], embedder: providers.openai, peer: await greetedPeer(socketPath) }
}

/** The search methods over a store, with the core's fusion and its ranking by notes. */
function searchHandlersOver(
  bench: Bench,
  models: ReturnType<typeof modelsOver>["models"],
  code: Pick<CodeStore, "open"> = { open: () => undefined }
): ReturnType<typeof searchHandlers> {
  return searchHandlers({ db: bench.db, code, retrieve: createRetriever({ ...bench, models }), rank: createRanker({ ...bench, models }) })
}

async function query(peer: Peer, params: MethodParams<"search.query">): Promise<MethodResult<"search.query">> {
  const answer = await peer.request(1, "search.query", params)
  return METHODS["search.query"].result.parse(resultOf(answer))
}

async function open(peer: Peer, chunkId: string): Promise<MethodResult<"search.open">> {
  return METHODS["search.open"].result.parse(resultOf(await peer.request(2, "search.open", { chunkId })))
}

function resultOf(answer: unknown): unknown {
  if (typeof answer !== "object" || answer === null || !("result" in answer))
    throw new Error(`the call was refused: ${JSON.stringify(answer)}`)
  return answer.result
}

/** The id of the one chunk that has this title. */
function chunkIdOf(bench: Bench, title: string): string {
  const rows = bench.db.all<{ id: string }>("SELECT id FROM chunk WHERE title = ?", title)
  const [row] = rows
  if (rows.length !== 1 || row === undefined) throw new Error(`${rows.length} chunks are titled ${title}`)
  return row.id
}

describe("search.query", () => {
  test("answers with each hit's chunk, where it is from, a snippet, its score and the search that found it", async () => {
    const { bench, peer } = await searching([KICKOFF, REPLY, TICKET])

    const result = await query(peer, { query: "when does the rollout start" })

    expect(result).toEqual({
      hits: [
        {
          chunkId: chunkIdOf(bench, "#launch: The rollout starts on Monday."),
          source: "slack",
          unitKind: "thread",
          title: "#launch: The rollout starts on Monday.",
          snippet:
            "Maya Okafor (2026-10-10 09:01): The rollout starts on Monday. Theo Brandt (2026-10-10 09:02): Monday works for the rollout.",
          url: "https://chat.example.test/launch/m-kickoff",
          ts: at(2),
          visibility: "private",
          score: expect.any(Number),
          legs: ["keyword"]
        }
      ],
      legs: KEYWORD_LEGS
    })
    expect(result.hits[0]?.score).toBeGreaterThan(0)
  })

  test("says that search by meaning took no part while nothing has a vector, also when it finds nothing", async () => {
    const { peer } = await searching([KICKOFF])

    expect(await query(peer, { query: "zebra" })).toEqual({ hits: [], legs: KEYWORD_LEGS })
    expect(await query(peer, { query: "what is the" })).toEqual({ hits: [], legs: KEYWORD_LEGS })
  })

  test("names the legs that found each hit, and says that search by meaning took part, once the chunks have their vectors", async () => {
    const { peer } = await searchingByMeaning([ROLLOUT_NOTE, LUNCH_NOTE, TICKET])

    const result = await query(peer, { query: "does the rollout wait for ENG-142, on Monday?" })

    expect(result.legs).toEqual(ALL_LEGS_OK)
    expect(result.hits.map((hit) => [hit.title, ...hit.legs])).toEqual([
      ["ENG-142 Rotate the signing keys", "exact", "keyword", "vector"],
      ["Launch plan", "keyword", "vector"],
      // No word that keyword search looks for is in the lunch note: the stand-in's vectors are made of every word, and it says "on".
      ["Team lunch", "vector"]
    ])
    // The item the key names comes first whatever its score; the rest go by theirs.
    const rest = result.hits.slice(1).map((hit) => hit.score)
    expect(rest).toEqual([...rest].sort((a, b) => b - a))
  })

  test("says that search by meaning could not reach every chunk while one still waits for its vector, and finds by meaning those that have theirs", async () => {
    const { bench, peer } = await searchingByMeaning([LUNCH_NOTE])
    append(bench, [ROLLOUT_NOTE])
    await drain(bench, derivationHandlers({ ...bench, models: modelsOver(bench, ["openai"]).models }), { ignoreDelays: true })

    // Both notes say "on", which is no word keyword search looks for: only the lunch note has its vector.
    const result = await query(peer, { query: "is it on" })

    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "partial" })
    expect(result.hits.map((hit) => [hit.title, ...hit.legs])).toEqual([["Team lunch", "vector"]])
  })

  test("gives a hit that holds no word of the query the start of its text for a snippet, on one line and marked where it is cut", async () => {
    const long = document("doc-long", { title: "Minutes", text: `It is on.\n\n${"Nothing else was said. ".repeat(20)}` })
    const { peer } = await searchingByMeaning([LUNCH_NOTE, long])

    const { hits } = await query(peer, { query: "is it on" })

    expect(Object.fromEntries(hits.map((hit) => [hit.title, hit.snippet]))).toEqual({
      "Team lunch": "Pizza on Friday.",
      Minutes: `It is on. ${"Nothing else was said. ".repeat(7)}Nothing…`
    })
    expect(hits.map((hit) => hit.legs)).toEqual([["vector"], ["vector"]])
  })

  test("searches by the legs it is asked for alone, and says of the others that they took no part", async () => {
    const { peer } = await searchingByMeaning([ROLLOUT_NOTE, LUNCH_NOTE, TICKET])
    const found = async (legs: MethodParams<"search.query">["legs"]) => {
      const result = await query(peer, { query: "rollout ENG-142 on Monday", legs })
      return { legs: result.legs, hits: result.hits.map((hit) => [hit.title, ...hit.legs]).sort() }
    }

    expect(await found(["vector"])).toEqual({
      legs: { exact: "off", keyword: "off", vector: "ok" },
      hits: [
        ["ENG-142 Rotate the signing keys", "vector"],
        ["Launch plan", "vector"],
        ["Team lunch", "vector"]
      ]
    })
    expect(await found(["keyword"])).toEqual({
      legs: { exact: "off", keyword: "ok", vector: "off" },
      hits: [
        ["ENG-142 Rotate the signing keys", "keyword"],
        ["Launch plan", "keyword"]
      ]
    })
    expect(await found(["exact"])).toEqual({
      legs: { exact: "ok", keyword: "off", vector: "off" },
      hits: [["ENG-142 Rotate the signing keys", "exact"]]
    })
    expect((await found(["exact", "keyword", "vector"])).legs).toEqual(ALL_LEGS_OK)
  })

  test("has the embedding of its query metered as asked for, beside the chunks' own, which nobody asked for", async () => {
    const { bench, peer } = await searchingByMeaning([ROLLOUT_NOTE, LUNCH_NOTE])

    await query(peer, { query: "rollout on Monday" })

    expect(bench.db.all("SELECT role, budget FROM model_call ORDER BY rowid")).toEqual([
      { role: "embed", budget: "unprompted" },
      { role: "embed", budget: "asked" }
    ])
  })

  test("still answers by key and by word when the embedding model's provider fails, and says that search by meaning failed", async () => {
    const { peer, embedder, logs } = await searchingByMeaning([ROLLOUT_NOTE, LUNCH_NOTE])
    embedder.embedReply([{ fail: new ProviderError("openai", "bad_request", 400) }])

    const result = await query(peer, { query: "rollout okapi-word on Monday" })

    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "failed" })
    expect(result.hits.map((hit) => [hit.title, ...hit.legs])).toEqual([["Launch plan", "keyword"]])
    for (const log of logs) log.assertNoContent(["rollout", "okapi-word", "Monday", "Launch"])
  })

  test("returns ten hits unless it is asked for another number, best first", async () => {
    const notes = Array.from({ length: 12 }, (_, n) => document(`doc-${n}`, { title: `Note ${n}`, text: "rollout ".repeat(n + 1) }))
    const { peer } = await searching(notes)

    const ten = await query(peer, { query: "rollout" })
    const three = await query(peer, { query: "rollout", limit: 3 })

    expect(ten.hits).toHaveLength(10)
    expect(ten.hits.map((hit) => hit.score)).toEqual(ten.hits.map((hit) => hit.score).sort((a, b) => b - a))
    expect(three.hits).toEqual(ten.hits.slice(0, 3))
    expect((await query(peer, { query: "rollout", limit: 50 })).hits).toHaveLength(12)
  })

  test("ranks as an answer's search does unless it names its legs, which it fuses: a chunk read for nothing it settles goes last", async () => {
    const notes = Array.from({ length: 5 }, (_, n) => document(`doc-${n}`, { title: `Note ${n}`, text: "rollout ".repeat(n + 1) }))
    const { bench, peer } = await searching(notes)
    const chunk = readChunk(bench.db, chunkIdOf(bench, "Note 1"))
    if (chunk === undefined) throw new Error("no chunk is titled Note 1")
    readWith(bench.db, undefined, chunk, [])
    const titles = async (legs?: MethodParams<"search.query">["legs"]): Promise<string[]> => {
      const params = legs === undefined ? { query: "rollout" } : { query: "rollout", legs }
      return (await query(peer, params)).hits.map((hit) => hit.title)
    }

    expect(await titles(["exact", "keyword", "vector"])).toEqual(["Note 4", "Note 3", "Note 2", "Note 1", "Note 0"])
    // The first three of the fusion stand first whatever they settle; behind them, the chunk read for nothing goes last.
    expect(await titles()).toEqual(["Note 4", "Note 3", "Note 2", "Note 0", "Note 1"])
  })

  test("keeps to the sources and the times it is given", async () => {
    const { peer } = await searching([KICKOFF, REPLY, TICKET, document("doc-1", { title: "Rollout plan", createdAt: at(9) })])
    const titles = async (params: Partial<MethodParams<"search.query">>): Promise<string[]> =>
      (await query(peer, { query: "rollout keys", ...params })).hits.map((hit) => hit.title).sort()

    expect(await titles({})).toEqual(["#launch: The rollout starts on Monday.", "ENG-142 Rotate the signing keys", "Rollout plan"])
    expect(await titles({ sources: ["linear", "gdrive"] })).toEqual(["ENG-142 Rotate the signing keys", "Rollout plan"])
    expect(await titles({ since: at(3) })).toEqual(["ENG-142 Rotate the signing keys", "Rollout plan"])
    expect(await titles({ until: at(3) })).toEqual(["#launch: The rollout starts on Monday.", "ENG-142 Rotate the signing keys"])
    expect(await titles({ sources: ["slack"], since: at(3) })).toEqual([])
  })

  test("puts the object a key names first", async () => {
    const loud = document("doc-loud", { title: "Rollout", text: "The rollout, the whole rollout. ENG-142 can wait for the rollout." })
    const { peer } = await searching([TICKET, loud])

    const { hits } = await query(peer, { query: "rollout eng-142" })

    expect(hits.map((hit) => [hit.title, ...hit.legs])).toEqual([
      ["ENG-142 Rotate the signing keys", "exact", "keyword"],
      ["Rollout", "keyword"]
    ])
  })

  test("gives each hit the snippet of its own chunk", async () => {
    const { peer } = await searching([
      document("doc-a", { title: "Monday", text: "The rollout starts on Monday." }),
      document("doc-b", { title: "Friday", text: "Nobody mentioned a rollout on Friday." })
    ])

    const { hits } = await query(peer, { query: "rollout" })

    expect(Object.fromEntries(hits.map((hit) => [hit.title, hit.snippet]))).toEqual({
      Monday: "The rollout starts on Monday.",
      Friday: "Nobody mentioned a rollout on Friday."
    })
  })

  test("finds a document that holds no text by its title, and opens it as one span of nothing", async () => {
    const { peer } = await searching([document("doc-empty", { title: "Quarterly pineapple plan", text: "" })])

    const { hits } = await query(peer, { query: "pineapple" })

    expect(hits).toMatchObject([{ title: "Quarterly pineapple plan", snippet: "", unitKind: "document" }])
    expect(await open(peer, hits[0]?.chunkId ?? "")).toMatchObject({
      text: "",
      spans: [{ objectId: "doc-empty", start: 0, end: 0, current: true }]
    })
  })

  test("writes nothing of the query or of what it found to the log", async () => {
    const { peer, logger } = await searching([KICKOFF, TICKET])

    await query(peer, { query: "rollout okapi-word" })

    logger.assertNoContent(["rollout", "okapi-word", "Monday", "launch"])
  })
})

describe("search.open", () => {
  test("answers with the chunk's whole text and where it is from, and a span for each object in it", async () => {
    const { bench, peer } = await searching([KICKOFF, REPLY])
    const first = "Maya Okafor (2026-10-10 09:01): The rollout starts on Monday."
    const second = "Theo Brandt (2026-10-10 09:02): Monday works for the rollout."

    const opened = await open(peer, chunkIdOf(bench, "#launch: The rollout starts on Monday."))

    expect(opened).toEqual({
      text: `${first}\n${second}`,
      title: "#launch: The rollout starts on Monday.",
      url: "https://chat.example.test/launch/m-kickoff",
      source: "slack",
      ts: at(2),
      visibility: "private",
      spans: [
        { objectId: "m-kickoff", start: 0, end: first.length, current: true },
        { objectId: "m-reply", start: first.length + 1, end: first.length + 1 + second.length, current: true }
      ]
    })
    expect(opened.spans.map((span) => opened.text.slice(span.start, span.end))).toEqual([first, second])
  })

  test("opens what search.query found, by the id its hit carries", async () => {
    const { peer } = await searching([KICKOFF, REPLY, TICKET])
    const [hit] = (await query(peer, { query: "signing keys" })).hits

    const opened = await open(peer, hit?.chunkId ?? "")

    expect(opened).toMatchObject({ title: hit?.title, source: "linear", url: "https://tracker.example.test/issue/issue-1" })
    expect(opened.text).toContain("They expire soon.")
  })

  test("marks a span as no longer current once a newer version of its object has arrived, until the chunk is cut again", async () => {
    const { bench, peer } = await searching([KICKOFF, REPLY])
    const chunkId = chunkIdOf(bench, "#launch: The rollout starts on Monday.")
    const current = async (): Promise<boolean[]> => (await open(peer, chunkId)).spans.map((span) => span.current)

    append(bench, [message("m-reply", { text: "Tuesday, then.", createdAt: at(2), parentId: "m-kickoff" }, { occurredAt: at(4) })])
    const beforeDerivation = await current()
    await deriveQueued(bench)

    expect(beforeDerivation).toEqual([true, false])
    expect(await current()).toEqual([true, true])
    expect((await open(peer, chunkId)).text).toContain("Tuesday, then.")
  })

  test("calls a span current again once its chunk is cut again, also when the newer version says what the one before it said", async () => {
    const { bench, peer } = await searching([KICKOFF, REPLY])
    const chunkId = chunkIdOf(bench, "#launch: The rollout starts on Monday.")
    const current = async (): Promise<boolean[]> => (await open(peer, chunkId)).spans.map((span) => span.current)

    // The first message again, word for word, under a version that is older than the reply: the thread's time does not move.
    append(bench, [{ ...KICKOFF, sourceVersion: `${KICKOFF.sourceVersion}-seen-again` }])
    const beforeDerivation = await current()
    await deriveQueued(bench)

    expect(beforeDerivation).toEqual([false, true])
    expect(await current()).toEqual([true, true])
  })

  test("marks no span for a version older than its object's newest, and opens the chunk no more once an object it was cut from is deleted", async () => {
    const { bench, peer } = await searching([KICKOFF, REPLY])
    const chunkId = chunkIdOf(bench, "#launch: The rollout starts on Monday.")

    append(bench, [message("m-kickoff", { text: "An earlier draft.", createdAt: at(1) }, { occurredAt: at(0) })])
    const afterAnOlderVersion = (await open(peer, chunkId)).spans.map((span) => span.current)
    const found = (await query(peer, { query: "rollout on monday" })).hits.map((hit) => hit.chunkId)
    append(bench, [removal("tombstone", REPLY, at(5))])

    expect(afterAnOlderVersion).toEqual([true, true])
    expect(found).toEqual([chunkId])
    // The chunk went as the deletion was stored, with no cut run: what else it held is not shown either until its unit is cut again.
    expect(await peer.request(2, "search.open", { chunkId })).toEqual(errorOf(2, "not_found", NO_SUCH_CHUNK))
    expect((await query(peer, { query: "rollout on monday" })).hits).toEqual([])
  })

  test("answers not_found for an id no chunk has, and for a chunk its unit no longer has", async () => {
    const { bench, peer } = await searching([KICKOFF, TICKET])
    const chunkId = chunkIdOf(bench, "ENG-142 Rotate the signing keys")

    expect(await peer.request(1, "search.open", { chunkId: "wombat-value" })).toEqual(errorOf(1, "not_found", NO_SUCH_CHUNK))
    append(bench, [removal("tombstone", TICKET, at(5))])
    await deriveQueued(bench)

    expect(await peer.request(2, "search.open", { chunkId })).toEqual(errorOf(2, "not_found", NO_SUCH_CHUNK))
    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(["#launch, 2026-10-10 09:00"])
  })

  test("answers not_found for a chunk of an account that is being removed, and search.query finds nothing of that account", async () => {
    const { bench, peer } = await searching([KICKOFF, TICKET])
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [TICKET], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    const chunkId = chunkIdOf(bench, "#launch, 2026-10-10 09:00")
    const before = { opened: (await open(peer, chunkId)).text, found: (await query(peer, { query: "rollout signing keys" })).hits.length }

    disconnectAccount(bench, ACCOUNT)

    expect(before).toEqual({ opened: "Maya Okafor (2026-10-10 09:01): The rollout starts on Monday.", found: 3 })
    expect(await peer.request(2, "search.open", { chunkId })).toEqual(errorOf(2, "not_found", NO_SUCH_CHUNK))
    expect((await query(peer, { query: "rollout signing keys" })).hits.map((hit) => hit.title)).toEqual(["ENG-142 Rotate the signing keys"])
    expect(storedChunks(bench.db)).toHaveLength(3)
  })

  test("opens the lines of code an answer cites, as the copy holds them, and answers not_found once their file has changed", async () => {
    const bench = openBench()
    const lines = { accountId: ACCOUNT, repositoryId: "7001", blob: "a".repeat(40), from: 4, to: 5 }
    const held = {
      title: "src/limits.ts:4-5",
      url: "https://github.example/tallybrook/ledger-service/blob/main/src/limits.ts#L4-L5",
      text: "export const LIMIT = 3\nexport const PAUSE_MS = 250",
      visibility: "private" as const
    }
    const code: Pick<CodeStore, "open"> = {
      open: (asked) => (codeId(asked) === codeId(lines) ? { ...held, committedAt: "2026-10-09T08:00:00.000Z" } : undefined)
    }
    const { socketPath } = await serveRpc(searchHandlersOver(bench, modelsOver(bench).models, code))
    const peer = await greetedPeer(socketPath)

    expect(await open(peer, codeId(lines))).toEqual({ ...held, source: "github", ts: "2026-10-09T08:00:00.000Z", spans: [] })
    expect(await peer.request(2, "search.open", { chunkId: codeId({ ...lines, blob: "b".repeat(40) }) })).toEqual(
      errorOf(2, "not_found", "no code has that id: its file has changed or gone since it was cited")
    )
  })

  test("writes nothing of the chunk to the log", async () => {
    const { bench, peer, logger } = await searching([KICKOFF])

    await open(peer, chunkIdOf(bench, "#launch, 2026-10-10 09:00"))
    await peer.request(3, "search.open", { chunkId: "okapi-word" })

    logger.assertNoContent(["rollout", "Monday", "okapi-word", "launch"])
  })
})
