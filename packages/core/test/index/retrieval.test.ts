import { describe, expect, test } from "vitest"
import { createRetriever, searchDepths } from "../../src/index/retrieval"
import type { Retrieval, RetrievedChunk } from "../../src/index/types"
import { derivationHandlers, deriveUnit } from "../../src/ingest/derive"
import { embedBatch } from "../../src/ingest/embed"
import { drain } from "../../src/ingest/jobs"
import { ProviderError } from "../../src/models/types"
import { eventLoopTurn as turnOfTheClock } from "../../src/platform/clock"
import { readChunk } from "../../src/store/chunks"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, at, document, issue, message, removal, START, TurnCountingClock, type Bench } from "../ingest/support"
import { eventLoopTurn } from "../server/support"
import { openVectorBench, WordModels, wordVector } from "./support"

type Events = Parameters<typeof append>[1]

const KEYS = note("doc-keys", "Signing keys", "We rotate them every quarter.")
const ROLLOUT = note("doc-rollout", "Launch plan", "The rollout starts on Monday, and the deploy follows on Tuesday.")
const LUNCH = note("doc-lunch", "Team lunch", "Pizza on Friday.")
const TICKET = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon." })

/** A made-up document of one chunk, titled and worded as given, dated so many minutes after the start. */
function note(objectId: string, title: string, text: string, minutes = 0) {
  return document(objectId, { title, text }, { occurredAt: at(minutes) })
}

/** A clock on which each coming reading of the time that only moves forward first jumps ahead by the next of `jumps`. */
class JumpingClock extends FakeClock {
  readonly jumps: number[] = []

  override monotonic(): number {
    this.advance(this.jumps.shift() ?? 0)
    return super.monotonic()
  }
}

/** A clock on which each turn of the event loop takes `turnMs`, as it does when other work has its turn. */
class SlowTurnClock extends FakeClock {
  turnMs = 0

  override turn(): Promise<void> {
    this.advance(this.turnMs)
    return super.turn()
  }
}

/** A bench whose store holds the chunks of these events, each with its vector, and a search over them that logs to `logger`. */
async function searching(events: Events, options: { clock?: FakeClock } = {}) {
  const bench = openVectorBench({ clock: options.clock })
  const models = new WordModels()
  append(bench, events)
  await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
  while ((await embedBatch({ ...bench, models })).more);
  models.calls.length = 0
  const logger = new MemoryLogger()
  return { bench, models, logger, retrieve: createRetriever({ ...bench, models, logger }) }
}

function titleOf(bench: Bench, hit: RetrievedChunk): string {
  return readChunk(bench.db, hit.chunkId)?.title ?? "(no chunk)"
}

/** The titles of the chunks a search found, best first, each with the legs that found it. */
function found(bench: Bench, { hits }: Retrieval): [title: string, ...legs: string[]][] {
  return hits.map((hit) => [titleOf(bench, hit), ...hit.legs])
}

/** A promise and the function that settles it, for a provider the test holds back. */
function gate(): { opened: Promise<void>; open(): void } {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open: () => open() }
}

/** Whether a promise has settled by the time the event loop has had a turn. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false
  void promise.then(
    () => (done = true),
    () => (done = true)
  )
  await eventLoopTurn()
  return done
}

/**
 * Lets a search that was just asked for get as far as waiting for the question's vector: its request has left, and its
 * other legs are done. It takes the two turns the search takes, the way a clock takes them, each behind the search's own.
 */
async function untilItWaitsForTheVector(): Promise<void> {
  await turnOfTheClock()
  await turnOfTheClock()
}

describe("a search", () => {
  test("fuses what keyword search and search by meaning find, best first, and names the legs that found each hit", async () => {
    const { bench, models, retrieve } = await searching([KEYS, ROLLOUT, LUNCH])

    const result = await retrieve({ query: "when does the rollout start on monday", limit: 10 })

    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "ok" })
    // Keyword search leaves out the words a question is built with; search by meaning takes every word, and "on" is in two notes.
    expect(found(bench, result)).toEqual([
      ["Launch plan", "keyword", "vector"],
      ["Team lunch", "vector"],
      ["Signing keys", "vector"]
    ])
    expect(result.hits[0]).toEqual({
      chunkId: expect.stringMatching(/^[0-9a-f]{64}$/),
      chunkRowid: expect.any(Number),
      score: 1 / 61 + 1 / 61,
      legs: ["keyword", "vector"]
    })
    expect(result.hits.map((hit) => hit.score)).toEqual([2 / 61, 1 / 62, 1 / 63])
    expect(models.calls).toEqual([{ texts: ["when does the rollout start on monday"], purpose: "query", signal: expect.any(AbortSignal) }])
  })

  test("finds by its vector what keyword search has no word to look for", async () => {
    const { bench, retrieve } = await searching([KEYS, ROLLOUT, LUNCH])

    // Keyword search leaves out all three words; the stand-in's vectors are made of every word, and two notes say "on".
    const result = await retrieve({ query: "is it on", limit: 10 })

    const titles = found(bench, result).map(([title]) => title)
    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "ok" })
    expect(result.hits.map((hit) => hit.legs)).toEqual([["vector"], ["vector"], ["vector"]])
    expect([titles.slice(0, 2).sort(), titles[2]]).toEqual([["Launch plan", "Team lunch"], "Signing keys"])
  })

  test("returns no more hits than the limit, though each leg brings more to the fusion", async () => {
    const { bench, retrieve } = await searching([KEYS, ROLLOUT, LUNCH])

    const all = await retrieve({ query: "rollout on monday", limit: 10 })
    const two = await retrieve({ query: "rollout on monday", limit: 2 })

    expect(all.hits).toHaveLength(3)
    expect(found(bench, two)).toEqual(found(bench, all).slice(0, 2))
  })

  test("brings each leg's first fifty hits to the fusion when fewer are asked for, and not its fifty-first", async () => {
    // By word, 49 notes that say it often stand first, then the note that is nearest by meaning, then the next nearest.
    const often = Array.from({ length: 49 }, (_, n) => note(`doc-often-${n}`, "Rollout", "Rollout rollout."))
    const fiftieth = note("doc-fiftieth", "When", "Was the rollout.")
    const fiftyFirst = note("doc-fifty-first", "When", "Was the rollout, was the.")
    // By meaning, 48 notes of the question's other words follow those two: none of the 49 is among the fifty nearest.
    const near = Array.from({ length: 48 }, (_, n) => note(`doc-near-${n}`, "When", "Was the."))
    const { bench, retrieve } = await searching([...often, fiftieth, fiftyFirst, ...near])

    const result = await retrieve({ query: "when was the rollout", limit: 2 })

    // The fiftieth by word counts as found by both legs, and so comes first. The fifty-first counts as found by meaning
    // alone, where it is second, and stands below the first by word.
    expect(result.hits.map((hit) => [readChunk(bench.db, hit.chunkId)?.text, ...hit.legs])).toEqual([
      ["Was the rollout.", "keyword", "vector"],
      ["Rollout rollout.", "keyword"]
    ])
    expect(result.hits.map((hit) => hit.score)).toEqual([1 / 110 + 1 / 61, 1 / 61])
  })

  test("applies the filters to every leg", async () => {
    const chat = message("m-rollout", { text: "The rollout is on Monday.", createdAt: at(10) })
    const ticket = issue("issue-7", { key: "ENG-7", title: "Rollout checklist", text: "Everything the rollout needs.", createdAt: at(20) })
    const { bench, retrieve } = await searching([chat, ticket, note("doc-plan", "Rollout plan", "How the rollout goes.", 30)])
    const titles = async (filters: Parameters<typeof retrieve>[0]["filters"]): Promise<string[]> =>
      found(bench, await retrieve({ query: "rollout ENG-7", limit: 10, filters })).map(([title]) => title)

    expect(await titles(undefined)).toEqual(["ENG-7 Rollout checklist", "Rollout plan", "#launch, 2026-10-10 09:00"])
    expect(await titles({ sources: ["gdrive", "slack"] })).toEqual(["Rollout plan", "#launch, 2026-10-10 09:00"])
    expect(await titles({ since: at(20, 1) })).toEqual(["Rollout plan"])
    expect(await titles({ until: at(19, 59) })).toEqual(["#launch, 2026-10-10 09:00"])
    expect(await titles({ sources: ["linear"], since: at(20), until: at(20) })).toEqual(["ENG-7 Rollout checklist"])
    expect(await titles({ sources: [] })).toEqual([])
  })
})

describe("how far a search looks", () => {
  test("is fifty hits to a leg and a hundred chunks through the first pass by meaning, and more only when more hits are asked for", () => {
    expect([1, 10, 50, 51, 3_000].map(searchDepths)).toEqual([
      { perLeg: 50, firstPass: 100 },
      { perLeg: 50, firstPass: 100 },
      { perLeg: 50, firstPass: 100 },
      { perLeg: 51, firstPass: 102 },
      // The vector extension gives no more rows in one search.
      { perLeg: 3_000, firstPass: 4_096 }
    ])
  })
})

describe("a search that is asked for some of its legs", () => {
  test("searches by those alone, and says of every other leg that it took no part", async () => {
    const { bench, retrieve } = await searching([ROLLOUT, TICKET, LUNCH])
    const found = async (legs: Parameters<typeof retrieve>[0]["legs"]) => {
      const result = await retrieve({ query: "rollout ENG-142 on monday", limit: 10, legs })
      return { legs: result.legs, hits: result.hits.map((hit) => [titleOf(bench, hit), ...hit.legs]).sort() }
    }

    expect(await found(["exact"])).toEqual({
      legs: { exact: "ok", keyword: "off", vector: "off" },
      hits: [["ENG-142 Rotate the signing keys", "exact"]]
    })
    expect(await found(["keyword"])).toEqual({
      legs: { exact: "off", keyword: "ok", vector: "off" },
      hits: [
        ["ENG-142 Rotate the signing keys", "keyword"],
        ["Launch plan", "keyword"]
      ]
    })
    expect(await found(["vector"])).toEqual({
      legs: { exact: "off", keyword: "off", vector: "ok" },
      hits: [
        ["ENG-142 Rotate the signing keys", "vector"],
        ["Launch plan", "vector"],
        ["Team lunch", "vector"]
      ]
    })
    expect((await found(["exact", "keyword", "vector"])).legs).toEqual({ exact: "ok", keyword: "ok", vector: "ok" })
    expect(await found([])).toEqual({ legs: { exact: "off", keyword: "off", vector: "off" }, hits: [] })
  })

  test("asks no provider for the question's vector unless search by meaning is one of them", async () => {
    const { models, retrieve } = await searching([ROLLOUT, LUNCH])

    await retrieve({ query: "rollout on monday", limit: 10, legs: ["exact", "keyword"] })
    const withoutMeaning = models.calls.length
    await retrieve({ query: "rollout on monday", limit: 10, legs: ["vector"] })

    expect([withoutMeaning, models.calls.length]).toEqual([0, 1])
  })

  test("puts a hit that search by meaning found alone in the order of its vectors, with no leg beside it to change that", async () => {
    const { bench, retrieve } = await searching([KEYS, ROLLOUT, LUNCH])

    const result = await retrieve({ query: "pizza on friday", limit: 2, legs: ["vector"] })

    expect(found(bench, result)).toEqual([
      ["Team lunch", "vector"],
      ["Launch plan", "vector"]
    ])
    expect(result.hits.map((hit) => hit.score)).toEqual([1 / 61, 1 / 62])
  })
})

describe("what a question names by key", () => {
  test("comes first, found by its key as well as by its words, however the key is cased", async () => {
    const { bench, retrieve } = await searching([ROLLOUT, TICKET, LUNCH])

    for (const query of ["rollout eng-142", "rollout ENG-142?"]) {
      const result = await retrieve({ query, limit: 10 })

      expect(found(bench, result).slice(0, 2), query).toEqual([
        ["ENG-142 Rotate the signing keys", "exact", "keyword", "vector"],
        ["Launch plan", "keyword", "vector"]
      ])
    }
    // Without its sign a key is a word like any other.
    expect(found(bench, await retrieve({ query: "rollout 142", limit: 10 })).flat()).not.toContain("exact")
  })

  test("comes before a chunk that scores higher: a long ticket's every chunk stands above the note both other legs put first", async () => {
    const long = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon. ".repeat(300) })
    // More notes about the rollout than a leg brings to the fusion, so that search by meaning finds no chunk of the ticket.
    const notes = Array.from({ length: 55 }, (_, n) => note(`doc-${n}`, `Rollout note ${n}`, "The rollout, the whole rollout."))
    const best = note("doc-best", "Rollout", "Rollout rollout rollout.")
    const { bench, retrieve } = await searching([long, best, ...notes])

    const result = await retrieve({ query: "rollout ENG-142", limit: 5 })

    const ticket = ["ENG-142 Rotate the signing keys", "exact", "keyword"]
    expect(found(bench, result)).toEqual([ticket, ticket, ticket, ticket, ["Rollout", "keyword", "vector"]])
    // By its score alone the note would stand above the last of the ticket's chunks.
    expect(result.hits[4]?.score).toBeGreaterThan(result.hits[3]?.score ?? Infinity)
    expect(result.hits.slice(0, 4).map((hit) => hit.score)).toEqual(
      result.hits
        .slice(0, 4)
        .map((hit) => hit.score)
        .sort((a, b) => b - a)
    )
  })

  test("is left out when a filter leaves it out, and a key that names nothing puts nothing first", async () => {
    const { bench, retrieve } = await searching([ROLLOUT, TICKET])

    const filtered = await retrieve({ query: "rollout ENG-142", limit: 10, filters: { sources: ["gdrive"] } })

    expect(found(bench, filtered)).toEqual([["Launch plan", "keyword", "vector"]])
    expect(found(bench, await retrieve({ query: "rollout ENG-999 #999", limit: 10 })).flat()).not.toContain("exact")
  })

  test("is found by no leg from the moment its deletion is stored, before its unit is cut again as after", async () => {
    const { bench, models, retrieve } = await searching([ROLLOUT, TICKET])
    const before = found(bench, await retrieve({ query: "rollout ENG-142", limit: 10 }))

    append(bench, [removal("tombstone", TICKET, at(5))])
    const deleted = found(bench, await retrieve({ query: "rollout ENG-142", limit: 10 }))
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })

    expect(before).toEqual([
      ["ENG-142 Rotate the signing keys", "exact", "keyword", "vector"],
      ["Launch plan", "keyword", "vector"]
    ])
    // Its chunk went with the deletion, and the chunk's vector with it: neither its key, its words nor their meaning find it.
    expect(deleted).toEqual([["Launch plan", "keyword", "vector"]])
    expect(found(bench, await retrieve({ query: "rollout ENG-142", limit: 10 }))).toEqual([["Launch plan", "keyword", "vector"]])
  })
})

describe("search by meaning is off", () => {
  test("when no embedding model is in use: the hits are keyword search's, and no provider is asked", async () => {
    const { bench, models } = await searching([KEYS, ROLLOUT, LUNCH])
    const unused = new WordModels(null)

    const result = await createRetriever({ ...bench, models: unused })({ query: "rollout on monday", limit: 10 })

    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "off" })
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
    expect([unused.calls, models.calls]).toEqual([[], []])
  })

  test("when the vector extension is not loaded", async () => {
    const bench = openVectorBench({ vecExtensionPath: null })
    const models = new WordModels()
    append(bench, [KEYS, ROLLOUT])
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })

    const result = await createRetriever({ ...bench, models })({ query: "rollout on monday", limit: 10 })

    expect(result.legs.vector).toBe("off")
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
    expect(models.calls).toEqual([])
  })

  test("while nothing is embedded yet, whether the model's index was made or not", async () => {
    const bench = openVectorBench()
    const models = new WordModels()
    const retrieve = createRetriever({ ...bench, models })
    append(bench, [KEYS, ROLLOUT])
    await drain(bench, derivationHandlers(bench), { ignoreDelays: true })
    const noIndex = await retrieve({ query: "rollout on monday", limit: 10 })
    append(bench, [LUNCH])
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })

    const nothingEmbedded = await retrieve({ query: "rollout on monday", limit: 10 })

    expect([noIndex.legs.vector, nothingEmbedded.legs.vector]).toEqual(["off", "off"])
    expect(found(bench, nothingEmbedded)).toEqual([["Launch plan", "keyword"]])
    expect(models.calls).toEqual([])
  })
})

describe("search by meaning says that it could not reach every chunk", () => {
  test("while chunks still wait for their vectors: it finds by meaning those that have one, and no other", async () => {
    const { bench, models, retrieve } = await searching([LUNCH])
    append(bench, [KEYS, ROLLOUT])
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })

    // Keyword search leaves out all three words, and of the two notes that say "on" only the lunch has its vector.
    const whileTheyWait = await retrieve({ query: "is it on", limit: 10 })
    while ((await embedBatch({ ...bench, models })).more);
    const whole = await retrieve({ query: "is it on", limit: 10 })

    expect(whileTheyWait.legs).toEqual({ exact: "ok", keyword: "ok", vector: "partial" })
    expect(found(bench, whileTheyWait)).toEqual([["Team lunch", "vector"]])
    expect(whole.legs).toEqual({ exact: "ok", keyword: "ok", vector: "ok" })
    expect(found(bench, whole).map(([title]) => title)).toHaveLength(3)
  })

  test("while the chunks that were cut without an embedding model have not been looked for yet, though none waits", async () => {
    const { bench, models, logger } = await searching([KEYS, ROLLOUT, LUNCH])
    let pending = true
    const retrieve = createRetriever({ ...bench, models, logger, backlogPending: () => pending })

    const before = await retrieve({ query: "rollout on monday", limit: 10 })
    pending = false
    const after = await retrieve({ query: "rollout on monday", limit: 10 })

    expect([before.legs.vector, after.legs.vector]).toEqual(["partial", "ok"])
    expect(found(bench, before)).toEqual(found(bench, after))
  })

  test("only of a search that ended well: one that was late, failed or took no part is told as that", async () => {
    const { bench, models, retrieve } = await searching([LUNCH])
    append(bench, [KEYS])
    await drain(bench, derivationHandlers({ ...bench, models }), { ignoreDelays: true })
    models.script.push(new ProviderError("openai", "unavailable", 503))

    const failed = await retrieve({ query: "is it on", limit: 10 })
    const notAsked = await retrieve({ query: "is it on", limit: 10, legs: ["keyword"] })

    expect([failed.legs.vector, notAsked.legs.vector]).toEqual(["failed", "off"])
  })
})

describe("the request for the question's vector", () => {
  test("has left before the searches by key and by word hold the event loop, as a provider's client sends it", async () => {
    const { bench, models, retrieve } = await searching([KEYS, ROLLOUT])
    const embed = models.embed.bind(models)
    // A provider's client hands its request on some microtasks after it is asked, and a connection that was used before
    // is written to a turn of the event loop after that. What the test writes then, only a search that runs later finds.
    models.embed = async (texts, purpose, options) => {
      await Promise.resolve()
      await turnOfTheClock()
      append(bench, [note("doc-late", "Rollout notes", "The rollout slipped a week.", 5)])
      deriveUnit(bench, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:doc-late" })
      return embed(texts, purpose, options)
    }

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "ok" })
    expect(found(bench, result)).toContainEqual(["Rollout notes", "keyword"])
  })

  test("has its 900 ms from when it was sent: the turns the event loop was given before that take none of them", async () => {
    const clock = new SlowTurnClock(START)
    const { bench, models, retrieve } = await searching([KEYS, ROLLOUT], { clock })
    const provider = gate()
    models.script.push(provider.opened)
    clock.turnMs = 150

    const search = retrieve({ query: "rollout on monday", limit: 10 })
    await untilItWaitsForTheVector()
    const sentAt = clock.monotonic()
    clock.advance(899)
    const before = await settled(search)
    provider.open()
    const result = await search

    expect([sentAt, before]).toEqual([300, false])
    expect(result.legs.vector).toBe("ok")
    expect(found(bench, result)[0]).toEqual(["Launch plan", "keyword", "vector"])
  })

  test("is waited for by no search that search by meaning takes no part in: such a search gives the event loop no turn", async () => {
    const clock = new TurnCountingClock(START)
    const { bench, models, retrieve } = await searching([KEYS, ROLLOUT], { clock })
    models.model = null
    clock.turns = 0

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(clock.turns).toBe(0)
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
  })
})

describe("search by meaning is cut off", () => {
  test("when the question's vector takes more than 900 ms: the hits are keyword search's, and the provider is told to stop", async () => {
    const { bench, models, logger, retrieve } = await searching([KEYS, ROLLOUT, LUNCH])
    models.script.push(gate().opened)

    const search = retrieve({ query: "rollout on monday", limit: 10 })
    await untilItWaitsForTheVector()
    bench.clock.advance(899)
    const before = await settled(search)
    const signal = models.calls[0]?.signal
    const asked = signal?.aborted
    bench.clock.advance(1)
    const result = await search

    expect([before, asked]).toEqual([false, false])
    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "timed_out" })
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
    expect(signal?.aborted).toBe(true)
    expect(logger.records).toEqual([])
  })

  test("and an answer that comes after all changes nothing", async () => {
    const { bench, models, retrieve } = await searching([KEYS, ROLLOUT])
    const provider = gate()
    models.script.push(provider.opened)
    const search = retrieve({ query: "rollout on monday", limit: 10 })
    await untilItWaitsForTheVector()
    bench.clock.advance(900)
    const result = await search

    provider.open()
    await eventLoopTurn()

    expect(result.legs.vector).toBe("timed_out")
    expect(found(bench, await retrieve({ query: "rollout on monday", limit: 10 }))).toEqual([
      ["Launch plan", "keyword", "vector"],
      ["Signing keys", "vector"]
    ])
  })

  test("at once, when the legs before it have already used up the 900 ms", async () => {
    const clock = new JumpingClock(START)
    const { bench, models, retrieve } = await searching([KEYS, ROLLOUT], { clock })
    models.script.push(gate().opened)
    clock.jumps.push(0, 0, 950)

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(result.legs.vector).toBe("timed_out")
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
    expect(models.calls[0]?.signal?.aborted).toBe(true)
  })

  test("when the whole search has taken 1,300 ms by the time the vector is there, though the vector came within its own limit", async () => {
    const clock = new JumpingClock(START)
    const { bench, retrieve } = await searching([KEYS, ROLLOUT], { clock })
    // The search is asked at 0 and its request sent at 0; its other legs are done at 100; the turn in which the vector arrives comes at 1,300.
    clock.jumps.push(0, 0, 100, 1_200)

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(result.legs.vector).toBe("timed_out")
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
  })

  test("but not when all of it comes just in time", async () => {
    const clock = new JumpingClock(START)
    const { bench, retrieve } = await searching([KEYS, ROLLOUT], { clock })
    clock.jumps.push(0, 0, 899, 400)

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(result.legs.vector).toBe("ok")
    expect(found(bench, result)[0]).toEqual(["Launch plan", "keyword", "vector"])
  })
})

describe("search by meaning fails", () => {
  test("when the provider does: the search goes on by keyword and says so, and the log names the failure and nothing asked", async () => {
    const { bench, models, logger, retrieve } = await searching([KEYS, ROLLOUT, LUNCH])
    models.script.push(new ProviderError("openai", "unavailable", 503))

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(result.legs).toEqual({ exact: "ok", keyword: "ok", vector: "failed" })
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
    expect(logger.records).toEqual([
      {
        level: "warn",
        scope: "index",
        event: "query_embedding_failed",
        fields: { error: "ProviderError", message: "openai call failed: unavailable (HTTP 503)" }
      }
    ])
    logger.assertNoContent(["rollout", "monday"])
  })

  test("when the vector cannot be searched by, as one of another size than the index's cannot", async () => {
    const { bench, models, logger, retrieve } = await searching([KEYS, ROLLOUT])
    models.embed = (texts) => Promise.resolve(texts.map((text) => wordVector(text, 64)))

    const result = await retrieve({ query: "rollout on monday", limit: 10 })

    expect(result.legs.vector).toBe("failed")
    expect(found(bench, result)).toEqual([["Launch plan", "keyword"]])
    expect(logger.records).toEqual([
      { level: "warn", scope: "index", event: "vector_search_failed", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])
  })

  test("when the provider answers with no vector at all", async () => {
    const { models, retrieve } = await searching([KEYS, ROLLOUT])
    models.embed = () => Promise.resolve([])

    expect((await retrieve({ query: "rollout on monday", limit: 10 })).legs.vector).toBe("failed")
  })
})

describe("a search that is cancelled", () => {
  test("before it began rejects with the signal's reason, and asks no provider", async () => {
    const { models, retrieve } = await searching([KEYS, ROLLOUT])
    const cancelled = new AbortController()
    cancelled.abort(new Error("the question was withdrawn"))

    await expect(retrieve({ query: "rollout on monday", limit: 10, signal: cancelled.signal })).rejects.toThrow(
      "the question was withdrawn"
    )

    expect(models.calls).toEqual([])
  })

  test("while the request for the question's vector is on its way stops before it searches, and tells the provider to stop", async () => {
    const { models, retrieve } = await searching([KEYS, ROLLOUT])
    const cancelling = new AbortController()

    const search = retrieve({ query: "rollout on monday", limit: 10, signal: cancelling.signal })
    cancelling.abort(new Error("the question was withdrawn"))

    await expect(search).rejects.toThrow("the question was withdrawn")
    expect(models.calls[0]?.signal?.aborted).toBe(true)
  })

  test("while it waits for the question's vector stops at once, and tells the provider to stop", async () => {
    const { models, logger, retrieve } = await searching([KEYS, ROLLOUT])
    models.script.push(gate().opened)
    const cancelling = new AbortController()

    const search = retrieve({ query: "rollout on monday", limit: 10, signal: cancelling.signal })
    const before = await settled(search)
    cancelling.abort(new Error("the question was withdrawn"))

    await expect(search).rejects.toThrow("the question was withdrawn")
    expect(before).toBe(false)
    expect(models.calls[0]?.signal?.aborted).toBe(true)
    expect(logger.records).toEqual([])
  })
})
