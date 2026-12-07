import { describe, expect, test } from "vitest"
import { cursorSchema, type Cursor } from "../../../src/connectors/contract"
import {
  afterPage,
  EPOCH,
  FIRST_SPAN_MS,
  isDue,
  LONGEST_SPAN_MS,
  MANY_PAGES,
  nextSlice,
  nextSpan,
  OVERLAP_MS,
  readCursor,
  restingCursor,
  SETTLE_MS,
  shift,
  SHORTEST_SPAN_MS,
  sliceStart,
  type ReadPlan,
  type Slice,
  type StreamCursor
} from "../../../src/connectors/linear/slices"

/** Where a read ends whose window ends at noon: 5,000 ms before it. */
const UNTIL = "2026-12-06T11:59:55.000Z"
/** Where an account's reading starts, unless a test says another time. */
const FLOOR = "2026-11-20T00:00:00.000Z"
/** A read up to UNTIL for an account that reads from FLOOR on. */
const PLAN: ReadPlan = { until: UNTIL, floor: FLOOR, firstEnd: null }
const WEEK_MS = 604_800_000
/** A cursor of Linear's own, as a page that has a next one gives it. */
const AFTER = "a-cursor-of-linear"

// The three states a stream's cursor can be in: caught up, between two slices, and inside a slice.
const CAUGHT_UP = { v: 1, through: "2026-10-10T09:59:55.000Z", caughtUp: true }
const BETWEEN = { v: 1, through: "2026-10-08T00:00:00.000Z", caughtUp: false, spanMs: 1_209_600_000 }
const INSIDE = { ...BETWEEN, slice: { end: "2026-10-10T09:59:55.000Z", after: AFTER, pages: 1 } }

/** A cursor as the store hands it back: the JSON it was written as, read again. */
function stored(text: string): Cursor {
  return cursorSchema.parse(JSON.parse(text))
}

/** The cursor of a stream that is stored through `time`, was never caught up and holds nothing else, unless `rest` says so. */
function cursorAt(time: string, rest: Partial<StreamCursor> = {}): StreamCursor {
  return { v: 1, through: time, caughtUp: false, ...rest }
}

/** The first page of a slice. */
function firstPage(from: string, end: string): Slice {
  return { from, end, after: null, pages: 0 }
}

/**
 * The pages a read asks for from a cursor on, each slice taking two, and the cursor it is left with: after `stop` pages, or
 * once it has nothing left to ask for.
 */
function walk(cursor: StreamCursor | undefined, plan: ReadPlan, stop = 100): { asked: Slice[]; cursor: StreamCursor | undefined } {
  const asked: Slice[] = []
  let left = cursor
  while (asked.length < stop && isDue(left, plan.until)) {
    const page = nextSlice(left, plan)
    asked.push(page)
    left = afterPage(left, page, page.pages === 0 ? AFTER : null, plan.until)
  }
  return { asked, cursor: left }
}

/** How far the pages asked for reach from `floor` on, with no time between them that none of them asks for. */
function reach(asked: readonly Slice[], floor: string): string {
  return asked.reduce((reached, { from, end }) => (from <= reached && end > reached ? end : reached), floor)
}

describe("a stream's cursor and the slices of its time", () => {
  test("holds each length and each limit as the number it is", () => {
    expect({ FIRST_SPAN_MS, LONGEST_SPAN_MS, SHORTEST_SPAN_MS, OVERLAP_MS, SETTLE_MS, MANY_PAGES, EPOCH }).toEqual({
      FIRST_SPAN_MS: 604_800_000,
      LONGEST_SPAN_MS: 2_592_000_000,
      SHORTEST_SPAN_MS: 3_600_000,
      OVERLAP_MS: 60_000,
      SETTLE_MS: 5_000,
      MANY_PAGES: 20,
      EPOCH: "1970-01-01T00:00:00.000Z"
    })
  })

  test("reads back the three states a cursor can be in, and takes any other value for none", () => {
    // The three states as the store holds them.
    const texts = [
      `{"v":1,"through":"2026-10-10T09:59:55.000Z","caughtUp":true}`,
      `{"v":1,"through":"2026-10-08T00:00:00.000Z","caughtUp":false,"spanMs":1209600000}`,
      `{"v":1,"through":"2026-10-08T00:00:00.000Z","caughtUp":false,"spanMs":1209600000,"slice":{"end":"2026-10-10T09:59:55.000Z","after":"a-cursor-of-linear","pages":1}}`
    ]
    const others: (Cursor | null)[] = [
      null,
      "a cursor no connector wrote",
      { cursor: "of no connector" },
      { ...CAUGHT_UP, v: 2 },
      { ...CAUGHT_UP, readBy: "another build" },
      { ...CAUGHT_UP, through: "2026-10-10T09:59:55Z" },
      { v: 1, through: CAUGHT_UP.through },
      { ...BETWEEN, spanMs: 0 },
      { ...BETWEEN, spanMs: 1.5 },
      { ...INSIDE, slice: { ...INSIDE.slice, pages: 0 } },
      { ...INSIDE, slice: { ...INSIDE.slice, pages: 1.5 } },
      { ...INSIDE, slice: { ...INSIDE.slice, after: "" } },
      { ...INSIDE, slice: { ...INSIDE.slice, end: "2026-10-10T09:59:55Z" } },
      { ...INSIDE, slice: { ...INSIDE.slice, readBy: "another build" } }
    ]

    expect(texts.map((text) => readCursor(stored(text)))).toStrictEqual([CAUGHT_UP, BETWEEN, INSIDE])
    expect(others.map((cursor) => readCursor(cursor))).toEqual(others.map(() => undefined))
  })

  test("moves a time by milliseconds, forward and back, and writes it in the form every time has", () => {
    expect(shift("2026-12-06T12:00:00.000Z", -5_000)).toBe(UNTIL)
    expect(shift("2026-12-31T23:59:59.999Z", 1)).toBe("2027-01-01T00:00:00.000Z")
    expect(shift("2026-03-01T00:00:00.000Z", -1)).toBe("2026-02-28T23:59:59.999Z")
    expect(shift(UNTIL, 0)).toBe(UNTIL)
  })

  test("has nothing to ask for once its window ends at or before what is stored", () => {
    const underWay = (end: string): StreamCursor => cursorAt("2026-12-01T00:00:00.000Z", { slice: { end, after: AFTER, pages: 1 } })
    const storedThrough = ["2026-12-06T11:59:54.999Z", UNTIL, "2026-12-06T11:59:55.001Z"]

    expect(isDue(undefined, UNTIL)).toBe(true)
    expect(storedThrough.map((time) => isDue(cursorAt(time), UNTIL))).toEqual([true, false, false])
    expect([UNTIL, "2026-12-06T11:59:55.001Z"].map((end) => isDue(underWay(end), UNTIL))).toEqual([true, false])
    // Stored through its window, a stream is not read, whatever slice its cursor holds.
    expect(isDue(cursorAt(UNTIL, { slice: { end: UNTIL, after: AFTER, pages: 1 } }), UNTIL)).toBe(false)
  })

  test("begins a slice 60,000 ms before what is stored, and never before the floor", () => {
    const cursor = cursorAt("2026-12-06T12:00:00.000Z")

    expect(sliceStart(cursor, EPOCH)).toBe("2026-12-06T11:59:00.000Z")
    expect(sliceStart(cursor, "2026-12-06T11:59:30.000Z")).toBe("2026-12-06T11:59:30.000Z")
    expect(sliceStart(cursor, "2026-12-06T11:58:59.999Z")).toBe("2026-12-06T11:59:00.000Z")
    expect(sliceStart(cursor, "2026-12-06T11:59:00.001Z")).toBe("2026-12-06T11:59:00.001Z")
    expect(sliceStart(undefined, FLOOR)).toBe(FLOOR)
    // A first read that was cut in its first slice is stored through its floor: 60,000 ms before 1970 is before it.
    expect(sliceStart(cursorAt(EPOCH), EPOCH)).toBe(EPOCH)
  })

  test("cuts a first read into slices of 7 days from its floor", () => {
    expect(nextSlice(undefined, PLAN)).toStrictEqual({ from: FLOOR, end: "2026-11-27T00:00:00.000Z", after: null, pages: 0 })
  })

  test("makes the slice after another as long as its cursor says, and 7 days where the cursor says no length", () => {
    const at = "2026-11-21T00:00:00.000Z"
    const from = "2026-11-20T23:59:00.000Z"

    expect(nextSlice(cursorAt(at, { spanMs: 1_209_600_000 }), PLAN)).toStrictEqual(firstPage(from, "2026-12-05T00:00:00.000Z"))
    expect(nextSlice(cursorAt(at, { spanMs: 3_600_000 }), PLAN)).toStrictEqual(firstPage(from, "2026-11-21T01:00:00.000Z"))
    // A stream that was caught up and then not read for weeks: its cursor holds no length.
    expect(nextSlice(cursorAt(at, { caughtUp: true }), PLAN)).toStrictEqual(firstPage(from, "2026-11-28T00:00:00.000Z"))
  })

  test("ends a first slice where it is told to, once", () => {
    const plan: ReadPlan = { until: UNTIL, floor: EPOCH, firstEnd: "2026-11-30T00:00:00.000Z" }
    const begun = cursorAt("2026-11-10T00:00:00.000Z")

    expect(nextSlice(undefined, plan)).toStrictEqual(firstPage(EPOCH, "2026-11-30T00:00:00.000Z"))
    expect(nextSlice(begun, plan)).toStrictEqual(firstPage("2026-11-09T23:59:00.000Z", "2026-11-17T00:00:00.000Z"))
  })

  test("runs a slice to the window and no further", () => {
    const endAfter = (time: string): string => nextSlice(cursorAt(time), PLAN).end
    const firstEnd = (told: string): string => nextSlice(undefined, { until: UNTIL, floor: EPOCH, firstEnd: told }).end
    // Seven days before the window's end, and a millisecond to either side of it.
    const weekBefore = ["2026-11-29T11:59:54.999Z", "2026-11-29T11:59:55.000Z", "2026-11-29T11:59:55.001Z"]
    const reached = ["2026-12-06T11:59:54.999Z", UNTIL, UNTIL]

    expect(weekBefore.map(endAfter)).toEqual(reached)
    expect(["2026-12-06T11:59:54.999Z", UNTIL, "2026-12-06T12:00:00.000Z"].map(firstEnd)).toEqual(reached)
    expect(nextSlice(undefined, { ...PLAN, floor: "2026-12-01T00:00:00.000Z" })).toStrictEqual(firstPage("2026-12-01T00:00:00.000Z", UNTIL))
  })

  test("goes on in the slice under way", () => {
    // Neither a week nor the cursor's own length after what is stored, nor the window: the slice ends where it was to end.
    const underWay = { end: "2026-12-04T00:00:00.000Z", after: AFTER, pages: 3 }
    const cursor = cursorAt("2026-11-27T00:00:00.000Z", { spanMs: 1_209_600_000, slice: underWay })
    const page = { from: "2026-11-26T23:59:00.000Z", end: "2026-12-04T00:00:00.000Z", after: AFTER, pages: 3 }

    expect(nextSlice(cursor, PLAN)).toStrictEqual(page)
    expect(nextSlice(cursor, { ...PLAN, firstEnd: "2026-11-30T00:00:00.000Z" })).toStrictEqual(page)
    expect(nextSlice(cursorAt(FLOOR, { slice: underWay }), PLAN)).toStrictEqual({ ...page, from: FLOOR })
  })

  test("keeps through where it was while a slice has pages left, and counts them", () => {
    const between = cursorAt("2026-11-27T00:00:00.000Z", { spanMs: 1_209_600_000 })
    const onePage = afterPage(between, nextSlice(between, PLAN), "after-its-first-page", UNTIL)
    const twoPages = afterPage(onePage, nextSlice(onePage, PLAN), "after-its-second-page", UNTIL)
    const polled = cursorAt("2026-11-27T00:00:00.000Z", { caughtUp: true })

    // For a first read, through is the floor.
    expect(afterPage(undefined, nextSlice(undefined, PLAN), AFTER, UNTIL)).toStrictEqual({
      v: 1,
      through: FLOOR,
      caughtUp: false,
      slice: { end: "2026-11-27T00:00:00.000Z", after: AFTER, pages: 1 }
    })
    // This slice runs to the window, and is not done before its last page.
    expect(onePage).toStrictEqual({ ...between, slice: { end: UNTIL, after: "after-its-first-page", pages: 1 } })
    expect(twoPages).toStrictEqual({ ...between, slice: { end: UNTIL, after: "after-its-second-page", pages: 2 } })
    expect(afterPage(polled, nextSlice(polled, PLAN), AFTER, UNTIL)).toStrictEqual({
      ...polled,
      slice: { end: "2026-12-04T00:00:00.000Z", after: AFTER, pages: 1 }
    })
  })

  // Two reads that were cut in different places end with one cursor, to the byte.
  test("says nothing of how it was read once it reaches the window", () => {
    const cursor = cursorAt("2026-11-27T00:00:00.000Z", { spanMs: 1_209_600_000, slice: { end: UNTIL, after: AFTER, pages: 3 } })
    const resting = { v: 1, through: UNTIL, caughtUp: true }

    expect(afterPage(cursor, nextSlice(cursor, PLAN), null, UNTIL)).toStrictEqual(resting)
    expect(afterPage(undefined, firstPage(FLOOR, UNTIL), null, UNTIL)).toStrictEqual(resting)
    expect(restingCursor(UNTIL)).toStrictEqual(resting)
  })

  test("moves through to the slice's end, and keeps whether the stream was ever caught up", () => {
    const end = "2026-11-27T00:00:00.000Z"
    const afterOnlyPage = (cursor: StreamCursor | undefined): StreamCursor => afterPage(cursor, firstPage(FLOOR, end), null, UNTIL)
    const underWay = cursorAt(FLOOR, { caughtUp: true, spanMs: 1_209_600_000, slice: { end, after: AFTER, pages: 1 } })
    // A read that was cut in the slice that ran to its window: the read that goes on has a later window, which the slice does not reach.
    const cut = cursorAt(FLOOR, { slice: { end: "2026-12-06T11:58:55.000Z", after: AFTER, pages: 1 } })

    expect(afterOnlyPage(undefined)).toStrictEqual({ v: 1, through: end, caughtUp: false, spanMs: 1_209_600_000 })
    expect(afterOnlyPage(cursorAt(FLOOR))).toStrictEqual({ v: 1, through: end, caughtUp: false, spanMs: 1_209_600_000 })
    expect(afterOnlyPage(cursorAt(FLOOR, { caughtUp: true }))).toStrictEqual({ v: 1, through: end, caughtUp: true, spanMs: 1_209_600_000 })
    expect(afterPage(underWay, nextSlice(underWay, PLAN), null, UNTIL)).toStrictEqual({
      v: 1,
      through: end,
      caughtUp: true,
      spanMs: 1_209_600_000
    })
    expect(afterPage(cut, nextSlice(cut, PLAN), null, UNTIL)).toStrictEqual({
      v: 1,
      through: "2026-12-06T11:58:55.000Z",
      caughtUp: false,
      spanMs: WEEK_MS
    })
  })

  test("works out the next slice's length from the cursor's own, or from 7 days, and from the pages the whole slice took", () => {
    // The length after the last page of a slice of which `before` pages were read before it.
    const lengthAfter = (spanMs: number | undefined, before: number): number | undefined => {
      const page = { from: FLOOR, end: "2026-11-27T00:00:00.000Z", after: before === 0 ? null : AFTER, pages: before }
      return afterPage(cursorAt(FLOOR, spanMs === undefined ? {} : { spanMs }), page, null, UNTIL).spanMs
    }

    expect([0, 1, 19, 20].map((before) => lengthAfter(undefined, before))).toEqual([1_209_600_000, WEEK_MS, WEEK_MS, 302_400_000])
    expect([0, 1, 19, 20].map((before) => lengthAfter(86_400_000, before))).toEqual([172_800_000, 86_400_000, 86_400_000, 43_200_000])
  })

  // The slice of all that changed before the workspace was made is one like any other: the pages it took say how long the
  // next is, worked out from the first length. A cursor that held no length after it would make every next slice 7 days long.
  test("makes the slice after the one before the workspace was made 14 days long after 1 page, 7 after 2 to 20, and 3.5 after 21", () => {
    const made = "2026-01-01T00:00:00.000Z"
    const plan: ReadPlan = { until: UNTIL, floor: EPOCH, firstEnd: made }
    // The cursor once a read from the start took so many pages of its first slice, and the page it asks for next.
    const after = (pages: number): { spanMs: number | undefined; next: Slice } => {
      let cursor: StreamCursor | undefined
      for (let page = 1; page <= pages; page++) cursor = afterPage(cursor, nextSlice(cursor, plan), page < pages ? AFTER : null, UNTIL)
      return { spanMs: cursor?.spanMs, next: nextSlice(cursor, plan) }
    }
    const taken = [1, 2, 20, 21].map(after)

    expect(nextSlice(undefined, plan)).toStrictEqual(firstPage(EPOCH, made))
    expect(taken.map(({ spanMs }) => spanMs)).toEqual([1_209_600_000, 604_800_000, 604_800_000, 302_400_000])
    expect(taken.map(({ next }) => next)).toStrictEqual([
      firstPage("2025-12-31T23:59:00.000Z", "2026-01-15T00:00:00.000Z"),
      firstPage("2025-12-31T23:59:00.000Z", "2026-01-08T00:00:00.000Z"),
      firstPage("2025-12-31T23:59:00.000Z", "2026-01-08T00:00:00.000Z"),
      firstPage("2025-12-31T23:59:00.000Z", "2026-01-04T12:00:00.000Z")
    ])
  })

  test("halves the next slice after 21 pages and doubles it after one", () => {
    const after = [21, 20, 2, 1, 0].map((pages) => nextSpan(604_800_000, pages))

    expect(after).toEqual([302_400_000, 604_800_000, 604_800_000, 1_209_600_000, 1_209_600_000])
  })

  test("never makes a slice longer than 30 days or shorter than an hour", () => {
    const doubled = [1_295_999_999, 1_296_000_000, 1_296_000_001, 1_728_000_000, 2_592_000_000].map((spanMs) => nextSpan(spanMs, 1))

    expect(doubled).toEqual([2_591_999_998, 2_592_000_000, 2_592_000_000, 2_592_000_000, 2_592_000_000])
    expect([3_600_000, 7_199_999, 7_200_000].map((spanMs) => nextSpan(spanMs, 21))).toEqual(Array(3).fill(3_600_000))
    // Half of an odd length is rounded down to a whole millisecond.
    expect([7_200_001, 7_200_002, 7_200_003].map((spanMs) => nextSpan(spanMs, 21))).toEqual([3_600_000, 3_600_001, 3_600_001])
  })

  test("walks a first read to its window, each slice beginning 60,000 ms before the one before it ended", () => {
    const { asked, cursor } = walk(undefined, { ...PLAN, floor: "2026-11-01T00:00:00.000Z" })
    const twoPages = [
      { after: null, pages: 0 },
      { after: AFTER, pages: 1 }
    ]

    // Two pages a slice, so every slice is as long as the first.
    expect(asked.map(({ after, pages }) => ({ after, pages }))).toEqual(Array(6).fill(twoPages).flat())
    expect(asked.filter(({ pages }) => pages === 0).map(({ from, end }) => [from, end])).toEqual([
      ["2026-11-01T00:00:00.000Z", "2026-11-08T00:00:00.000Z"],
      ["2026-11-07T23:59:00.000Z", "2026-11-15T00:00:00.000Z"],
      ["2026-11-14T23:59:00.000Z", "2026-11-22T00:00:00.000Z"],
      ["2026-11-21T23:59:00.000Z", "2026-11-29T00:00:00.000Z"],
      ["2026-11-28T23:59:00.000Z", "2026-12-06T00:00:00.000Z"],
      ["2026-12-05T23:59:00.000Z", UNTIL]
    ])
    expect(cursor).toStrictEqual({ v: 1, through: UNTIL, caughtUp: true })
  })

  test("leaves no time unasked for and ends with one cursor, wherever a read is cut and another goes on a minute later", () => {
    const plan: ReadPlan = { ...PLAN, floor: "2026-11-01T00:00:00.000Z" }
    const later: ReadPlan = { ...plan, until: "2026-12-06T12:00:55.000Z" }
    const whole = walk(undefined, plan)
    const cuts = whole.asked.map((_, pages) => {
      const cut = walk(undefined, plan, pages)
      const resumed = walk(cut.cursor, later)
      return { cursor: resumed.cursor, reached: reach([...cut.asked, ...resumed.asked], plan.floor) }
    })

    expect(reach(whole.asked, plan.floor)).toBe(UNTIL)
    expect(cuts).toHaveLength(12)
    expect(cuts).toStrictEqual(Array(12).fill({ cursor: { v: 1, through: later.until, caughtUp: true }, reached: later.until }))
  })
})
