import { describe, expect, test } from "vitest"
import type { CostOf } from "../../src/models/config"
import { createMeter, type MeteredCall, type Meter } from "../../src/models/meter"
import { seededRandom } from "../../src/platform/random"
import { BUDGET_CLASSES, openStore, type Db } from "../../src/store"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { closing } from "../store/support"
import { calls, madeUpCost, START } from "./support"

/** A meter over a migrated database of the test's own. It prices a call as the test says, by a made-up price otherwise. */
function setup(costOf: CostOf = madeUpCost): { db: Db; clock: FakeClock; logger: MemoryLogger; meter: Meter } {
  const clock = new FakeClock(START)
  const logger = new MemoryLogger()
  const db = closing(openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
  return { db, clock, logger, meter: createMeter({ db, clock, random: seededRandom(1), logger, costOf }) }
}

/** A fast answer that went well; `fields` says what is otherwise. */
function metered(fields: Partial<MeteredCall> = {}): MeteredCall {
  return {
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    usage: { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 80 },
    cost: "priced",
    startedAt: START + 5_000,
    firstTokenMs: 900,
    totalMs: 2_400,
    outcome: "ok",
    errorCode: null,
    purposeRef: "answer-1",
    budget: "asked",
    ...fields
  }
}

describe("the meter", () => {
  test("keeps a call as one row: what it used and cost, how long it took, how it ended, when it began and what it was for", () => {
    const { db, meter } = setup()

    meter.record(metered())

    expect(calls(db)).toEqual([
      {
        role: "answer.fast",
        provider: "openai",
        model: "made-up-wombat-2",
        inputTokens: 1_200,
        cachedTokens: 1_000,
        outputTokens: 80,
        costUsd: 1.28,
        firstTokenMs: 900,
        totalMs: 2_400,
        outcome: "ok",
        errorCode: null,
        at: "2026-12-04T09:00:05.000Z",
        purposeRef: "answer-1",
        budget: "asked"
      }
    ])
  })

  test.each(BUDGET_CLASSES)("keeps who a call was for with its row: %s", (budget) => {
    const { db, meter } = setup()

    meter.record(metered({ budget }))

    expect(calls(db).map((call) => call.budget)).toEqual([budget])
  })

  test("asks the catalog what the call cost, by its provider, its model and all it used, and keeps the answer as it is", () => {
    const asked: Parameters<CostOf>[] = []
    const { db, meter } = setup((...call) => {
      asked.push(call)
      return 0.004321
    })

    meter.record(metered({ provider: "anthropic", model: "made-up-bilby-5" }))

    expect(asked).toEqual([
      ["anthropic", "made-up-bilby-5", { inputTokens: 1_200, cachedInputTokens: 1_000, cacheWriteTokens: 0, outputTokens: 80 }]
    ])
    expect(calls(db)).toMatchObject([{ provider: "anthropic", model: "made-up-bilby-5", costUsd: 0.004321 }])
  })

  test("keeps a call the catalog has no price for without a cost, which is not the same as a call that cost nothing", () => {
    const { db, logger, meter } = setup()

    meter.record(metered({ model: "made-up-unlisted" }))
    meter.record(metered({ usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } }))

    expect(calls(db).map((call) => [call.model, call.inputTokens, call.costUsd])).toEqual([
      ["made-up-unlisted", 1_200, null],
      ["made-up-wombat-2", 0, 0]
    ])
    expect(logger.records).toEqual([])
  })

  test("keeps a call no provider gave a count of without a cost, and asks the catalog nothing: what it cost cannot be told", () => {
    const asked: Parameters<CostOf>[] = []
    const { db, meter } = setup((...call) => {
      asked.push(call)
      return 0
    })
    const usage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }

    meter.record(metered({ usage, cost: "unknown", outcome: "stalled" }))

    expect(calls(db)).toMatchObject([{ inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: null, outcome: "stalled" }])
    expect(asked).toEqual([])
  })

  test("keeps a call the provider counted and does not bill with its tokens, at a cost of nothing", () => {
    const { db, meter } = setup()

    meter.record(metered({ cost: "free", outcome: "error", errorCode: "refused" }))
    meter.record(metered({ model: "made-up-unlisted", cost: "free", outcome: "error", errorCode: "refused" }))

    expect(calls(db).map((call) => [call.model, call.inputTokens, call.cachedTokens, call.outputTokens, call.costUsd])).toEqual([
      ["made-up-wombat-2", 1_200, 1_000, 80, 0],
      ["made-up-unlisted", 1_200, 1_000, 80, 0]
    ])
  })

  test("gives every row an id of its own, made from the clock and the random source it was handed", () => {
    const { db, clock, meter } = setup()

    meter.record(metered())
    clock.advance(1_000)
    meter.record(metered())

    const ids = db.all<{ id: string }>("SELECT id FROM model_call ORDER BY rowid").map((row) => row.id)
    expect(ids).toEqual([expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/), expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/)])
    expect(new Set(ids).size).toBe(2)
    expect(ids).toEqual([...ids].sort())
  })

  test("keeps a call that brought no text and was made for nothing that has a name", () => {
    const { db, meter } = setup()

    meter.record(metered({ firstTokenMs: null, outcome: "timeout", errorCode: "first_token", purposeRef: undefined }))

    expect(calls(db)).toMatchObject([{ firstTokenMs: null, outcome: "timeout", errorCode: "first_token", purposeRef: null }])
  })

  test("keeps an embedding under its own role, with no output and no first piece of text", () => {
    const { db, meter } = setup()
    const usage = { inputTokens: 5_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }

    meter.record(metered({ role: "embed", model: "made-up-numbat-embedding", usage, firstTokenMs: null }))

    expect(calls(db)).toMatchObject([
      { role: "embed", inputTokens: 5_000, cachedTokens: 0, outputTokens: 0, costUsd: 5, firstTokenMs: null }
    ])
  })

  test("rounds a duration to whole milliseconds, which is what the table holds", () => {
    const { db, meter } = setup()

    meter.record(metered({ firstTokenMs: 899.6, totalMs: 2_400.4 }))

    expect(calls(db)).toMatchObject([{ firstTokenMs: 900, totalMs: 2_400 }])
  })

  test("dates a row by when its call began, not by when the row was written", () => {
    const { db, clock, meter } = setup()
    clock.advance(60_000)

    meter.record(metered({ startedAt: START + 30_000 }))

    expect(calls(db)).toMatchObject([{ at: "2026-12-04T09:00:30.000Z" }])
  })

  // A call must end as it ended: the reader of a reply is not failed because the row that measures it could not be written.
  test("does not fail a call whose row cannot be written: it logs which call, and why by the error's name alone", () => {
    const { db, logger, meter } = setup()
    db.close()

    expect(() => meter.record(metered())).not.toThrow()

    expect(logger.records).toEqual([
      {
        level: "error",
        scope: "models",
        event: "meter_failed",
        fields: { role: "answer.fast", provider: "openai", model: "made-up-wombat-2", error: "Error", code: "ERR_INVALID_STATE" }
      }
    ])
  })

  test("does not fail a call the catalog could not price either, and goes on keeping the calls after it", () => {
    const { db, logger, meter } = setup((_provider, model, usage) => {
      if (model === "made-up-unpriceable") throw new TypeError("made-up fault in a price list")
      return madeUpCost(_provider, model, usage)
    })

    expect(() => meter.record(metered({ model: "made-up-unpriceable" }))).not.toThrow()
    meter.record(metered({ purposeRef: "answer-2" }))

    expect(calls(db).map((call) => call.purposeRef)).toEqual(["answer-2"])
    expect(logger.records).toMatchObject([
      { level: "error", event: "meter_failed", fields: { model: "made-up-unpriceable", error: "TypeError" } }
    ])
  })
})
