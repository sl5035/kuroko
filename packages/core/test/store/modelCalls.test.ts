import path from "node:path"
import { describe, expect, test } from "vitest"
import { openDatabase, type Db } from "../../src/store/database"
import { migrate } from "../../src/store/migrate"
import { MIGRATIONS } from "../../src/store/migrations"
import {
  BUDGET_CLASSES,
  callsMadeFor,
  callTimes,
  insertModelCall,
  spendSince,
  usageSummary,
  type BudgetClass,
  type ModelCall
} from "../../src/store/modelCalls"
import { MemoryLogger } from "../../src/testing/index"
import { closing, planOf, tempDir } from "./support"

function openMigrated(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  return db
}

/** A call that went well, to a made-up model; `fields` says what is otherwise. */
function call(fields: Partial<ModelCall> = {}): ModelCall {
  return {
    id: "call-a",
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    inputTokens: 1_000,
    cachedTokens: 400,
    outputTokens: 50,
    costUsd: 0.003,
    firstTokenMs: 900,
    totalMs: 2_400,
    outcome: "ok",
    errorCode: null,
    at: "2026-12-04T09:00:00.000Z",
    purposeRef: "answer-1",
    budget: "asked",
    ...fields
  }
}

/** Keeps one call for each set of fields, each under an id of its own. */
function keep(db: Db, ...calls: Partial<ModelCall>[]): void {
  calls.forEach((fields, index) => insertModelCall(db, call({ id: `call-${index + 1}`, ...fields })))
}

describe("insertModelCall", () => {
  test.each(BUDGET_CLASSES)("keeps a call as one row, each member in its own column, who it was for among them: %s", (budget) => {
    const db = openMigrated()

    insertModelCall(db, call({ budget }))

    expect(db.all("SELECT * FROM model_call")).toEqual([
      {
        id: "call-a",
        role: "answer.fast",
        provider: "openai",
        model: "made-up-wombat-2",
        input_tokens: 1_000,
        cached_tokens: 400,
        output_tokens: 50,
        cost_usd: 0.003,
        first_token_ms: 900,
        total_ms: 2_400,
        outcome: "ok",
        error_code: null,
        at: "2026-12-04T09:00:00.000Z",
        purpose_ref: "answer-1",
        budget
      }
    ])
  })

  test("refuses a call made for neither the user nor Kuroko by itself, and keeps nothing of it", () => {
    const db = openMigrated()
    const neither = "background" as unknown as BudgetClass

    expect(() => insertModelCall(db, call({ budget: neither }))).toThrow(/CHECK constraint failed/)

    expect(db.all("SELECT id FROM model_call")).toEqual([])
  })

  test("keeps a call that brought no text, has no known price and was made for nothing that has a name", () => {
    const db = openMigrated()

    insertModelCall(db, call({ costUsd: null, firstTokenMs: null, outcome: "timeout", errorCode: "first_token", purposeRef: null }))

    expect(db.all("SELECT cost_usd, first_token_ms, outcome, error_code, purpose_ref FROM model_call")).toEqual([
      { cost_usd: null, first_token_ms: null, outcome: "timeout", error_code: "first_token", purpose_ref: null }
    ])
  })

  test.each(["ok", "error", "cancelled", "timeout", "stalled"] as const)("keeps a call that ended as %s", (outcome) => {
    const db = openMigrated()

    insertModelCall(db, call({ outcome }))

    expect(db.all("SELECT outcome FROM model_call")).toEqual([{ outcome }])
  })

  test("refuses a second call under an id that is taken, and keeps the first", () => {
    const db = openMigrated()
    insertModelCall(db, call({ model: "made-up-wombat-2" }))

    expect(() => insertModelCall(db, call({ model: "made-up-quoll-mini" }))).toThrow(/UNIQUE constraint failed/)

    expect(db.all("SELECT id, model FROM model_call")).toEqual([{ id: "call-a", model: "made-up-wombat-2" }])
  })

  test("refuses a duration that is not a whole number of milliseconds, which the table cannot hold", () => {
    const db = openMigrated()

    expect(() => insertModelCall(db, call({ totalMs: 2_400.5 }))).toThrow(/cannot store REAL value in INTEGER column/)

    expect(db.all("SELECT id FROM model_call")).toEqual([])
  })
})

describe("callTimes", () => {
  test("gives how long each call made for the role took and how it ended, in the order the calls were kept, however each ended", () => {
    const db = openMigrated()
    keep(
      db,
      { role: "classify", totalMs: 640 },
      { role: "answer.fast", totalMs: 2_400 },
      { role: "classify", totalMs: 2_500, outcome: "timeout", errorCode: "overall" },
      { role: "classify", totalMs: 120, outcome: "error", errorCode: "bad_request" }
    )

    expect(callTimes(db, { role: "classify" })).toEqual([
      { totalMs: 640, outcome: "ok" },
      { totalMs: 2_500, outcome: "timeout" },
      { totalMs: 120, outcome: "error" }
    ])
  })

  test("leaves out a call that an open breaker turned away, which was sent to no provider", () => {
    const db = openMigrated()
    keep(db, { role: "classify", totalMs: 640 }, { role: "classify", totalMs: 0, outcome: "error", errorCode: "breaker_open" })

    expect(callTimes(db, { role: "classify" })).toEqual([{ totalMs: 640, outcome: "ok" }])
  })
})

describe("callsMadeFor", () => {
  test("gives what each call made for the purpose used, in the order the calls were kept, however each ended", () => {
    const db = openMigrated()
    keep(
      db,
      { role: "answer.fast", model: "made-up-wombat-2", inputTokens: 1_000, outputTokens: 50, costUsd: 0.003 },
      { role: "classify", purposeRef: "answer-2", inputTokens: 300 },
      {
        role: "classify",
        model: "made-up-quoll-mini",
        inputTokens: 300,
        outputTokens: 4,
        costUsd: null,
        outcome: "timeout",
        errorCode: "overall"
      },
      { role: "embed", model: "made-up-embedding", inputTokens: 12, outputTokens: 0, costUsd: 0.000001, purposeRef: "answer-1" }
    )

    expect(callsMadeFor(db, "answer-1")).toEqual([
      { role: "answer.fast", model: "made-up-wombat-2", inputTokens: 1_000, outputTokens: 50, costUsd: 0.003 },
      { role: "classify", model: "made-up-quoll-mini", inputTokens: 300, outputTokens: 4, costUsd: null },
      { role: "embed", model: "made-up-embedding", inputTokens: 12, outputTokens: 0, costUsd: 0.000001 }
    ])
  })

  test("leaves out a call that an open breaker turned away, which was sent to no provider, and is empty for a purpose of no call", () => {
    const db = openMigrated()
    keep(db, { role: "classify" }, { role: "answer.deep", outcome: "error", errorCode: "breaker_open", costUsd: 0 })

    expect(callsMadeFor(db, "answer-1").map(({ role }) => role)).toEqual(["classify"])
    expect(callsMadeFor(db, "answer-9")).toEqual([])
  })
})

describe("usageSummary", () => {
  const SINCE = "2026-12-01T00:00:00.000Z"

  test("is empty while no call has been kept", () => {
    expect(usageSummary(openMigrated(), { since: SINCE })).toEqual([])
  })

  test("totals the calls, the tokens and the cost of each role on each day", () => {
    const db = openMigrated()
    keep(
      db,
      { inputTokens: 1_000, cachedTokens: 400, outputTokens: 50, costUsd: 0.003 },
      { inputTokens: 2_000, cachedTokens: 0, outputTokens: 150, costUsd: 0.0055, at: "2026-12-04T17:30:00.000Z" },
      { role: "classify", inputTokens: 300, cachedTokens: 0, outputTokens: 4, costUsd: 0.00003 }
    )

    expect(usageSummary(db, { since: SINCE })).toEqual([
      { day: "2026-12-04", role: "answer.fast", calls: 2, inputTokens: 3_000, cachedTokens: 400, outputTokens: 200, costUsd: 0.0085 },
      { day: "2026-12-04", role: "classify", calls: 1, inputTokens: 300, cachedTokens: 0, outputTokens: 4, costUsd: 0.00003 }
    ])
  })

  test("lists the days in order, and the roles of a day by name", () => {
    const db = openMigrated()
    keep(
      db,
      { at: "2026-12-05T08:00:00.000Z", role: "extract" },
      { at: "2026-12-03T08:00:00.000Z", role: "embed" },
      { at: "2026-12-05T09:00:00.000Z", role: "answer.fast" },
      { at: "2026-12-04T08:00:00.000Z", role: "classify" },
      { at: "2026-12-03T10:00:00.000Z", role: "answer.deep" }
    )

    expect(usageSummary(db, { since: SINCE }).map(({ day, role }) => [day, role])).toEqual([
      ["2026-12-03", "answer.deep"],
      ["2026-12-03", "embed"],
      ["2026-12-04", "classify"],
      ["2026-12-05", "answer.fast"],
      ["2026-12-05", "extract"]
    ])
  })

  test("takes a day to be a day in UTC: a call a millisecond before midnight and one at midnight are a day apart", () => {
    const db = openMigrated()
    keep(db, { at: "2026-12-04T23:59:59.999Z" }, { at: "2026-12-05T00:00:00.000Z" })

    expect(usageSummary(db, { since: SINCE }).map(({ day, calls }) => [day, calls])).toEqual([
      ["2026-12-04", 1],
      ["2026-12-05", 1]
    ])
  })

  test("leaves out every call made before `since`, and takes the one made at that very moment", () => {
    const db = openMigrated()
    keep(
      db,
      { at: "2026-12-03T23:59:59.999Z", inputTokens: 7 },
      { at: "2026-12-04T00:00:00.000Z", inputTokens: 11 },
      { at: "2026-12-04T00:00:00.001Z", inputTokens: 13 }
    )

    expect(usageSummary(db, { since: "2026-12-04T00:00:00.000Z" })).toMatchObject([{ day: "2026-12-04", calls: 2, inputTokens: 24 }])
    expect(usageSummary(db, { since: "2026-12-04T00:00:00.001Z" })).toMatchObject([{ day: "2026-12-04", calls: 1, inputTokens: 13 }])
    expect(usageSummary(db, { since: "2026-12-04T00:00:00.002Z" })).toEqual([])
  })

  test("counts a call however it ended", () => {
    const db = openMigrated()
    const unfinished = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 }
    keep(
      db,
      { outcome: "ok", inputTokens: 1_000 },
      { outcome: "error", ...unfinished },
      { outcome: "cancelled", ...unfinished },
      { outcome: "timeout", ...unfinished },
      { outcome: "stalled", ...unfinished }
    )

    expect(usageSummary(db, { since: SINCE })).toMatchObject([{ calls: 5, inputTokens: 1_000 }])
  })

  test("leaves out a call that an open breaker turned away, which was sent to no provider, and a role of which no other call is kept", () => {
    const db = openMigrated()
    const nothingUsed = { inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0 }
    const turnedAway = { ...nothingUsed, outcome: "error", errorCode: "breaker_open" } as const
    const failed = { ...nothingUsed, outcome: "error", errorCode: "unavailable" } as const
    keep(db, { inputTokens: 1_000 }, failed, turnedAway, turnedAway, { ...turnedAway, role: "classify" })

    expect(usageSummary(db, { since: SINCE })).toMatchObject([{ role: "answer.fast", calls: 2, inputTokens: 1_000 }])
    expect(usageSummary(db, { since: SINCE })).toHaveLength(1)
  })

  test("gives the cost of the calls whose price is known, and no cost at all where none is", () => {
    const db = openMigrated()
    keep(db, { costUsd: 0.25 }, { costUsd: null }, { costUsd: 0.5 }, { role: "extract", costUsd: null }, { role: "extract", costUsd: null })

    expect(usageSummary(db, { since: SINCE }).map(({ role, calls, costUsd }) => [role, calls, costUsd])).toEqual([
      ["answer.fast", 3, 0.75],
      ["extract", 2, null]
    ])
  })

  // The plan is of a search of the test's own: it holds the index and what the index serves, not the summary's own statement.
  test("has an index to go through: a search for the calls made since a moment is served by the one on their time", () => {
    const db = openMigrated()

    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT role FROM model_call WHERE at >= ?", SINCE)

    expect(plan.map((step) => step.detail)).toEqual([expect.stringMatching(/^SEARCH model_call USING INDEX model_call_at /)])
  })
})

describe("spendSince", () => {
  const SINCE = "2026-12-04T08:00:00.000Z"

  test("is nothing while no call has been kept", () => {
    expect(spendSince(openMigrated(), "unprompted", SINCE)).toEqual({ costUsd: 0, unpriced: 0, firstAt: null })
  })

  test("sums the known costs of the calls that began after `since`, and leaves out the one that began at that very moment", () => {
    const db = openMigrated()
    keep(
      db,
      { budget: "unprompted", at: "2026-12-04T07:59:59.999Z", costUsd: 4 },
      { budget: "unprompted", at: SINCE, costUsd: 2 },
      { budget: "unprompted", at: "2026-12-04T08:00:00.001Z", costUsd: 1 },
      { budget: "unprompted", at: "2026-12-04T09:30:00.000Z", costUsd: 0.25 }
    )

    expect(spendSince(db, "unprompted", SINCE)).toEqual({ costUsd: 1.25, unpriced: 0, firstAt: "2026-12-04T08:00:00.001Z" })
  })

  test.each([
    ["asked", "unprompted"],
    ["unprompted", "asked"]
  ] as const)("sums the calls of the class %s alone, never one of the class %s", (budget, other) => {
    const db = openMigrated()
    keep(db, { budget: other, at: "2026-12-04T08:30:00.000Z", costUsd: 2 }, { budget, costUsd: 0.5 }, { budget, costUsd: 0.25 })

    expect(spendSince(db, budget, SINCE)).toEqual({ costUsd: 0.75, unpriced: 0, firstAt: "2026-12-04T09:00:00.000Z" })
  })

  test("counts the calls whose cost is not known apart, and never in the sum", () => {
    const db = openMigrated()
    const unknown = { budget: "unprompted", costUsd: null } as const
    keep(db, { ...unknown, outcome: "timeout", errorCode: "overall" }, { ...unknown, model: "made-up-unlisted-embedding" })
    const unpricedAlone = spendSince(db, "unprompted", SINCE)

    keep(db, { id: "call-priced", budget: "unprompted", costUsd: 0.5 })

    expect(unpricedAlone).toEqual({ costUsd: 0, unpriced: 2, firstAt: null })
    expect(spendSince(db, "unprompted", SINCE)).toEqual({ costUsd: 0.5, unpriced: 2, firstAt: "2026-12-04T09:00:00.000Z" })
  })

  test("leaves out a call an open breaker turned away, which reached no provider, and counts one that failed there", () => {
    const db = openMigrated()
    const nothingKnown = { budget: "unprompted", inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null } as const
    keep(
      db,
      { ...nothingKnown, outcome: "error", errorCode: "breaker_open" },
      { ...nothingKnown, outcome: "error", errorCode: "breaker_open", at: "2026-12-04T08:30:00.000Z" },
      { ...nothingKnown, outcome: "error", errorCode: "unavailable" }
    )

    expect(spendSince(db, "unprompted", SINCE)).toEqual({ costUsd: 0, unpriced: 1, firstAt: null })
  })

  // Only a call that cost something lowers the sum as it leaves the window, so the earlier ones say nothing of when it falls.
  test("takes the earliest start of a call that cost more than nothing, passing over earlier calls of no cost and of none known", () => {
    const db = openMigrated()
    keep(
      db,
      { budget: "unprompted", at: "2026-12-04T08:00:00.001Z", costUsd: 0 },
      { budget: "unprompted", at: "2026-12-04T08:00:00.002Z", costUsd: null },
      { budget: "unprompted", at: "2026-12-04T08:00:00.004Z", costUsd: 0.25 },
      { budget: "unprompted", at: "2026-12-04T08:00:00.003Z", costUsd: 0.5 }
    )

    expect(spendSince(db, "unprompted", SINCE)).toEqual({ costUsd: 0.75, unpriced: 1, firstAt: "2026-12-04T08:00:00.003Z" })
  })

  test("reads the index of who each call was for alone, and no row of the table", () => {
    const db = openMigrated()

    const plan = planOf(db, (noting) => spendSince(noting, "unprompted", SINCE))

    expect(plan).toBe("SEARCH model_call USING COVERING INDEX model_call_budget (budget=? AND at>?)")
  })
})
