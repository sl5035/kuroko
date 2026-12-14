import { describe, expect, test } from "vitest"
import { createFirstReads, createPreparations, PACE_SPAN_MS, readingOfAll, SETTLE_MS } from "../../src/ingest/firstReads"
import { FakeClock } from "../../src/testing/index"

const ISSUES = { accountId: "acct-work", stream: "issues" }
const COMMENTS = { accountId: "acct-work", stream: "comments" }

/** What the core knows of first reads, on a clock of the test's own. */
function watching() {
  const clock = new FakeClock()
  return { clock, firstReads: createFirstReads({ clock }) }
}

describe("what the core knows of a stream's first read", () => {
  test("knows nothing of a stream no batch was stored of", () => {
    const { firstReads } = watching()

    expect(firstReads.of(ISSUES)).toBeUndefined()
  })

  test("tells no time left until the read was watched for 30,000 ms, and then the time its pace takes for what is left", () => {
    const { clock, firstReads } = watching()
    firstReads.read(ISSUES, { done: 100, total: 1_000 })
    clock.advance(SETTLE_MS - 1)
    firstReads.read(ISSUES, { done: 400, total: 1_000 })
    const early = firstReads.of(ISSUES)
    clock.advance(1)

    expect(SETTLE_MS).toBe(30_000)
    expect(early).toEqual({ halted: false, progress: { done: 400, total: 1_000 }, leftMs: null })
    // 300 of 1,000 went in 30,000 ms: the 600 left take 60,000 ms at that pace.
    expect(firstReads.of(ISSUES)).toEqual({ halted: false, progress: { done: 400, total: 1_000 }, leftMs: 60_000 })
  })

  test("counts the time since the last batch in the pace: a read that waits has more time left", () => {
    const { clock, firstReads } = watching()
    firstReads.read(ISSUES, { done: 0, total: 1_000 })
    clock.advance(30_000)
    firstReads.read(ISSUES, { done: 500, total: 1_000 })
    clock.advance(30_000)

    expect(firstReads.of(ISSUES)).toMatchObject({ leftMs: 60_000 })
  })

  test("measures the pace over the last 600,000 ms, from the newest batch that came before them", () => {
    const { clock, firstReads } = watching()
    // Slow at first: 100 in the first 600,000 ms. Then 300 in the next 600,000.
    firstReads.read(ISSUES, { done: 0, total: 1_000 })
    clock.advance(PACE_SPAN_MS)
    firstReads.read(ISSUES, { done: 100, total: 1_000 })
    clock.advance(PACE_SPAN_MS / 2)
    firstReads.read(ISSUES, { done: 250, total: 1_000 })
    clock.advance(PACE_SPAN_MS / 2)
    firstReads.read(ISSUES, { done: 400, total: 1_000 })

    expect(PACE_SPAN_MS).toBe(600_000)
    // 300 in 600,000 ms: the 600 left take 1,200,000 ms.
    expect(firstReads.of(ISSUES)).toMatchObject({ leftMs: 1_200_000 })
  })

  test("keeps the pace across a wait of 600,000 ms between batches, and starts it afresh after a longer one", () => {
    const kept = watching()
    const afresh = watching()
    for (const { clock, firstReads } of [kept, afresh]) {
      firstReads.read(ISSUES, { done: 0, total: 1_000 })
      clock.advance(30_000)
      firstReads.read(ISSUES, { done: 300, total: 1_000 })
    }
    kept.clock.advance(PACE_SPAN_MS)
    afresh.clock.advance(PACE_SPAN_MS + 1)
    kept.firstReads.read(ISSUES, { done: 400, total: 1_000 })
    afresh.firstReads.read(ISSUES, { done: 400, total: 1_000 })

    // From the batch 600,000 ms back, 100 went in 600,000 ms: the 600 left take 3,600,000 ms. After a longer wait (paused, or the
    // Mac asleep) the read is watched again from its next batch.
    expect(kept.firstReads.of(ISSUES)).toMatchObject({ leftMs: 3_600_000 })
    expect(afresh.firstReads.of(ISSUES)).toMatchObject({ leftMs: null })
  })

  test("tells no time left for a read that went nowhere, or back, and nothing at all left once it is done", () => {
    const { clock, firstReads } = watching()
    firstReads.read(ISSUES, { done: 400, total: 1_000 })
    firstReads.read(COMMENTS, { done: 400, total: 1_000 })
    clock.advance(SETTLE_MS)
    firstReads.read(ISSUES, { done: 400, total: 1_000 })
    // A read forward in time that waits has more of its stretch ahead of it, as the clock goes on.
    firstReads.read(COMMENTS, { done: 400, total: 1_100 })
    const [still, back] = [firstReads.of(ISSUES), firstReads.of(COMMENTS)]
    firstReads.read(ISSUES, { done: 1_000, total: 1_000 })

    expect([still, back]).toMatchObject([{ leftMs: null }, { leftMs: null }])
    expect(firstReads.of(ISSUES)).toMatchObject({ leftMs: 0 })
  })

  test("forgets a read that caught up, and one whose batch said nothing of how far it got", () => {
    const { firstReads } = watching()
    firstReads.read(ISSUES, { done: 400, total: 1_000 })
    firstReads.read(COMMENTS, { done: 400, total: 1_000 })

    firstReads.caughtUp(ISSUES)
    firstReads.read(COMMENTS, undefined)

    expect([firstReads.of(ISSUES), firstReads.of(COMMENTS)]).toEqual([undefined, undefined])
  })

  test("takes a source's word only where it is a share of something", () => {
    const { firstReads } = watching()
    const unshared = [
      { done: 0, total: 0 },
      { done: 1_001, total: 1_000 },
      { done: -1, total: 1_000 },
      { done: Number.NaN, total: 1_000 },
      { done: 0, total: Number.POSITIVE_INFINITY }
    ]

    const known = unshared.map((progress) => {
      firstReads.read(ISSUES, progress)
      return firstReads.of(ISSUES)
    })

    expect(known).toEqual(unshared.map(() => undefined))
  })

  test("says a read halted until a batch of it is stored again, and then watches its pace afresh", () => {
    const { clock, firstReads } = watching()
    firstReads.read(ISSUES, { done: 0, total: 1_000 })
    clock.advance(SETTLE_MS)
    firstReads.read(ISSUES, { done: 300, total: 1_000 })

    firstReads.halted(ISSUES)
    const halted = firstReads.of(ISSUES)
    clock.advance(SETTLE_MS)
    firstReads.read(ISSUES, { done: 400, total: 1_000 })

    expect(halted).toEqual({ halted: true })
    expect(firstReads.of(ISSUES)).toEqual({ halted: false, progress: { done: 400, total: 1_000 }, leftMs: null })
  })

  test("keeps each stream's read apart from another's, and an account's apart from another account's", () => {
    const { firstReads } = watching()
    const elsewhere = { accountId: "acct-side", stream: "issues" }

    firstReads.read(ISSUES, { done: 1, total: 4 })
    firstReads.read(elsewhere, { done: 3, total: 4 })

    expect([ISSUES, COMMENTS, elsewhere].map((ref) => firstReads.of(ref))).toMatchObject([
      { progress: { done: 1, total: 4 } },
      undefined,
      { progress: { done: 3, total: 4 } }
    ])
  })
})

describe("first reads as one", () => {
  test("are none where no read is under way", () => {
    expect(readingOfAll([])).toBeNull()
  })

  test("share what their sources told of as one, and take the longest time left once every one's is known", () => {
    const told = [
      { progress: { done: 100, total: 400 }, leftMs: 90_000 },
      { progress: { done: 500, total: 600 }, leftMs: 30_000 }
    ]

    expect(readingOfAll(told)).toEqual({ fraction: 0.6, leftMs: 90_000 })
    expect(readingOfAll([...told, { progress: { done: 0, total: 1_000 }, leftMs: null }])).toEqual({ fraction: 0.3, leftMs: null })
  })

  test("tell no share and no time left while one of them has not told how far it got", () => {
    const untold = { progress: undefined, leftMs: null }

    expect(readingOfAll([{ progress: { done: 1, total: 4 }, leftMs: 5_000 }, untold])).toEqual({ fraction: null, leftMs: null })
    expect(readingOfAll([untold])).toEqual({ fraction: null, leftMs: null })
  })
})

/** What the core knows of the work that makes a first read searchable, on a clock of the test's own. */
function preparing() {
  const clock = new FakeClock()
  return { clock, preparations: createPreparations({ clock }) }
}

describe("what the core knows of the work that makes a first read searchable", () => {
  test("tells nothing while the read is under way, and how far the work has got from the read's end", () => {
    const { clock, preparations } = preparing()
    const whileReading = preparations.look("acct-work", true, 40)

    const atTheEnd = preparations.look("acct-work", false, 400)
    clock.advance(10_000)
    const later = preparations.look("acct-work", false, 100)

    expect([whileReading, atTheEnd, later]).toEqual([null, { fraction: 0, leftMs: null }, { fraction: 0.75, leftMs: null }])
  })

  test("tells no time left until the work was watched for 30,000 ms, and then the time its pace takes for what is left", () => {
    const { clock, preparations } = preparing()
    preparations.look("acct-work", true, 0)
    preparations.look("acct-work", false, 400)
    clock.advance(SETTLE_MS - 1)
    const early = preparations.look("acct-work", false, 200)
    clock.advance(1)

    // 200 of 400 went in 30,000 ms: the 200 left take 30,000 ms at that pace.
    expect([early, preparations.look("acct-work", false, 200)]).toEqual([
      { fraction: 0.5, leftMs: null },
      { fraction: 0.5, leftMs: 30_000 }
    ])
  })

  test("counts from the most that waited at once, which a later read can raise", () => {
    const { preparations } = preparing()
    preparations.look("acct-work", true, 0)
    preparations.look("acct-work", false, 100)

    expect(preparations.look("acct-work", false, 300)).toEqual({ fraction: 0, leftMs: null })
    expect(preparations.look("acct-work", false, 150)).toEqual({ fraction: 0.5, leftMs: null })
  })

  test("is over once nothing waits, and says nothing of what a later poll brings", () => {
    const { preparations } = preparing()
    preparations.look("acct-work", true, 0)
    preparations.look("acct-work", false, 10)

    expect([preparations.look("acct-work", false, 0), preparations.look("acct-work", false, 3)]).toEqual([null, null])
  })

  // The core stopped before what a read brought was searchable: no read is under way, and the rest still waits.
  test("takes what waits at the first look since the core started for work a read left, and nothing at a later first", () => {
    const { preparations } = preparing()

    const left = preparations.look("acct-work", false, 50)
    const quiet = preparations.look("acct-side", false, 0)

    expect([left, quiet, preparations.look("acct-side", false, 4)]).toEqual([{ fraction: 0, leftMs: null }, null, null])
  })

  test("starts again when a read of the account begins anew", () => {
    const { preparations } = preparing()
    preparations.look("acct-work", true, 0)
    preparations.look("acct-work", false, 100)
    preparations.look("acct-work", false, 50)
    preparations.look("acct-work", true, 60)

    expect(preparations.look("acct-work", false, 80)).toEqual({ fraction: 0, leftMs: null })
  })
})
