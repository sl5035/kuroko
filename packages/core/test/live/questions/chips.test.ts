import { describe, expect, onTestFinished, test } from "vitest"
import { createChips, type ChipOffer, type Chips, type ChipState } from "../../../src/live/questions/chips"
import type { ChipOutcome } from "../../../src/store/candidates"
import { MemoryLogger } from "../../../src/testing/index"
import { CountingClock } from "../../platform/support"

const MEETING = "meeting-1"

/** Topics as the suggestions give them: the known things a line names. */
const HERON = "entity:entity-heron"
const OKAPI = "person:principal-okapi"

/** A state the chips told, and when. */
interface Told extends ChipState {
  at: number
}

/** What came of an offer, and when: the code, and how long after its turn's end its chip appeared. */
interface Settled {
  at: number
  answerId: string
  chip: ChipOutcome
  chipMs: number | null
}

/** Chips over a clock the test moves, with a switch the test sets, and what they tell and settle written down with when. */
interface ChipsBench {
  chips: Chips
  /** Counts the timers that are set and have neither run nor been cancelled. */
  clock: CountingClock
  logger: MemoryLogger
  /** Whether the user has chips on: on until a test turns it off. */
  on: boolean
  told: Told[]
  settled: Settled[]
  /** Every line an offer heard. */
  heard: string[]
}

/** Opens a bench whose switch is on, at 0 ms. When the test finishes, the log is checked for every word an offer heard. */
function openChipsBench(): ChipsBench {
  const clock = new CountingClock()
  const logger = new MemoryLogger()
  const seams: Omit<ChipsBench, "chips"> = { clock, logger, on: true, told: [], settled: [], heard: [] }
  const chips = createChips({
    clock,
    logger,
    enabled: () => seams.on,
    tell(state) {
      seams.told.push({ at: clock.monotonic(), ...state })
    },
    settled({ answerId }, chip, chipMs) {
      seams.settled.push({ at: clock.monotonic(), answerId, chip, chipMs })
    }
  })
  const bench: ChipsBench = Object.assign(seams, { chips })
  onTestFinished(() => logger.assertNoContent([...bench.heard, ...wordsOf(bench.heard)]))
  return bench
}

/** What the other side asked for answer n, as the classifier was shown it: made-up words that no id, code or field name holds. */
function heardFor(n: number): string {
  return `Who signed off the heron rollout plan for crate ${n}?`
}

function wordsOf(lines: readonly string[]): string[] {
  return [...new Set(lines.flatMap((line) => line.toLowerCase().split(/[^\p{L}\p{N}]+/u)))].filter((word) => word.length >= 4)
}

/** Offers the chip of answer n where the clock is: heard then, in the bench's meeting, of a topic of its own, unless `fields` say. */
function offer(bench: ChipsBench, n: number, fields: Partial<ChipOffer> = {}): void {
  const offered: ChipOffer = {
    candidateId: `candidate-${n}`,
    meetingId: MEETING,
    answerId: `answer-${n}`,
    heard: heardFor(n),
    topic: `object:fixture:issue-${n}`,
    heardAt: bench.clock.monotonic(),
    ...fields
  }
  bench.heard.push(offered.heard)
  bench.chips.offer(offered)
}

/** Moves the clock to `ms` on the monotonic clock, letting whatever was due go on first: a test steps to each moment it reads. */
async function reach(bench: ChipsBench, ms: number): Promise<void> {
  await bench.clock.turn()
  bench.clock.advance(ms - bench.clock.monotonic())
  await bench.clock.turn()
}

/** The states told, each with the answer of the chip it shows, if any. */
function states(bench: ChipsBench): { at: number; chip: string | null; paused: boolean }[] {
  return bench.told.map(({ at, chip, paused }) => ({ at, chip: chip?.answerId ?? null, paused }))
}

/** The answer of the chip that shows, if any. */
function showing(bench: ChipsBench): string | null {
  return bench.chips.state().chip?.answerId ?? null
}

describe("chips, one at a time", () => {
  test("shows an offer at once when nothing holds it back, telling the chip with its answer, meeting and heard line, its time from the turn's end in whole ms", async () => {
    const bench = openChipsBench()
    await reach(bench, 5_000)

    offer(bench, 1, { heardAt: 1_234.6 })
    const shown = bench.chips.state()
    bench.chips.opened("answer-1")

    const chip = { answerId: "answer-1", meetingId: MEETING, heard: heardFor(1) }
    expect(shown).toEqual({ chip, paused: false })
    expect(bench.told).toEqual([
      { at: 5_000, chip, paused: false },
      { at: 5_000, chip: null, paused: false }
    ])
    // The real clock reads parts of a millisecond, and the record's table takes whole numbers alone.
    expect(bench.settled).toEqual([{ at: 5_000, answerId: "answer-1", chip: "opened", chipMs: 3_765 }])
  })

  test("shows one chip at a time: an offer 30,000 ms after the first replaces it, the first settled replaced and its 45,000 ms let go", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 30_000)
    offer(bench, 2)
    const replaced = { settled: [...bench.settled], timers: bench.clock.pendingTimers }
    await reach(bench, 74_999)
    const before = bench.settled.length
    await reach(bench, 75_000)

    expect(replaced).toEqual({ settled: [{ at: 30_000, answerId: "answer-1", chip: "replaced", chipMs: 0 }], timers: 1 })
    expect(before).toBe(1)
    expect(bench.settled.slice(1)).toEqual([{ at: 75_000, answerId: "answer-2", chip: "expired", chipMs: 0 }])
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 30_000, chip: "answer-2", paused: false },
      { at: 75_000, chip: null, paused: false }
    ])
  })

  test("shows no chip within 30,000 ms of the one before: an offer at 29,999 ms is settled gap and tells nothing, and one at 30,000 shows", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 29_999)
    offer(bench, 2)
    const gap = { told: states(bench), settled: [...bench.settled], timers: bench.clock.pendingTimers }
    await reach(bench, 30_000)
    offer(bench, 3)

    expect(gap).toEqual({
      told: [{ at: 0, chip: "answer-1", paused: false }],
      settled: [{ at: 29_999, answerId: "answer-2", chip: "gap", chipMs: null }],
      timers: 1
    })
    expect(showing(bench)).toBe("answer-3")
    expect(bench.settled.at(-1)).toEqual({ at: 30_000, answerId: "answer-1", chip: "replaced", chipMs: 0 })
  })

  test("keeps an unopened chip 45,000 ms: it still shows 44,999 ms after it appeared, and at 45,000 is settled expired and the state told with no chip", async () => {
    const bench = openChipsBench()
    await reach(bench, 10_000)

    offer(bench, 1, { heardAt: 6_000 })
    await reach(bench, 54_999)
    const shown = { chip: showing(bench), settled: bench.settled.length }
    await reach(bench, 55_000)

    expect(shown).toEqual({ chip: "answer-1", settled: 0 })
    expect(bench.settled).toEqual([{ at: 55_000, answerId: "answer-1", chip: "expired", chipMs: 4_000 }])
    expect(states(bench)).toEqual([
      { at: 10_000, chip: "answer-1", paused: false },
      { at: 55_000, chip: null, paused: false }
    ])
    expect(bench.chips.state()).toEqual({ chip: null, paused: false })
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("shows a topic again only 600,000 ms after its chip: an offer of it at 599,999 ms is settled topic and one at 600,000 shows, as blocked says", async () => {
    const bench = openChipsBench()

    offer(bench, 1, { topic: HERON })
    bench.chips.opened("answer-1")
    await reach(bench, 599_999)
    const cooling = [bench.chips.blocked(HERON), bench.chips.blocked(OKAPI), bench.chips.blocked(null)]
    offer(bench, 2, { topic: HERON })
    await reach(bench, 600_000)
    const cooled = bench.chips.blocked(HERON)
    offer(bench, 3, { topic: HERON })

    expect(cooling).toEqual(["topic", null, null])
    expect(cooled).toBeNull()
    expect(bench.settled).toEqual([
      { at: 0, answerId: "answer-1", chip: "opened", chipMs: 0 },
      { at: 599_999, answerId: "answer-2", chip: "topic", chipMs: null }
    ])
    expect(showing(bench)).toBe("answer-3")
  })

  test("never shows a dismissed topic again while it runs: an offer of it at 600,000 ms is settled topic, and one at 3,600,000 ms in another meeting too", async () => {
    const bench = openChipsBench()

    offer(bench, 1, { topic: HERON })
    await reach(bench, 1_000)
    bench.chips.dismissed("answer-1")
    await reach(bench, 600_000)
    offer(bench, 2, { topic: HERON })
    await reach(bench, 3_600_000)
    offer(bench, 3, { topic: HERON, meetingId: "meeting-2" })
    const blocked = bench.chips.blocked(HERON)
    offer(bench, 4, { meetingId: "meeting-2" })

    expect(bench.settled).toEqual([
      { at: 1_000, answerId: "answer-1", chip: "dismissed", chipMs: 0 },
      { at: 600_000, answerId: "answer-2", chip: "topic", chipMs: null },
      { at: 3_600_000, answerId: "answer-3", chip: "topic", chipMs: null }
    ])
    expect(blocked).toBe("topic")
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 1_000, chip: null, paused: false },
      { at: 3_600_000, chip: "answer-4", paused: false }
    ])
  })
})

describe("chips, and the user's speech", () => {
  test("waits 1,500 ms after the user's last word: with a word at 10,000 ms, an offer at 11,000 is not shown at 11,499 and shown at 11,500", async () => {
    const bench = openChipsBench()
    await reach(bench, 10_000)
    bench.chips.userSpoke()

    await reach(bench, 11_000)
    offer(bench, 1)
    await reach(bench, 11_499)
    const waiting = { told: states(bench), settled: bench.settled.length, timers: bench.clock.pendingTimers }
    await reach(bench, 11_500)
    bench.chips.opened("answer-1")

    expect(waiting).toEqual({ told: [], settled: 0, timers: 1 })
    expect(states(bench)[0]).toEqual({ at: 11_500, chip: "answer-1", paused: false })
    expect(bench.settled).toEqual([{ at: 11_500, answerId: "answer-1", chip: "opened", chipMs: 500 }])
  })

  test("waits on for a word said while it waits: one at 11,200 ms moves a chip offered at 11,000 after a word at 10,000 to 12,700", async () => {
    const bench = openChipsBench()
    await reach(bench, 10_000)
    bench.chips.userSpoke()

    await reach(bench, 11_000)
    offer(bench, 1)
    await reach(bench, 11_200)
    bench.chips.userSpoke()
    await reach(bench, 12_699)
    const waiting = states(bench)
    await reach(bench, 12_700)

    expect(waiting).toEqual([])
    expect(states(bench)).toEqual([{ at: 12_700, chip: "answer-1", paused: false }])
  })

  test("drops a chip that waited 20,000 ms for the user: with a word every 1,000 ms from 800 ms before the offer, it waits at 19,999 ms after the offer and is settled speaking at 20,000", async () => {
    const bench = openChipsBench()
    await reach(bench, 9_200)
    bench.chips.userSpoke()

    await reach(bench, 10_000)
    offer(bench, 1, { heardAt: 7_000 })
    for (let word = 10_200; word <= 29_200; word += 1_000) {
      await reach(bench, word)
      bench.chips.userSpoke()
    }
    await reach(bench, 29_999)
    const waiting = { settled: bench.settled.length, timers: bench.clock.pendingTimers }
    await reach(bench, 30_000)

    expect(waiting).toEqual({ settled: 0, timers: 1 })
    expect(bench.settled).toEqual([{ at: 30_000, answerId: "answer-1", chip: "speaking", chipMs: null }])
    expect(bench.told).toEqual([])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("looks at every guard again after a wait: of two offers waiting for the user, the first shows when the user stops and the second is settled gap", async () => {
    const bench = openChipsBench()
    bench.chips.userSpoke()

    await reach(bench, 100)
    offer(bench, 1)
    await reach(bench, 200)
    offer(bench, 2)
    await reach(bench, 1_500)

    expect(states(bench)).toEqual([{ at: 1_500, chip: "answer-1", paused: false }])
    expect(bench.settled).toEqual([{ at: 1_500, answerId: "answer-2", chip: "gap", chipMs: null }])
    expect(bench.clock.pendingTimers).toBe(1)
  })

  test("looks again at the switch and the topic after a wait: an offer that waited is settled off, or topic, when the user stops", async () => {
    const off = openChipsBench()
    off.chips.userSpoke()
    offer(off, 1)
    off.on = false
    await reach(off, 1_500)

    const topic = openChipsBench()
    topic.chips.userSpoke()
    offer(topic, 1, { topic: HERON })
    offer(topic, 2, { topic: HERON })
    await reach(topic, 1_500)

    expect(off.settled).toEqual([{ at: 1_500, answerId: "answer-1", chip: "off", chipMs: null }])
    expect(off.told).toEqual([])
    expect(topic.settled).toEqual([{ at: 1_500, answerId: "answer-2", chip: "topic", chipMs: null }])
  })
})

describe("chips, and the switch", () => {
  test("shows nothing while the switch is off: an offer is settled off before any other guard is looked at, nothing is told or waits, and the state holds no chip", async () => {
    const bench = openChipsBench()
    offer(bench, 1, { topic: HERON })
    bench.on = false

    offer(bench, 2)
    offer(bench, 3, { topic: HERON })
    bench.chips.userSpoke()
    offer(bench, 4)

    expect(bench.settled).toEqual([
      { at: 0, answerId: "answer-2", chip: "off", chipMs: null },
      { at: 0, answerId: "answer-3", chip: "off", chipMs: null },
      { at: 0, answerId: "answer-4", chip: "off", chipMs: null }
    ])
    expect(states(bench)).toEqual([{ at: 0, chip: "answer-1", paused: false }])
    expect(bench.chips.state()).toEqual({ chip: null, paused: false })
    // The 45,000 ms of the chip shown before the switch went off, and no wait.
    expect(bench.clock.pendingTimers).toBe(1)
  })

  test("lets a chip whose switch went off expire as off at 45,000 ms, the state holding no chip from the moment the switch is off", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 20_000)
    bench.on = false
    const off = bench.chips.state()
    await reach(bench, 44_999)
    const waiting = bench.settled.length
    await reach(bench, 45_000)
    bench.on = true

    expect(off).toEqual({ chip: null, paused: false })
    expect(waiting).toBe(0)
    expect(bench.settled).toEqual([{ at: 45_000, answerId: "answer-1", chip: "off", chipMs: 0 }])
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 45_000, chip: null, paused: false }
    ])
    expect(bench.chips.state()).toEqual({ chip: null, paused: false })
  })
})

describe("chips, as a meeting's session ends", () => {
  test("lets a meeting's chip and its waiting offers go when its session is no longer live, each settled ended, and nothing of another meeting's", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 30_500)
    bench.chips.userSpoke()
    await reach(bench, 31_000)
    offer(bench, 2)
    bench.chips.left("meeting-2")
    const untouched = { settled: bench.settled.length, told: bench.told.length, chip: showing(bench) }
    await reach(bench, 31_200)
    bench.chips.left(MEETING)
    const timers = bench.clock.pendingTimers
    await reach(bench, 60_000)

    expect(untouched).toEqual({ settled: 0, told: 1, chip: "answer-1" })
    expect(bench.settled).toEqual([
      { at: 31_200, answerId: "answer-1", chip: "ended", chipMs: 0 },
      { at: 31_200, answerId: "answer-2", chip: "ended", chipMs: null }
    ])
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 31_200, chip: null, paused: false }
    ])
    expect(timers).toBe(0)
  })

  test("keeps the time of the last chip and the topics when a meeting's session is no longer live", async () => {
    const bench = openChipsBench()

    offer(bench, 1, { topic: HERON })
    await reach(bench, 10_000)
    bench.chips.left(MEETING)
    await reach(bench, 29_999)
    offer(bench, 2, { meetingId: "meeting-2" })
    await reach(bench, 30_000)
    offer(bench, 3, { meetingId: "meeting-2", topic: HERON })
    offer(bench, 4, { meetingId: "meeting-2" })

    expect(bench.settled.map(({ at, answerId, chip }) => `${answerId} ${chip} at ${at}`)).toEqual([
      "answer-1 ended at 10000",
      "answer-2 gap at 29999",
      "answer-3 topic at 30000"
    ])
    expect(showing(bench)).toBe("answer-4")
  })
})

describe("chips, and the answers behind them", () => {
  test("settles opened for the chip that shows and taken for a waiting offer when its answer is shown, true for the chip alone, and neither for any other answer", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 30_500)
    bench.chips.userSpoke()
    await reach(bench, 31_000)
    offer(bench, 2)
    const other = bench.chips.opened("answer-9")
    const offered = bench.chips.opened("answer-2")
    const timers = bench.clock.pendingTimers
    await reach(bench, 32_000)
    const shown = bench.chips.opened("answer-1")
    const again = bench.chips.opened("answer-1")

    expect([other, offered, shown, again]).toEqual([false, false, true, false])
    expect(bench.settled).toEqual([
      { at: 31_000, answerId: "answer-2", chip: "taken", chipMs: null },
      { at: 32_000, answerId: "answer-1", chip: "opened", chipMs: 0 }
    ])
    expect(states(bench)).toEqual([
      { at: 0, chip: "answer-1", paused: false },
      { at: 32_000, chip: null, paused: false }
    ])
    // The chip's own 45,000 ms alone: the taken offer waits no more.
    expect(timers).toBe(1)
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("takes away only the chip of the answer named, and dismisses no offer that waits for the user, which no window has seen", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 30_500)
    bench.chips.userSpoke()
    await reach(bench, 31_000)
    offer(bench, 2)
    bench.chips.dismissed("answer-9")
    bench.chips.withdrawn("answer-9")
    bench.chips.dismissed("answer-2")
    const untouched = { settled: bench.settled.length, chip: showing(bench), timers: bench.clock.pendingTimers }
    bench.chips.dismissed("answer-1")
    await reach(bench, 32_000)

    expect(untouched).toEqual({ settled: 0, chip: "answer-1", timers: 2 })
    expect(bench.settled).toEqual([{ at: 31_000, answerId: "answer-1", chip: "dismissed", chipMs: 0 }])
    expect(states(bench).at(-1)).toEqual({ at: 32_000, chip: "answer-2", paused: false })
  })

  test("takes away the chip, or a waiting offer, whose answer can no longer be shown: settled erased, the state told with no chip, the offer's wait let go", async () => {
    const bench = openChipsBench()

    offer(bench, 1)
    await reach(bench, 1_000)
    bench.chips.withdrawn("answer-1")
    const withdrawn = { told: states(bench), state: bench.chips.state() }
    await reach(bench, 30_500)
    bench.chips.userSpoke()
    await reach(bench, 31_000)
    offer(bench, 2)
    bench.chips.withdrawn("answer-2")
    const timers = bench.clock.pendingTimers
    await reach(bench, 35_000)
    bench.chips.withdrawn("answer-9")

    expect(bench.settled).toEqual([
      { at: 1_000, answerId: "answer-1", chip: "erased", chipMs: 0 },
      { at: 31_000, answerId: "answer-2", chip: "erased", chipMs: null }
    ])
    expect(withdrawn).toEqual({
      told: [
        { at: 0, chip: "answer-1", paused: false },
        { at: 1_000, chip: null, paused: false }
      ],
      state: { chip: null, paused: false }
    })
    expect(timers).toBe(0)
    expect(bench.told).toHaveLength(2)
  })
})

describe("chips, settled once", () => {
  test("settles each offer once, leaves no timer behind once all are settled, and logs no word of what was heard", async () => {
    const bench = openChipsBench()

    offer(bench, 1, { topic: HERON })
    await reach(bench, 10_000)
    offer(bench, 2)
    offer(bench, 3, { topic: HERON })
    await reach(bench, 30_000)
    offer(bench, 4)
    bench.chips.dismissed("answer-4")
    await reach(bench, 60_000)
    bench.chips.userSpoke()
    offer(bench, 5)
    bench.chips.opened("answer-5")
    offer(bench, 6)
    bench.chips.withdrawn("answer-6")
    offer(bench, 7)
    await reach(bench, 62_000)
    bench.chips.opened("answer-7")
    await reach(bench, 100_000)
    offer(bench, 8)
    await reach(bench, 150_000)
    offer(bench, 9)
    bench.chips.withdrawn("answer-9")
    await reach(bench, 190_000)
    offer(bench, 10)
    bench.chips.dismissed("answer-10")
    await reach(bench, 220_000)
    offer(bench, 11)
    bench.on = false
    await reach(bench, 265_000)
    bench.on = true
    for (let word = 300_000; word <= 320_000; word += 1_000) {
      await reach(bench, word)
      bench.chips.userSpoke()
      if (word === 300_000) offer(bench, 12)
    }
    await reach(bench, 400_000)
    offer(bench, 13)
    await reach(bench, 430_000)
    bench.chips.userSpoke()
    offer(bench, 14)
    bench.chips.left(MEETING)
    bench.on = false
    offer(bench, 15)
    bench.on = true
    const timers = bench.clock.pendingTimers
    const settled = bench.settled.length
    const told = bench.told.length
    for (let n = 1; n <= 15; n += 1) {
      expect(bench.chips.opened(`answer-${n}`)).toBe(false)
      bench.chips.dismissed(`answer-${n}`)
      bench.chips.withdrawn(`answer-${n}`)
    }
    bench.chips.left(MEETING)
    await reach(bench, 1_000_000)

    expect(bench.settled.map(({ answerId, chip }) => `${answerId} ${chip}`)).toEqual([
      "answer-2 gap",
      "answer-3 topic",
      "answer-1 replaced",
      "answer-4 dismissed",
      "answer-5 taken",
      "answer-6 erased",
      "answer-7 opened",
      "answer-8 expired",
      "answer-9 erased",
      "answer-10 dismissed",
      "answer-11 off",
      "answer-12 speaking",
      "answer-13 ended",
      "answer-14 ended",
      "answer-15 off"
    ])
    expect({ timers, settled: bench.settled.length, told: bench.told.length }).toEqual({ timers: 0, settled, told })
    expect(bench.logger.records).toEqual([])
    expect(() => bench.logger.assertNoContent([...bench.heard, ...wordsOf(bench.heard)])).not.toThrow()
  })
})
