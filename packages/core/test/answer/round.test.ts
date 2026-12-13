import { describe, expect, test } from "vitest"
import { buildEvidencePack, wrapExcerpts, type Excerpt } from "../../src/answer/evidence"
import { NOT_RUN, SEARCH_FAILED, SLOW_PROMPT } from "../../src/answer/prompts/slow"
import { createExcerptRegistry, MAX_RUN_EXCERPTS, type ExcerptRegistry } from "../../src/answer/registry"
import { FOLLOW_UP_TOOLS, MAX_CALLS_A_ROUND, runRound } from "../../src/answer/tools"
import type { Retrieve } from "../../src/index/types"
import type { LlmToolCall } from "../../src/models/types"
import type { TrailStep } from "../../src/store/answers"
import { readChunk, type ChunkRow } from "../../src/store/chunks"
import { append, document, NEVER, TurnCountingClock, type Bench } from "../ingest/support"
import {
  chunkRow,
  chunkTitled,
  DESIGN_TITLE,
  embedderOf,
  KICKOFF_TITLE,
  NOW,
  OWNER_TITLE,
  retrieverOf,
  seededBench,
  upToDateOn
} from "./support"

const ANSWER_ID = "answer-1"
/** What a search that found nothing tells its model. */
const NOTHING_MATCHED = `${wrapExcerpts([])}\nNothing matched.`
/** What a read around the kick-off message tells its model when that message, E1, is the only chunk of its unit and was shown whole. */
const AROUND_THE_KICKOFF = `${wrapExcerpts([])}\nThe excerpts around E1, in their order: E1.`
// The design document as rewritten on 1 December: its chunk was cut from the version before, and is not cut again here.
const REWRITTEN_DESIGN = document(
  "doc-design",
  { title: "Billing migration design", text: "Dual-write runs for three weeks before the cutover." },
  { occurredAt: "2026-12-01T10:00:00.000Z" }
)

type RoundContext = Parameters<typeof runRound>[3]

/** A search its model asks for, of these words in every source and on every day. */
function searchCall(id: string, query: string): LlmToolCall {
  return { id, name: "search", input: { query, sources: null, since: null, until: null } }
}

/** A read its model asks for, around the excerpt under this number. */
function readCall(id: string, excerpt: number): LlmToolCall {
  return { id, name: "read", input: { excerpt } }
}

/** The step of a search of round 1 for these words, which showed so many excerpts. */
function searched(say: string, found = 0): TrailStep {
  return { round: 1, tool: "search", say, found }
}

/** A registry seeded with the first search's pack of these chunks, under the numbers that pack gives them. */
function registryOf(first: readonly ChunkRow[]): ExcerptRegistry {
  return createExcerptRegistry(buildEvidencePack(first), new Set())
}

/** A registry seeded with these chunks, then shown made-up chunks of no store until it holds `size` excerpts. */
function filledTo(size: number, first: readonly ChunkRow[]): ExcerptRegistry {
  const registry = registryOf(first)
  for (let n = registry.size() + 1; n <= size; n += 1) {
    registry.show(chunkRow({ id: `filler-${n}`, unitKey: `thread:filler-${n}` }), { whole: false, foundBy: ["keyword"] })
  }
  return registry
}

/** The excerpt under a number the test has had the registry issue. */
function issued(registry: ExcerptRegistry, n: number): Excerpt {
  const excerpt = registry.excerpt(n)
  if (excerpt === undefined) throw new Error(`E${n} was never issued`)
  return excerpt
}

/** The stored chunk with this title. */
function stored(bench: Bench, title: string): ChunkRow {
  const chunk = readChunk(bench.db, chunkTitled(bench.db, title))
  if (chunk === undefined) throw new Error(`no chunk is stored as ${title}`)
  return chunk
}

/**
 * What a round over the bench is handed: its store and clock, a search that finds nothing, vectors that no request made, and an
 * item's facts brought up to date from the bench's own log.
 */
function contextOf(bench: Bench, registry: ExcerptRegistry, change: Partial<RoundContext> = {}): RoundContext {
  return {
    db: bench.db,
    clock: bench.clock,
    retrieve: retrieverOf(bench, []).retrieve,
    registry,
    answerId: ANSWER_ID,
    meetingId: undefined,
    budget: "unprompted",
    signal: NEVER,
    embedQueries: embedderOf().embedQueries,
    onStep: () => {},
    onStale: () => {},
    bringUpToDate: upToDateOn(bench),
    tools: FOLLOW_UP_TOOLS,
    ...change
  }
}

/** What the read record holds, in the order it was written. */
function reads(bench: Bench): unknown[] {
  return bench.db.all("SELECT at, actor, purpose_ref AS purposeRef, chunk_id AS chunkId FROM read_audit ORDER BY seq")
}

/** The rows the read record holds once the answer has shown these chunks. */
function readRows(chunkIds: readonly string[]): unknown[] {
  return chunkIds.map((chunkId) => ({ at: new Date(NOW).toISOString(), actor: "answer", purposeRef: ANSWER_ID, chunkId }))
}

describe("a round of a deeper search's calls", () => {
  test("runs as many calls as its model is told a turn may ask for", () => {
    expect(MAX_CALLS_A_ROUND).toBe(8)
    expect(SLOW_PROMPT.instructions).toContain("eight calls in a turn")
    expect(NOT_RUN.too_many).toBe("Not run: a turn runs at most 8 calls.")
  })

  test("runs eight calls, and answers a ninth as one too many", async () => {
    const bench = await seededBench()
    const queries = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
    const calls = queries.map((query, place) => searchCall(`call-${place + 1}`, query))
    const ofEight = retrieverOf(bench, [])
    const ofNine = retrieverOf(bench, [])
    const stepsOfEight: TrailStep[] = []
    const stepsOfNine: TrailStep[] = []

    const eight = await runRound(
      calls.slice(0, 8),
      1,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve: ofEight.retrieve, onStep: (step) => void stepsOfEight.push(step) })
    )
    const nine = await runRound(
      calls,
      1,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve: ofNine.retrieve, onStep: (step) => void stepsOfNine.push(step) })
    )

    const results = calls.slice(0, 8).map(({ id }) => ({ callId: id, text: NOTHING_MATCHED }))
    const steps = queries.slice(0, 8).map((query) => searched(query))
    expect(eight).toStrictEqual({ results, notRun: 0, fresh: 0 })
    expect(nine).toStrictEqual({ results: [...results, { callId: "call-9", text: NOT_RUN.too_many, failed: true }], notRun: 1, fresh: 0 })
    expect([stepsOfEight, stepsOfNine]).toEqual([steps, steps])
    expect(ofEight.asked.map(({ query }) => query)).toEqual(queries.slice(0, 8))
    expect(ofNine.asked.map(({ query }) => query)).toEqual(queries.slice(0, 8))
  })

  test("counts its eight by place: calls not run among the first eight leave the ninth and the tenth too many all the same", async () => {
    const bench = await seededBench()
    const { retrieve, asked } = retrieverOf(bench, [])
    const steps: TrailStep[] = []
    const queries = ["three", "four", "five", "six", "seven", "eight"]
    const calls: LlmToolCall[] = [
      { id: "call-1", name: "search", input: { query: "", sources: null, since: null, until: null } },
      readCall("call-2", 0),
      ...queries.map((query, place) => searchCall(`call-${place + 3}`, query)),
      searchCall("call-9", "nine"),
      searchCall("call-10", "ten")
    ]

    const outcome = await runRound(
      calls,
      1,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve, onStep: (step) => void steps.push(step) })
    )

    expect(outcome.results.map(({ text }) => text)).toEqual([
      NOT_RUN.bad_input,
      NOT_RUN.bad_input,
      ...queries.map(() => NOTHING_MATCHED),
      NOT_RUN.too_many,
      NOT_RUN.too_many
    ])
    expect([steps.length, outcome.notRun]).toEqual([6, 4])
    expect(asked.map(({ query }) => query)).toEqual(queries)
  })

  test("answers a call of a tool its run does not offer as one of no tool, and runs nothing for it", async () => {
    const bench = await seededBench()
    const { retrieve, asked } = retrieverOf(bench, [])
    const steps: TrailStep[] = []
    const search = FOLLOW_UP_TOOLS.filter(({ definition }) => definition.name === "search")
    const calls: LlmToolCall[] = [
      { id: "call-1", name: "timeline", input: { about: "ENG-101", fact: null, on: null } },
      searchCall("call-2", "billing")
    ]

    const outcome = await runRound(
      calls,
      1,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve, tools: search, onStep: (step) => void steps.push(step) })
    )

    expect(outcome).toStrictEqual({
      results: [
        { callId: "call-1", text: NOT_RUN.unknown_tool, failed: true },
        { callId: "call-2", text: NOTHING_MATCHED }
      ],
      notRun: 1,
      fresh: 0
    })
    expect(steps).toEqual([searched("billing")])
    expect(asked.map(({ query }) => query)).toEqual(["billing"])
  })

  test("answers every call in the order its event came, those not run among those that ran", async () => {
    const bench = await seededBench()
    const { retrieve } = retrieverOf(bench, [chunkTitled(bench.db, DESIGN_TITLE)])
    const registry = registryOf([stored(bench, KICKOFF_TITLE)])
    const steps: TrailStep[] = []
    const calls: LlmToolCall[] = [
      searchCall("call-1", "design"),
      { id: "call-2", name: "browse", input: {} },
      readCall("call-3", 2),
      readCall("call-4", 0),
      readCall("call-5", 1)
    ]

    const outcome = await runRound(calls, 1, new Set(), contextOf(bench, registry, { retrieve, onStep: (step) => void steps.push(step) }))

    expect(outcome).toStrictEqual({
      results: [
        { callId: "call-1", text: `${wrapExcerpts([issued(registry, 2)])}\n1 new excerpt.` },
        { callId: "call-2", text: NOT_RUN.unknown_tool, failed: true },
        { callId: "call-3", text: NOT_RUN.unknown_excerpt, failed: true },
        { callId: "call-4", text: NOT_RUN.bad_input, failed: true },
        { callId: "call-5", text: AROUND_THE_KICKOFF }
      ],
      notRun: 3,
      fresh: 1
    })
    expect(steps).toEqual([searched("design", 1), { round: 1, tool: "read", say: KICKOFF_TITLE, found: 1 }])
  })

  test("tells each step as its call ends, before the next call runs", async () => {
    const bench = await seededBench()
    const told: string[] = []
    const search = retrieverOf(bench, [])
    const retrieve: Retrieve = (input) => {
      told.push(`searching for ${input.query}`)
      return search.retrieve(input)
    }
    const onStep = ({ tool, say }: TrailStep) => void told.push(`${tool}: ${say}`)
    const calls = [searchCall("call-1", "billing"), searchCall("call-2", "cutover"), readCall("call-3", 1)]

    await runRound(calls, 1, new Set(), contextOf(bench, registryOf([stored(bench, KICKOFF_TITLE)]), { retrieve, onStep }))

    expect(told).toEqual(["searching for billing", "search: billing", "searching for cutover", "search: cutover", `read: ${KICKOFF_TITLE}`])
  })

  test("gives the event loop its turn between two calls, and only there", async () => {
    const bench = await seededBench()
    const clock = new TurnCountingClock(NOW)
    const turnsAsSearched: number[] = []
    const { retrieve } = retrieverOf(bench, [], { onSearch: () => turnsAsSearched.push(clock.turns) })
    const calls = ["billing", "cutover", "ledger"].map((query, place) => searchCall(`call-${place + 1}`, query))

    await runRound(calls, 1, new Set(), contextOf(bench, registryOf([]), { clock, retrieve }))

    expect(turnsAsSearched).toEqual([0, 1, 2])
    expect(clock.turns).toBe(2)
  })

  test("runs no call once its signal has aborted, though the call it ends with checks no signal of its own", async () => {
    const bench = await seededBench()
    const controller = new AbortController()
    const cancelled = new Error("cancelled by the test")
    const steps: TrailStep[] = []
    const onStep = (step: TrailStep) => {
      steps.push(step)
      controller.abort(cancelled)
    }
    const context = contextOf(bench, registryOf([stored(bench, KICKOFF_TITLE)]), { signal: controller.signal, onStep })

    await expect(runRound([searchCall("call-1", "billing"), readCall("call-2", 1)], 1, new Set(), context)).rejects.toBe(cancelled)

    expect(steps).toEqual([searched("billing")])
  })
})

describe("the words of a round's searches", () => {
  test("are sent to be embedded in one request, each once, and each search is handed the vector of its own words", async () => {
    const bench = await seededBench()
    const billing = new Float32Array([1, 0])
    const cutover = new Float32Array([0, 1])
    const { embedQueries, requests } = embedderOf((query) => (query === "billing" ? billing : cutover))
    const { retrieve, asked } = retrieverOf(bench, [])
    const steps: TrailStep[] = []
    const signal = new AbortController().signal
    const inSlack: LlmToolCall = { id: "call-2", name: "search", input: { query: "billing", sources: ["slack"], since: null, until: null } }
    const calls = [searchCall("call-1", "billing"), inSlack, searchCall("call-3", "cutover")]

    const outcome = await runRound(
      calls,
      1,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve, embedQueries, signal, onStep: (step) => void steps.push(step) })
    )

    expect(requests).toStrictEqual([[["billing", "cutover"], { budget: "unprompted", signal, purposeRef: ANSWER_ID }]])
    expect(asked.map(({ query, vector }) => [query, vector])).toEqual([
      ["billing", billing],
      ["billing", billing],
      ["cutover", cutover]
    ])
    expect([steps.length, outcome.notRun]).toEqual([3, 0])
  })

  test("are not sent at all for a round that searches for nothing", async () => {
    const bench = await seededBench()
    const { embedQueries, requests } = embedderOf()
    const registry = registryOf([stored(bench, KICKOFF_TITLE), stored(bench, DESIGN_TITLE)])
    const steps: TrailStep[] = []

    const outcome = await runRound(
      [readCall("call-1", 1), readCall("call-2", 2)],
      1,
      new Set(),
      contextOf(bench, registry, { embedQueries, onStep: (step) => void steps.push(step) })
    )

    expect(requests).toEqual([])
    expect([steps.length, outcome.notRun]).toEqual([2, 0])
  })

  test("that came back with no vector, the request having been late, leave each search to say so, the request made once", async () => {
    const bench = await seededBench()
    const { embedQueries, requests } = embedderOf(() => "timed_out")
    const { retrieve, asked } = retrieverOf(bench, [])
    const calls = ["billing", "cutover", "ledger"].map((query, place) => searchCall(`call-${place + 1}`, query))

    await runRound(calls, 1, new Set(), contextOf(bench, registryOf([]), { retrieve, embedQueries }))

    expect(requests.map(([queries]) => queries)).toEqual([["billing", "cutover", "ledger"]])
    expect(asked.map(({ vector }) => vector)).toEqual(["timed_out", "timed_out", "timed_out"])
  })
})

describe("a call the run has tried before", () => {
  test("is not run again, in the same round or in a later one, and its words are not sent again", async () => {
    const bench = await seededBench()
    const { retrieve, asked } = retrieverOf(bench, [])
    const { embedQueries, requests } = embedderOf()
    const ran = new Set<string>()
    const steps: TrailStep[] = []
    const context = contextOf(bench, registryOf([stored(bench, KICKOFF_TITLE)]), {
      retrieve,
      embedQueries,
      onStep: (step) => void steps.push(step)
    })
    const reordered: LlmToolCall = { id: "call-2", name: "search", input: { until: null, since: null, sources: null, query: " billing " } }

    const first = await runRound([searchCall("call-1", "billing"), reordered, readCall("call-3", 1)], 1, ran, context)
    const second = await runRound(
      [searchCall("call-4", "billing"), readCall("call-5", 1), searchCall("call-6", "cutover")],
      2,
      ran,
      context
    )

    expect(first.results).toStrictEqual([
      { callId: "call-1", text: NOTHING_MATCHED },
      { callId: "call-2", text: NOT_RUN.repeated, failed: true },
      { callId: "call-3", text: AROUND_THE_KICKOFF }
    ])
    expect(second.results).toStrictEqual([
      { callId: "call-4", text: NOT_RUN.repeated, failed: true },
      { callId: "call-5", text: NOT_RUN.repeated, failed: true },
      { callId: "call-6", text: NOTHING_MATCHED }
    ])
    expect(steps).toEqual([
      searched("billing"),
      { round: 1, tool: "read", say: KICKOFF_TITLE, found: 1 },
      { round: 2, tool: "search", say: "cutover", found: 0 }
    ])
    expect(asked.map(({ query }) => query)).toEqual(["billing", "cutover"])
    expect(requests.map(([queries]) => queries)).toEqual([["billing"], ["cutover"]])
    expect([...ran]).toEqual([
      'search:{"query":"billing","sources":null,"since":null,"until":null}',
      "read:1",
      'search:{"query":"cutover","sources":null,"since":null,"until":null}'
    ])
  })

  test("is a read that was not run for a number its own round issued, asked for again in a later round: a call is tried once in a run", async () => {
    const bench = await seededBench()
    const { retrieve } = retrieverOf(bench, [chunkTitled(bench.db, DESIGN_TITLE)])
    const ran = new Set<string>()
    const steps: TrailStep[] = []
    const context = contextOf(bench, registryOf([stored(bench, KICKOFF_TITLE)]), { retrieve, onStep: (step) => void steps.push(step) })

    const first = await runRound([searchCall("call-1", "design"), readCall("call-2", 2)], 1, ran, context)
    const second = await runRound([readCall("call-3", 2)], 2, ran, context)

    expect(first.results[1]).toStrictEqual({ callId: "call-2", text: NOT_RUN.unknown_excerpt, failed: true })
    expect(second).toStrictEqual({ results: [{ callId: "call-3", text: NOT_RUN.repeated, failed: true }], notRun: 1, fresh: 0 })
    expect(steps).toEqual([searched("design", 1)])
  })
})

describe("a call that does not fit a tool", () => {
  test("is not run and makes no step: a name no tool has, an input its tool refuses, and arguments that were not JSON", async () => {
    const bench = await seededBench()
    const { retrieve, asked } = retrieverOf(bench, [])
    const { embedQueries, requests } = embedderOf()
    const steps: TrailStep[] = []
    const calls: LlmToolCall[] = [
      { id: "call-1", name: "browse", input: { query: "billing" } },
      { id: "call-2", name: "search", input: { query: "billing" } },
      { id: "call-3", name: "read" }
    ]

    const outcome = await runRound(
      calls,
      1,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve, embedQueries, onStep: (step) => void steps.push(step) })
    )

    expect(outcome).toStrictEqual({
      results: [
        { callId: "call-1", text: NOT_RUN.unknown_tool, failed: true },
        { callId: "call-2", text: NOT_RUN.bad_input, failed: true },
        { callId: "call-3", text: NOT_RUN.bad_input, failed: true }
      ],
      notRun: 3,
      fresh: 0
    })
    expect([steps, asked, requests, reads(bench)]).toEqual([[], [], [], []])
  })
})

describe("a read in a round", () => {
  test("of a number a search of the same round issued is not run: its model has seen only the excerpts issued before the round", async () => {
    const bench = await seededBench()
    const [design, owner] = [chunkTitled(bench.db, DESIGN_TITLE), chunkTitled(bench.db, OWNER_TITLE)]
    const { retrieve } = retrieverOf(bench, [design, owner])
    const registry = registryOf([stored(bench, KICKOFF_TITLE)])
    const steps: TrailStep[] = []

    const outcome = await runRound(
      [searchCall("call-1", "billing"), readCall("call-2", 2)],
      1,
      new Set(),
      contextOf(bench, registry, { retrieve, onStep: (step) => void steps.push(step) })
    )

    expect(outcome.results[1]).toStrictEqual({ callId: "call-2", text: NOT_RUN.unknown_excerpt, failed: true })
    expect(steps).toEqual([searched("billing", 2)])
    expect(outcome).toMatchObject({ notRun: 1, fresh: 2 })
    expect(registry.size()).toBe(3)
    expect(reads(bench)).toEqual(readRows([design, owner]))
  })
})

describe("a search in a round that could not be made", () => {
  test("has run all the same: it counts as run, is marked as failed, and makes its step", async () => {
    const bench = await seededBench()
    const { retrieve } = retrieverOf(bench, [], { legs: { exact: "failed", keyword: "failed", vector: "failed" } })
    const steps: TrailStep[] = []

    const outcome = await runRound(
      [searchCall("call-1", "billing budget")],
      2,
      new Set(),
      contextOf(bench, registryOf([]), { retrieve, onStep: (step) => void steps.push(step) })
    )

    expect(outcome).toStrictEqual({ results: [{ callId: "call-1", text: SEARCH_FAILED, failed: true }], notRun: 0, fresh: 0 })
    expect(steps).toEqual([{ round: 2, tool: "search", say: "billing budget", found: 0 }])
  })
})

describe("a round whose call finds what has changed at its source since it was cut", () => {
  test("drops that hit and counts it, and runs the calls after it", async () => {
    const bench = await seededBench()
    const [owner, design, kickoff] = [
      chunkTitled(bench.db, OWNER_TITLE),
      chunkTitled(bench.db, DESIGN_TITLE),
      chunkTitled(bench.db, KICKOFF_TITLE)
    ]
    append(bench, [REWRITTEN_DESIGN])
    const { retrieve, asked } = retrieverOf(bench, [], { byQuery: { owner: [owner], design: [design], kickoff: [kickoff] } })
    const steps: TrailStep[] = []
    const dropped: number[] = []
    const calls = ["owner", "design", "kickoff"].map((query, place) => searchCall(`call-${place + 1}`, query))
    const context = contextOf(bench, registryOf([]), {
      retrieve,
      onStep: (step) => void steps.push(step),
      onStale: (count) => void dropped.push(count)
    })

    const outcome = await runRound(calls, 1, new Set(), context)

    expect(asked.map(({ query }) => query)).toEqual(["owner", "design", "kickoff"])
    expect(steps).toEqual([searched("owner", 1), searched("design", 0), searched("kickoff", 1)])
    expect([dropped, outcome.fresh]).toEqual([[1], 2])
    expect(reads(bench)).toEqual(readRows([owner, kickoff]))
  })
})

describe("a round with no room left for more excerpts", () => {
  test("runs none of its calls when the answer holds its 140 excerpts as it starts, and sends no words to be embedded", async () => {
    const bench = await seededBench()
    const { retrieve, asked } = retrieverOf(bench, [chunkTitled(bench.db, DESIGN_TITLE)])
    const { embedQueries, requests } = embedderOf()
    const registry = filledTo(MAX_RUN_EXCERPTS, [stored(bench, KICKOFF_TITLE)])
    const steps: TrailStep[] = []

    const outcome = await runRound(
      [searchCall("call-1", "design"), readCall("call-2", 1)],
      1,
      new Set(),
      contextOf(bench, registry, { retrieve, embedQueries, onStep: (step) => void steps.push(step) })
    )

    expect(registry.full()).toBe(true)
    expect(outcome).toStrictEqual({
      results: [
        { callId: "call-1", text: NOT_RUN.full, failed: true },
        { callId: "call-2", text: NOT_RUN.full, failed: true }
      ],
      notRun: 2,
      fresh: 0
    })
    expect([steps, asked, requests, reads(bench)]).toEqual([[], [], [], []])
  })

  test("runs no call after the one that took the last of its room", async () => {
    const bench = await seededBench()
    const [design, owner] = [chunkTitled(bench.db, DESIGN_TITLE), chunkTitled(bench.db, OWNER_TITLE)]
    const { retrieve, asked } = retrieverOf(bench, [], { byQuery: { design: [design], owner: [owner] } })
    const { embedQueries, requests } = embedderOf()
    const registry = filledTo(MAX_RUN_EXCERPTS - 1, [stored(bench, KICKOFF_TITLE)])
    const steps: TrailStep[] = []

    const outcome = await runRound(
      [searchCall("call-1", "design"), searchCall("call-2", "owner")],
      1,
      new Set(),
      contextOf(bench, registry, { retrieve, embedQueries, onStep: (step) => void steps.push(step) })
    )

    expect(issued(registry, MAX_RUN_EXCERPTS).chunk.id).toBe(design)
    expect(outcome.results[1]).toStrictEqual({ callId: "call-2", text: NOT_RUN.full, failed: true })
    expect(outcome).toMatchObject({ notRun: 1, fresh: 1 })
    expect(steps).toEqual([searched("design", 1)])
    expect(asked.map(({ query }) => query)).toEqual(["design"])
    // The words of every call that was to run went in the round's one request, before the room ran out.
    expect(requests.map(([queries]) => queries)).toEqual([["design", "owner"]])
  })
})
