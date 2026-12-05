import { METHODS, type MethodParams, type MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { searchHandlers } from "../../src/server/search"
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
import { errorOf, greetedPeer, type Peer, serveRpc } from "./support"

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

/** The search methods on a socket, over a store that holds the chunks of these events. */
async function searching(events: Parameters<typeof append>[1]) {
  const bench = openBench()
  append(bench, events)
  await deriveQueued(bench)
  const { socketPath, logger } = await serveRpc(searchHandlers(bench))
  return { bench, logger, peer: await greetedPeer(socketPath) }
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
      vectorSearch: "off"
    })
    expect(result.hits[0]?.score).toBeGreaterThan(0)
  })

  test("says that vector search is off, also when it finds nothing", async () => {
    const { peer } = await searching([KICKOFF])

    expect(await query(peer, { query: "zebra" })).toEqual({ hits: [], vectorSearch: "off" })
    expect(await query(peer, { query: "what is the" })).toEqual({ hits: [], vectorSearch: "off" })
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

    expect(hits.map((hit) => hit.title)).toEqual(["ENG-142 Rotate the signing keys", "Rollout"])
    expect(hits[0]?.score).toBeLessThan(hits[1]?.score ?? 0)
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

  test("marks a span as no longer current once its object is deleted, and no version older than the newest changes that", async () => {
    const { bench, peer } = await searching([KICKOFF, REPLY])
    const chunkId = chunkIdOf(bench, "#launch: The rollout starts on Monday.")

    append(bench, [message("m-kickoff", { text: "An earlier draft.", createdAt: at(1) }, { occurredAt: at(0) })])
    const afterAnOlderVersion = (await open(peer, chunkId)).spans.map((span) => span.current)
    append(bench, [removal("tombstone", REPLY, at(5))])

    expect(afterAnOlderVersion).toEqual([true, true])
    expect((await open(peer, chunkId)).spans.map((span) => span.current)).toEqual([true, false])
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

  test("writes nothing of the chunk to the log", async () => {
    const { bench, peer, logger } = await searching([KICKOFF])

    await open(peer, chunkIdOf(bench, "#launch, 2026-10-10 09:00"))
    await peer.request(3, "search.open", { chunkId: "okapi-word" })

    logger.assertNoContent(["rollout", "Monday", "okapi-word", "launch"])
  })
})
