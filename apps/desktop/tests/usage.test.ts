import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { METHODS, STT_PROVIDER_NAME_SCHEMA, type MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { CoreQuery } from "../src/renderer/lib/coreQuery"
import { unreadOf } from "../src/renderer/lib/unread"
import {
  budgetWords,
  byProvider,
  byRole,
  costInWords,
  durationInDigits,
  readingInWords,
  usageAndBudgetRead,
  usageRead,
  usageSince
} from "../src/renderer/lib/usage"
import type { CoreCallReply } from "../src/shared/ipc"

type Summary = MethodResult<"usage.summary">
type DayUsage = Summary["usage"][number]
type DaySpeech = Summary["speech"][number]
type Standing = MethodResult<"usage.budget">

const RUNNING = { state: "ready", reason: "connected" } as const

/** What the calls for one role used on one day: one call that used nothing and cost nothing, unless the test says more. */
function used(day: string, role: string, more: Partial<DayUsage> = {}): DayUsage {
  return { day, role, calls: 1, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, ...more }
}

/** What the streams of one provider came to on one day: one that was sent nothing and cost nothing, unless the test says more. */
function streamed(day: string, provider: string, more: Partial<DaySpeech> = {}): DaySpeech {
  return { day, provider, streams: 1, openMs: 0, audioMs: 0, costUsd: 0, ...more }
}

/** An answer of the core's, which has to be one the protocol takes. */
function summary(...usage: DayUsage[]): Summary {
  return METHODS["usage.summary"].result.parse({ usage, speech: [] })
}

/** An answer of a core that opened streams and called no model, which has to be one the protocol takes. */
function heard(...speech: DaySpeech[]): Summary {
  return METHODS["usage.summary"].result.parse({ usage: [], speech })
}

/** Where the cap of a core stands: as new, with nothing spent and nothing paused, unless the test says more; one the protocol takes. */
function standing(more: Partial<Standing> = {}): Standing {
  return METHODS["usage.budget"].result.parse({
    capUsd: 5,
    unpromptedUsd: 0,
    unpricedCalls: 0,
    askedUsd: 0,
    speechUsd: 0,
    paused: null,
    ...more
  })
}

describe("since when the Usage section counts", () => {
  it("is the first moment of today, and of the day six days before it, by this machine's clock", () => {
    expect(usageSince(new Date(2026, 11, 5, 15, 30))).toEqual({
      today: new Date(2026, 11, 5).toISOString(),
      week: new Date(2026, 10, 29).toISOString()
    })
  })

  it("is the same from the first moment of a day to its last", () => {
    const first = usageSince(new Date(2026, 11, 5, 0, 0, 0, 0))

    expect(usageSince(new Date(2026, 11, 5, 23, 59, 59, 999))).toEqual(first)
    expect(usageSince(new Date(2026, 11, 6, 0, 0, 0, 0))).not.toEqual(first)
  })

  it("counts the days back by the calendar, across the end of a month and of a year", () => {
    expect(usageSince(new Date(2027, 0, 3, 9, 0)).week).toBe(new Date(2026, 11, 28).toISOString())
    expect(usageSince(new Date(2027, 2, 2, 9, 0)).week).toBe(new Date(2027, 1, 24).toISOString())
  })

  it("is a time the protocol takes for the call", () => {
    const { today, week } = usageSince(new Date(2026, 11, 5, 15, 30))

    for (const since of [today, week]) expect(METHODS["usage.summary"].params.safeParse({ since }).success).toBe(true)
  })
})

describe("what the model calls used, by role", () => {
  it("is nothing for a core that made no call", () => {
    expect(byRole(summary().usage)).toEqual([])
  })

  it("is each role's days as one row: its calls and its tokens added up", () => {
    const { usage } = summary(
      used("2026-12-03", "answer.fast", { calls: 2, inputTokens: 4_000, cachedTokens: 1_000, outputTokens: 300, costUsd: 0.01 }),
      used("2026-12-04", "answer.fast", { calls: 5, inputTokens: 9_500, cachedTokens: 6_000, outputTokens: 720, costUsd: 0.0215 }),
      used("2026-12-05", "answer.fast", { calls: 1, inputTokens: 2_100, cachedTokens: 0, outputTokens: 95, costUsd: 0.004 })
    )

    const [fast, ...others] = byRole(usage)

    expect(others).toEqual([])
    expect(fast).toMatchObject({ role: "answer.fast", calls: 8, inputTokens: 15_600, cachedTokens: 7_000, outputTokens: 1_115 })
    expect(fast.costUsd).toBeCloseTo(0.0355, 10)
  })

  // The core's own sum for a day is of the calls whose cost it knows, and null when it knows none.
  it("has the cost of the days that have one, and none only when no day has", () => {
    const { usage } = summary(
      used("2026-12-04", "answer.fast", { costUsd: null }),
      used("2026-12-05", "answer.fast", { costUsd: 0.25 }),
      used("2026-12-04", "embed", { costUsd: 0.5 }),
      used("2026-12-05", "embed", { costUsd: null }),
      used("2026-12-04", "extract", { costUsd: null }),
      used("2026-12-05", "extract", { costUsd: null }),
      used("2026-12-05", "classify", { costUsd: 0 })
    )

    expect(byRole(usage).map(({ role, costUsd }) => [role, costUsd])).toEqual([
      ["answer.fast", 0.25],
      ["classify", 0],
      ["extract", null],
      ["embed", 0.5]
    ])
  })

  it("names each role as the Models section does, in that section's order, whatever order the core sent them in", () => {
    const { usage } = summary(
      used("2026-12-05", "answer.deep"),
      used("2026-12-05", "answer.fast"),
      used("2026-12-05", "classify"),
      used("2026-12-05", "embed"),
      used("2026-12-05", "extract")
    )

    expect(byRole(usage).map(({ label }) => label)).toEqual([
      "Fast answers",
      "Deep answers",
      "Classifying",
      "Reading for search",
      "Embedding"
    ])
  })

  // The protocol takes any name for a role, so a core can count calls under one this window was not written for.
  it("lists a role it has no words for under the core's own name, after the others", () => {
    const { usage } = summary(
      used("2026-12-04", "zeta.made.up", { calls: 2 }),
      used("2026-12-05", "constructor"),
      used("2026-12-05", "answer.fast"),
      used("2026-12-05", "zeta.made.up", { calls: 3 })
    )

    expect(byRole(usage).map(({ label, calls }) => [label, calls])).toEqual([
      ["Fast answers", 1],
      ["constructor", 1],
      ["zeta.made.up", 5]
    ])
  })
})

describe("what the speech-to-text streams came to, by provider", () => {
  it("is nothing for a core that opened no stream", () => {
    expect(byProvider(heard().speech)).toEqual([])
  })

  it("is each provider's days as one row: its streams, its time open and the audio it was sent added up", () => {
    const { speech } = heard(
      streamed("2026-12-04", "deepgram", { streams: 2, openMs: 3_600_000, audioMs: 3_540_000, costUsd: 0.2832 }),
      streamed("2026-12-05", "assemblyai", { streams: 4, openMs: 7_200_000, audioMs: 7_140_000, costUsd: 0.6 }),
      streamed("2026-12-05", "deepgram", { streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.0036 })
    )

    // A row is of a period, so it holds no day, whether it is of one day or of several.
    expect(byProvider(speech)).toEqual([
      { provider: "assemblyai", label: "AssemblyAI", streams: 4, openMs: 7_200_000, audioMs: 7_140_000, costUsd: 0.6 },
      { provider: "deepgram", label: "Deepgram", streams: 3, openMs: 3_660_000, audioMs: 3_585_000, costUsd: expect.closeTo(0.2868, 10) }
    ])
  })

  // The core's own sum for a day is of the streams whose cost it knows, and null when it knows none.
  it("has the cost of the days that have one, and none only when no day has", () => {
    const { speech } = heard(
      streamed("2026-12-04", "assemblyai", { costUsd: null }),
      streamed("2026-12-05", "assemblyai", { costUsd: 0.25 }),
      streamed("2026-12-04", "deepgram", { costUsd: 0.5 }),
      streamed("2026-12-05", "deepgram", { costUsd: null }),
      streamed("2026-12-04", "alpha-made-up", { costUsd: null }),
      streamed("2026-12-05", "alpha-made-up", { costUsd: null }),
      streamed("2026-12-05", "zeta-made-up", { costUsd: 0 })
    )

    expect(byProvider(speech).map(({ provider, costUsd }) => [provider, costUsd])).toEqual([
      ["assemblyai", 0.25],
      ["deepgram", 0.5],
      ["alpha-made-up", null],
      ["zeta-made-up", 0]
    ])
  })

  it("names each provider the protocol's setting takes, in the setting's order, whatever order the core sent them in", () => {
    const names = STT_PROVIDER_NAME_SCHEMA.options
    const { speech } = heard(...names.toReversed().map((name) => streamed("2026-12-05", name)))

    expect(byProvider(speech).map(({ provider }) => provider)).toEqual(names)
    expect(byProvider(speech).map(({ label }) => label)).toEqual(["AssemblyAI", "Deepgram"])
  })

  // The protocol takes any name for a provider, so a core can count streams under one this window was not written for.
  it("lists a provider it has no words for under the core's own name, after the others", () => {
    const { speech } = heard(
      streamed("2026-12-04", "zeta-made-up", { streams: 2 }),
      streamed("2026-12-05", "constructor"),
      streamed("2026-12-05", "deepgram"),
      streamed("2026-12-05", "zeta-made-up", { streams: 3 })
    )

    expect(byProvider(speech).map(({ label, streams }) => [label, streams])).toEqual([
      ["Deepgram", 1],
      ["constructor", 1],
      ["zeta-made-up", 5]
    ])
  })
})

describe("how long something lasted, in digits", () => {
  it.each([
    [0, "0:00"],
    [999, "0:00"],
    [1_000, "0:01"],
    [45_000, "0:45"],
    [59_999, "0:59"],
    [60_000, "1:00"],
    [90_000, "1:30"],
    [3_599_999, "59:59"]
  ])("is minutes and seconds under an hour, with a part of a second left out: %i ms is %s", (ms, digits) => {
    expect(durationInDigits(ms)).toBe(digits)
  })

  it.each([
    [3_600_000, "1:00:00"],
    [3_723_000, "1:02:03"],
    [180_000_000, "50:00:00"]
  ])("has the hours before them from an hour on, however many they are: %i ms is %s", (ms, digits) => {
    expect(durationInDigits(ms)).toBe(digits)
  })

  // The audio a stream was sent and the time it was open differ by seconds, which whole minutes would not show.
  it("tells apart two lengths that in words would read as 59 minutes and as 1 hour", () => {
    expect([3_598_000, 3_603_000].map(durationInDigits)).toEqual(["59:58", "1:00:03"])
  })
})

describe("a cost in words", () => {
  it("is in dollars, to a hundredth of a cent", () => {
    expect(costInWords(0.0042)).toBe("$0.0042")
    expect(costInWords(0.04208)).toBe("$0.0421")
    expect(costInWords(3)).toBe("$3.0000")
    expect(costInWords(1_234.5)).toBe("$1,234.5000")
  })

  it("is unknown where the core gave none, which is not the same as nothing", () => {
    expect(costInWords(null)).toBe("Unknown")
    expect(costInWords(0)).toBe("$0.0000")
  })

  // Rounded, such a cost would read as that of a call that was free, or as more than it is.
  it("is said to be under the least that is shown, for a cost that is smaller and not nothing", () => {
    expect(costInWords(0.0000002)).toBe("< $0.0001")
    expect(costInWords(0.000099)).toBe("< $0.0001")
    expect(costInWords(0.0001)).toBe("$0.0001")
  })
})

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** One of the section's calls, which the test answers when it chooses, as the bridge would. */
function call<M extends "usage.summary" | "usage.budget" = "usage.summary">() {
  let resolve: (reply: CoreCallReply<M>) => void = () => {}
  const query = new CoreQuery<M>(() => new Promise((answer) => (resolve = answer)))
  query.coreIs("ready")
  async function answer(reply: CoreCallReply<M>): Promise<void> {
    resolve(reply)
    await settle()
  }
  return { query, answer }
}

describe("what the Usage section has of its two calls", () => {
  const TODAY = summary(used("2026-12-05", "answer.fast", { calls: 2, inputTokens: 900, costUsd: 0.002 }))
  const WEEK = summary(
    used("2026-12-01", "answer.fast", { calls: 4, inputTokens: 2_000, costUsd: 0.005 }),
    used("2026-12-05", "answer.fast", { calls: 2, inputTokens: 900, costUsd: 0.002 }),
    used("2026-12-02", "embed", { calls: 9, inputTokens: 40_000, costUsd: null })
  )

  it("is nothing until both are answered, and then each period by role", async () => {
    const today = call()
    const week = call()
    const read = () => usageRead(today.query.answer(), week.query.answer())
    expect(unreadOf(RUNNING, read())).toEqual({ kind: "loading", words: "Loading…" })

    await week.answer({ ok: true, result: WEEK })
    expect(unreadOf(RUNNING, read())).toEqual({ kind: "loading", words: "Loading…" })

    await today.answer({ ok: true, result: TODAY })
    expect(unreadOf(RUNNING, read())).toBeNull()
    expect(read().data).toEqual({
      today: [{ role: "answer.fast", label: "Fast answers", calls: 2, inputTokens: 900, cachedTokens: 0, outputTokens: 0, costUsd: 0.002 }],
      week: [
        { role: "answer.fast", label: "Fast answers", calls: 6, inputTokens: 2_900, cachedTokens: 0, outputTokens: 0, costUsd: 0.007 },
        { role: "embed", label: "Embedding", calls: 9, inputTokens: 40_000, cachedTokens: 0, outputTokens: 0, costUsd: null }
      ],
      speech: { today: [], week: [] }
    })
  })

  it("has what speech-to-text came to in each period, by provider, once both are answered", async () => {
    const today = call()
    const week = call()
    const read = () => usageRead(today.query.answer(), week.query.answer())

    await today.answer({
      ok: true,
      result: heard(streamed("2026-12-05", "deepgram", { streams: 2, openMs: 120_000, audioMs: 90_000, costUsd: 0.0072 }))
    })
    expect(read().data).toBeNull()

    await week.answer({
      ok: true,
      result: heard(
        streamed("2026-12-01", "deepgram", { streams: 4, openMs: 7_200_000, audioMs: 7_080_000, costUsd: 0.5664 }),
        streamed("2026-12-02", "assemblyai", { streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.005 }),
        streamed("2026-12-05", "deepgram", { streams: 2, openMs: 120_000, audioMs: 90_000, costUsd: 0.0072 })
      )
    })
    expect(unreadOf(RUNNING, read())).toBeNull()
    expect(read().data?.speech).toEqual({
      today: [{ provider: "deepgram", label: "Deepgram", streams: 2, openMs: 120_000, audioMs: 90_000, costUsd: 0.0072 }],
      week: [
        { provider: "assemblyai", label: "AssemblyAI", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.005 },
        { provider: "deepgram", label: "Deepgram", streams: 6, openMs: 7_320_000, audioMs: 7_170_000, costUsd: expect.closeTo(0.5736, 10) }
      ]
    })
  })

  it("is what went wrong with either call, by its code, when one of them failed", async () => {
    const today = call()
    const week = call()
    await today.answer({ ok: true, result: TODAY })

    await week.answer({ ok: false, error: { code: "internal", messageKey: "errors.madeUp" } })

    const read = usageRead(today.query.answer(), week.query.answer())
    expect(read.data).toBeNull()
    expect(unreadOf(RUNNING, read)).toEqual({ kind: "failed", words: "Kuroko couldn't do that (internal). Try again in a moment." })
  })

  it("keeps what was read beside a later failure, and is whole again once the call is answered", async () => {
    const today = call()
    const week = call()
    await today.answer({ ok: true, result: TODAY })
    await week.answer({ ok: true, result: WEEK })

    today.query.reload()
    await today.answer({ ok: false, error: { code: "unavailable" } })
    const failed = usageRead(today.query.answer(), week.query.answer())
    expect(failed.data?.week).toHaveLength(2)
    expect(unreadOf(RUNNING, failed)).toEqual({ kind: "failed", words: "Kuroko's core is not running right now. Try again in a moment." })

    today.query.reload()
    await today.answer({ ok: true, result: summary() })
    const again = usageRead(today.query.answer(), week.query.answer())
    expect(again.data?.today).toEqual([])
    expect(unreadOf(RUNNING, again)).toBeNull()
  })

  // What was read of the core that went stays on screen, under the words that say the core is away.
  it("is that the core is not running while it is away, over what was read before", async () => {
    const today = call()
    const week = call()
    await today.answer({ ok: true, result: TODAY })
    await week.answer({ ok: true, result: WEEK })

    today.query.coreIs("restarting")
    week.query.coreIs("restarting")

    const read = usageRead(today.query.answer(), week.query.answer())
    expect(read.data?.today).toHaveLength(1)
    expect(unreadOf({ state: "restarting", reason: "process_exited" }, read)).toEqual({
      kind: "away",
      words: "Kuroko's core is not running: Kuroko is starting it again. What it holds shows here once it runs."
    })
  })
})

describe("what the Usage section has of its calls once the cap's is beside the two periods'", () => {
  const DAY = summary(used("2026-12-05", "answer.fast", { calls: 2, inputTokens: 900, costUsd: 0.002 }))

  /** Both periods answered, the cap's call still to be, and what the section then has of the three. */
  async function periodsAnswered() {
    const today = call()
    const week = call()
    const budget = call<"usage.budget">()
    await today.answer({ ok: true, result: DAY })
    await week.answer({ ok: true, result: DAY })
    return { budget, read: () => usageAndBudgetRead(usageRead(today.query.answer(), week.query.answer()), budget.query.answer()) }
  }

  it("is nothing while the cap's call is still to be answered, though both periods are, and whole once it is", async () => {
    const { budget, read } = await periodsAnswered()
    expect(unreadOf(RUNNING, read())).toEqual({ kind: "loading", words: "Loading…" })

    await budget.answer({ ok: true, result: standing() })

    expect(unreadOf(RUNNING, read())).toBeNull()
    expect(read().data?.today).toHaveLength(1)
  })

  it("is what went wrong with the cap's call, by its code, when that call alone failed", async () => {
    const { budget, read } = await periodsAnswered()

    await budget.answer({ ok: false, error: { code: "internal", messageKey: "errors.madeUp" } })

    expect(unreadOf(RUNNING, read())).toEqual({ kind: "failed", words: "Kuroko couldn't do that (internal). Try again in a moment." })
  })

  it("keeps both periods beside a later failure of the cap's call, and says what went wrong with it", async () => {
    const { budget, read } = await periodsAnswered()
    await budget.answer({ ok: true, result: standing() })

    budget.query.reload()
    await budget.answer({ ok: false, error: { code: "unavailable" } })

    expect(read().data?.week).toHaveLength(1)
    expect(unreadOf(RUNNING, read())).toEqual({ kind: "failed", words: "Kuroko's core is not running right now. Try again in a moment." })
  })
})

/** What Usage says while nothing is paused, and why something is, each the whole of its line. */
const NOTHING_PAUSED =
  "What Kuroko did by itself in the last 24 hours is under the cap. The cap holds that work: embedding new and changed items and reading what people write and say for search, judging the other side's questions and preparing their suggestions while suggestions are on, and searching further for an answer. None of it runs on a model Kuroko has no price for."
const PAUSED_OVER_CAP =
  "Paused: what Kuroko did by itself in the last 24 hours reached the cap, so it is not embedding new or changed items or reading what people write and say for search, and search finds those items by their words alone. Meanwhile no question of the other side is judged, no suggestion is prepared and no answer is searched further. Embedding and the reading of what people write and say go on by themselves as that spending passes out of the last 24 hours. Answers you ask for are still given, with no further search, and listening is never paused."
const PAUSED_UNPRICED =
  "Paused: Kuroko has no price for the embedding model in use, so the cap could not count what embedding costs, and Kuroko is not embedding new or changed items: search finds them by their words alone. Meanwhile no suggestion is prepared and no answer is searched further. Under Models, choose Default for Embedding, or a model Kuroko has a price for. Answers you ask for are still given, with no further search, and listening is never paused."

describe("what Usage says of the cap on what Kuroko spends by itself", () => {
  it("is, for a core that spent nothing, a cap of five dollars that nothing counted toward, nothing spent beside it, and nothing paused", () => {
    expect(budgetWords(standing())).toEqual({
      cap: "Kuroko may spend $5.00 in any 24 hours on work it does by itself. In the last 24 hours that work cost $0.0000.",
      beside: "Not counted toward that: answers and searches you asked for cost $0.0000, and speech-to-text $0.0000.",
      unpriced: null,
      paused: NOTHING_PAUSED
    })
  })

  it.each([
    [0, "$0.00"],
    [0.001, "$0.001"],
    [0.0001, "$0.0001"],
    [0.00001, "$0.00"],
    [1_000, "$1,000.00"]
  ])("gives the cap to the cent, and finer where it was set finer, to a hundredth of a cent at most: %s dollars is %s", (capUsd, words) => {
    // A cap of 0 is reached with nothing spent, and the core says so.
    const paused = capUsd === 0 ? "over_cap" : null
    expect(budgetWords(standing({ capUsd, paused })).cap).toBe(
      `Kuroko may spend ${words} in any 24 hours on work it does by itself. In the last 24 hours that work cost $0.0000.`
    )
  })

  it("gives each sum in its place as the section gives every cost: to a hundredth of a cent, and as less than that where it is less", () => {
    const one = budgetWords(standing({ unpromptedUsd: 1.23456, askedUsd: 0.00004, speechUsd: 0.6 }))
    expect(one.cap).toBe("Kuroko may spend $5.00 in any 24 hours on work it does by itself. In the last 24 hours that work cost $1.2346.")
    expect(one.beside).toBe("Not counted toward that: answers and searches you asked for cost < $0.0001, and speech-to-text $0.6000.")

    const other = budgetWords(standing({ unpromptedUsd: 0.00004, askedUsd: 0.6, speechUsd: 1.23456 }))
    expect(other.cap).toBe(
      "Kuroko may spend $5.00 in any 24 hours on work it does by itself. In the last 24 hours that work cost < $0.0001."
    )
    expect(other.beside).toBe("Not counted toward that: answers and searches you asked for cost $0.6000, and speech-to-text $1.2346.")
  })

  it("counts the calls of that work whose cost Kuroko could not tell, and says nothing of them when there were none", () => {
    const unpriced = (unpricedCalls: number): string | null => budgetWords(standing({ unpricedCalls })).unpriced

    expect(unpriced(0)).toBeNull()
    expect(unpriced(1)).toBe("Calls of that work whose cost Kuroko could not tell, and so could not count: 1.")
    expect(unpriced(3)).toBe("Calls of that work whose cost Kuroko could not tell, and so could not count: 3.")
    expect(unpriced(1_234)).toBe("Calls of that work whose cost Kuroko could not tell, and so could not count: 1,234.")
  })

  it("says that what Kuroko did by itself is under the cap while nothing is paused, however near the cap the spending is", () => {
    expect(budgetWords(standing({ unpromptedUsd: 4.9999 })).paused).toBe(NOTHING_PAUSED)
  })

  it("says, once the cap is reached, that new items are not embedded and what people write and say is not read for facts, and that both go on by themselves as that spending passes", () => {
    expect(budgetWords(standing({ unpromptedUsd: 5, paused: "over_cap" })).paused).toBe(PAUSED_OVER_CAP)
  })

  it("says, while Kuroko has no price for the embedding model, why new items are not embedded and what to choose under Models", () => {
    expect(budgetWords(standing({ paused: "unpriced_model" })).paused).toBe(PAUSED_UNPRICED)
  })

  // Nothing that passes out of the 24 hours ends a pause at a cap of 0: only a raised cap does.
  it("says, at a cap of 0 and at no other, that nothing new is embedded and nothing people write and say is read for facts until the cap is raised", () => {
    expect(budgetWords(standing({ capUsd: 0, paused: "over_cap" })).paused).toBe(
      "Paused: the cap is $0.00, so Kuroko embeds nothing new or changed and does not read what people write and say for search by itself until the cap is raised, and search finds new items by their words alone. Meanwhile no question of the other side is judged, no suggestion is prepared and no answer is searched further. Answers you ask for are still given, with no further search, and listening is never paused."
    )
    expect(budgetWords(standing({ capUsd: 0.0001, unpromptedUsd: 0.0001, paused: "over_cap" })).paused).toBe(PAUSED_OVER_CAP)
  })
})

describe("what Usage says of the reading for search", () => {
  it("is how many excerpts are read so far and how many are left, in digits as Usage counts", () => {
    const notes = METHODS.health.result.shape.notes.parse({ read: 12_480, waiting: 1, failing: 0, failure: null, unembedded: 3 })

    expect(readingInWords(notes)).toBe("Excerpts read for search so far: 12,480. Left to read: 1.")
    expect(readingInWords({ read: 0, waiting: 0 })).toBe("Excerpts read for search so far: 0. Left to read: 0.")
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a sentence in that list is one a translation can replace.
describe("every sentence of what Usage says of the cap", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    // Written out with their placeholders: a sentence that is not passed to t() as it is written is not in the list.
    const sentences = [
      "Kuroko may spend {cap} in any 24 hours on work it does by itself. In the last 24 hours that work cost {spent}.",
      "Not counted toward that: answers and searches you asked for cost {asked}, and speech-to-text {speech}.",
      "Calls of that work whose cost Kuroko could not tell, and so could not count: {count}.",
      NOTHING_PAUSED,
      PAUSED_OVER_CAP,
      "Paused: the cap is {cap}, so Kuroko embeds nothing new or changed and does not read what people write and say for search by itself until the cap is raised, and search finds new items by their words alone. Meanwhile no question of the other side is judged, no suggestion is prepared and no answer is searched further. Answers you ask for are still given, with no further search, and listening is never paused.",
      PAUSED_UNPRICED
    ]
    for (const sentence of sentences) expect(listed).toContain(sentence)
  })
})
