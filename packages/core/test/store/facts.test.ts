import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { writeKey, writeKeyCounted, type KeyWrite, type Stretch, type StretchLink } from "../../src/store/facts"
import { OWNER, said, unsound } from "../ledger/support"
import { insert } from "./migrations/support"
import { believedOf, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** When the store first took the issue in, and a day after it took in the change of owner. */
const FIRST = "2026-10-01T09:31:00.000Z"
const NEXT_DAY = "2026-10-11T00:00:00.000Z"
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
// What the writer and the table say when they refuse, word for word. Each is held at both ends, because `toThrow` takes
// a string as a part of the message, and a refusal that said more would pass.
const NO_BASIS = /^a stretch of owner has no claim as its basis$/
const CLOSED_BY = /^fact\.closed_by must name a believed stretch of the same key that starts when this one ends$/
const ONE_VERSION = /^UNIQUE constraint failed: fact\.episode_id$/
const ONE_LINK = /^UNIQUE constraint failed: fact_claim\.fact_id, fact_claim\.claim_id, fact_claim\.role$/

/**
 * A stretch as a test hands it to the writer: an open owner on the tracker's word unless the test says otherwise. It rests
 * on a claim of its own, stored here, and its id is made up from its value and its start, so that nothing leans on the fold.
 */
function stretch(db: Db, value: string, from: string, more: Partial<Stretch> = {}): Stretch {
  const claim = said({ value, at: from })
  insertClaim(db, claim)
  return {
    episodeId: `${value}@${from}`,
    valueKind: "identity",
    valueKey: value,
    valueText: value,
    valueCategory: null,
    validFrom: from,
    validTo: null,
    closedBy: null,
    status: "asserted",
    tier: 1,
    claims: [{ claimId: claim.id, role: "basis" }],
    ...more
  }
}

/** The stretch as it is once the next one has begun: it ends there, and names it. */
function endedBy(earlier: Stretch, next: Stretch): Stretch {
  return { ...earlier, validTo: next.validFrom, closedBy: next.episodeId }
}

interface Version {
  id: number
  value: string
  recorded: string
  retracted: string | null
  why: string | null
}

/** Every version of a key, believed or not, in the order the rows were written. */
function versions(db: Db, { subjectId, predicate }: FactKey = OWNER): Version[] {
  return db.all<Version>(
    `SELECT id, value_key AS value, recorded_at AS recorded, retracted_at AS retracted, retract_reason AS why FROM fact
     WHERE subject_id = ? AND predicate = ? ORDER BY id`,
    subjectId,
    predicate
  )
}

/** The versions of the issue's owner by row, a retracted one with its reason: "theo:gone maya:rebounded sam maya". */
function byRow(db: Db): string {
  return versions(db)
    .map(({ value, why }) => (why === null ? value : `${value}:${why}`))
    .join(" ")
}

/** What one version rests on: its links, in the order of their roles. */
function evidence(db: Db, factId: number): StretchLink[] {
  return db.all<StretchLink>("SELECT claim_id AS claimId, role FROM fact_claim WHERE fact_id = ? ORDER BY role, claim_id", factId)
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

interface Rows {
  facts: object[]
  links: object[]
}

/** Every row of the versions and of their links, all columns. */
function rows(db: Db): Rows {
  return { facts: db.all("SELECT * FROM fact ORDER BY id"), links: db.all("SELECT * FROM fact_claim ORDER BY fact_id, claim_id, role") }
}

/** The row of the believed version of a value, where only one is. */
function believedRow(db: Db, value: string): number {
  return db.get<{ id: number }>("SELECT id FROM fact WHERE value_key = ? AND retracted_at IS NULL", value)?.id ?? -1
}

/** The stretch as the fold links it once the next one has begun: it ends there, names it, and rests on the claim that closed it. */
function closedBy(earlier: Stretch, next: Stretch): Stretch {
  const closes = next.claims.map((link): StretchLink => ({ ...link, role: "closes" }))
  return { ...endedBy(earlier, next), claims: [...earlier.claims, ...closes] }
}

/** The issue's owner as the fold gives it, its claims stored: Maya and then Theo, each closed by the next, and Sam since the twelfth. */
function threeOwners(db: Db): Stretch[] {
  const maya = stretch(db, "maya", CREATED)
  const theo = stretch(db, "theo", CHANGED)
  const sam = stretch(db, "sam", "2026-10-12T00:00:00.000Z")
  return [closedBy(maya, theo), closedBy(theo, sam), sam]
}

describe("writeKey", () => {
  test("stores a stretch as a believed version, recorded at the time given, with its evidence", () => {
    const db = timelineDatabase()
    // A state on the user's word, with a text and a category of its own: no two columns of the row hold the same thing.
    const given = stretch(db, "state-2", CREATED, { valueKind: "category", valueText: "In Review", valueCategory: "started", tier: 0 })

    expect(writeKey(db, STATUS, true, [given], FIRST)).toEqual({ retracted: 0, inserted: 1, kept: 0 })

    expect(db.all("SELECT * FROM fact")).toEqual([
      {
        id: 1,
        episode_id: `state-2@${CREATED}`,
        subject_id: ISSUE,
        predicate: "status",
        single: 1,
        value_kind: "category",
        value_key: "state-2",
        value_text: "In Review",
        value_category: "started",
        valid_from: CREATED,
        valid_to: null,
        closed_by: null,
        status: "asserted",
        tier: 0,
        recorded_at: FIRST,
        retracted_at: null,
        retract_reason: null
      }
    ])
    expect(db.all("SELECT * FROM fact_claim")).toEqual([
      { fact_id: 1, claim_id: said({ value: "state-2", at: CREATED }).id, role: "basis" }
    ])
  })

  test("writes a closed stretch after the one that closed it, whatever order they are given in", () => {
    for (const order of ["oldest first", "newest first"]) {
      const db = timelineDatabase()
      const theo = stretch(db, "theo", CHANGED)
      const maya = endedBy(stretch(db, "maya", CREATED), theo)
      // Frozen: the writer puts the stretches in its own order and leaves the list it was handed as it is.
      const given = Object.freeze(order === "oldest first" ? [maya, theo] : [theo, maya])

      expect(writeKey(db, OWNER, true, given, RECORDED), order).toEqual({ retracted: 0, inserted: 2, kept: 0 })

      expect(db.all("SELECT id, value_key AS value, valid_to AS until, closed_by AS closedBy FROM fact ORDER BY id"), order).toEqual([
        { id: 1, value: "theo", until: null, closedBy: null },
        { id: 2, value: "maya", until: CHANGED, closedBy: `theo@${CHANGED}` }
      ])
      expect(unsound(db, OWNER), order).toEqual([])
    }
  })

  test("a change of value retracts the open version as closed, before it stores the two stretches that replace it", () => {
    const db = timelineDatabase()
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [maya], FIRST)

    expect(writeKey(db, OWNER, true, [endedBy(maya, theo), theo], RECORDED)).toEqual({ retracted: 1, inserted: 2, kept: 0 })

    expect(versions(db)).toEqual([
      { id: 1, value: "maya", recorded: FIRST, retracted: RECORDED, why: "closed" },
      { id: 2, value: "theo", recorded: RECORDED, retracted: null, why: null },
      { id: 3, value: "maya", recorded: RECORDED, retracted: null, why: null }
    ])
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
  })

  test("a version that is what it is given stays, and nothing is written", () => {
    const db = timelineDatabase()
    const theo = stretch(db, "theo", CHANGED)
    const ended = endedBy(stretch(db, "maya", CREATED), theo)
    // Maya's stretch linked as the fold links it: it rests on her claim, and Theo's closed it.
    const maya: Stretch = { ...ended, claims: [...ended.claims, ...theo.claims.map((link): StretchLink => ({ ...link, role: "closes" }))] }
    writeKey(db, OWNER, true, [maya, theo], RECORDED)
    const before = changes(db)

    expect(writeKey(db, OWNER, true, [maya, theo], NEXT_DAY)).toEqual({ retracted: 0, inserted: 0, kept: 2 })
    // The same evidence in the other order is the same evidence: of the two orders one is not the order the table keeps.
    const reversed: Stretch = { ...maya, claims: [...maya.claims].reverse() }
    expect(writeKey(db, OWNER, true, [reversed, theo], "2026-10-12T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 2 })

    expect(changes(db) - before).toBe(0)
    expect(versions(db)).toEqual([
      { id: 1, value: "theo", recorded: RECORDED, retracted: null, why: null },
      { id: 2, value: "maya", recorded: RECORDED, retracted: null, why: null }
    ])
  })

  test("a stretch whose end moved is retracted as rebounded, one that is no longer given as gone", () => {
    const db = timelineDatabase()
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    const sam = stretch(db, "sam", "2026-10-12T00:00:00.000Z")
    writeKey(db, OWNER, true, [endedBy(maya, theo), theo], RECORDED)

    expect(writeKey(db, OWNER, true, [endedBy(maya, sam), sam], "2026-10-13T00:00:00.000Z")).toEqual({ retracted: 2, inserted: 2, kept: 0 })

    expect(byRow(db)).toBe("theo:gone maya:rebounded sam maya")
    // A disputed stretch names no closer, so when it ends is all of it that can move: its end alone tells the two apart.
    const other = timelineDatabase()
    const jonas = stretch(other, "jonas", "2026-10-05T08:00:00.000Z", { validTo: CHANGED, status: "disputed", tier: 2 })
    writeKey(other, OWNER, true, [jonas], RECORDED)
    expect(writeKey(other, OWNER, true, [{ ...jonas, validTo: "2026-10-07T00:00:00.000Z" }], NEXT_DAY)).toEqual({
      retracted: 1,
      inserted: 1,
      kept: 0
    })
    expect(byRow(other)).toBe("jonas:rebounded jonas")
  })

  test("a stretch that was closed and is open again is rebounded", () => {
    const db = timelineDatabase()
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [endedBy(maya, theo), theo], RECORDED)

    expect(writeKey(db, OWNER, true, [maya], NEXT_DAY)).toEqual({ retracted: 2, inserted: 1, kept: 0 })

    expect(byRow(db)).toBe("theo:gone maya:rebounded maya")
  })

  test.each<[string, Partial<Stretch>]>([
    ["its text", { valueText: "Theo Brandt" }],
    ["its category", { valueCategory: "started" }],
    ["its kind", { valueKind: "text" }],
    ["its tier", { tier: 0 }],
    ["its status", { status: "proposed" }]
  ])("a stretch that differs only in %s is retracted as restated and stored anew", (_what, difference) => {
    const db = timelineDatabase()
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [theo], RECORDED)

    expect(writeKey(db, OWNER, true, [{ ...theo, ...difference }], NEXT_DAY)).toEqual({ retracted: 1, inserted: 1, kept: 0 })

    expect(versions(db)).toEqual([
      { id: 1, value: "theo", recorded: RECORDED, retracted: NEXT_DAY, why: "restated" },
      { id: 2, value: "theo", recorded: NEXT_DAY, retracted: null, why: null }
    ])
  })

  test("a stretch closed by another stretch than before, at the same instant, is restated", () => {
    const db = timelineDatabase()
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    const sam = stretch(db, "sam", CHANGED)
    writeKey(db, OWNER, true, [endedBy(maya, theo), theo], RECORDED)

    expect(writeKey(db, OWNER, true, [endedBy(maya, sam), sam], NEXT_DAY)).toEqual({ retracted: 2, inserted: 2, kept: 0 })

    expect(byRow(db)).toBe("theo:gone maya:restated sam maya")
  })

  test("the versions of a key agree on whether it holds one value: one written the other way is restated", () => {
    const db = timelineDatabase()
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [theo], RECORDED)

    expect(writeKey(db, OWNER, false, [theo], NEXT_DAY)).toEqual({ retracted: 1, inserted: 1, kept: 0 })
    expect(writeKey(db, OWNER, true, [theo], "2026-10-12T00:00:00.000Z")).toEqual({ retracted: 1, inserted: 1, kept: 0 })

    expect(db.all("SELECT single, retract_reason AS why FROM fact ORDER BY id")).toEqual([
      { single: 1, why: "restated" },
      { single: 0, why: "restated" },
      { single: 1, why: null }
    ])
  })

  test("a version that stays takes new evidence, and nothing else of it is written", () => {
    const db = timelineDatabase()
    const theo = stretch(db, "theo", CHANGED)
    const state = stretch(db, "state-1", CREATED)
    writeKey(db, OWNER, true, [theo], RECORDED)
    writeKey(db, STATUS, true, [state], RECORDED)
    // The tracker names Theo twice more, on the two days after: two further claims for the stretch that is there.
    const again = said({ value: "theo", at: NEXT_DAY })
    const onceMore = said({ value: "theo", at: "2026-10-12T00:00:00.000Z" })
    insertClaim(db, again)
    insertClaim(db, onceMore)
    const theoWith = (link: StretchLink): Stretch => ({ ...theo, claims: [...theo.claims, link] })
    const supported = theoWith({ claimId: again.id, role: "corroborates" })

    expect(writeKey(db, OWNER, true, [supported], "2026-10-13T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 1 })

    expect(versions(db)).toEqual([{ id: 1, value: "theo", recorded: RECORDED, retracted: null, why: null }])
    expect(evidence(db, 1)).toEqual(supported.claims)
    // The same claim in another role, another claim in that role, and the first claim alone: a link is its claim and its role.
    for (const next of [theoWith({ claimId: again.id, role: "closes" }), theoWith({ claimId: onceMore.id, role: "closes" }), theo]) {
      expect(writeKey(db, OWNER, true, [next], "2026-10-14T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 1 })
      expect(evidence(db, 1)).toEqual(next.claims)
    }
    // The issue's state kept its own evidence through all of it: only the version whose evidence changed is linked again.
    expect(evidence(db, 2)).toEqual(state.claims)
  })

  test("a proposed version that changes is never rewritten: the writer leaves the old row its text and its evidence", () => {
    const db = timelineDatabase()
    const ines = stretch(db, "ines", CHANGED, { status: "proposed", tier: 2 })
    writeKey(db, OWNER, true, [ines], RECORDED)

    writeKey(db, OWNER, true, [{ ...ines, valueText: "Ines Calder" }], NEXT_DAY)

    expect(db.all("SELECT id, value_text AS text, retract_reason AS why FROM fact ORDER BY id")).toEqual([
      { id: 1, text: "ines", why: "restated" },
      { id: 2, text: "Ines Calder", why: null }
    ])
    expect([evidence(db, 1), evidence(db, 2)]).toEqual([ines.claims, ines.claims])
  })

  test("given nothing, retracts every believed version as gone and deletes none", () => {
    const db = timelineDatabase()
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [endedBy(stretch(db, "maya", CREATED), theo), theo], RECORDED)
    const gone = [
      { id: 1, value: "theo", recorded: RECORDED, retracted: NEXT_DAY, why: "gone" },
      { id: 2, value: "maya", recorded: RECORDED, retracted: NEXT_DAY, why: "gone" }
    ]

    expect(writeKey(db, OWNER, true, [], NEXT_DAY)).toEqual({ retracted: 2, inserted: 0, kept: 0 })

    expect(versions(db)).toEqual(gone)
    expect(writeKey(db, OWNER, true, [], "2026-10-12T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 0 })
    expect(versions(db)).toEqual(gone)
  })

  test("writes the versions of the key it is given and of no other", () => {
    const db = timelineDatabase()
    const topicOwner: FactKey = { subjectId: "topic-billing", predicate: "owner" }
    insert(db, "entity", { id: topicOwner.subjectId, type: "topic", label: "Billing migration", created_at: CREATED })
    // Both neighbours are recorded ten days after the issue's owner is written: a write dated by their rows would show it.
    const afterwards = "2026-10-20T00:00:00.000Z"
    writeKey(db, STATUS, true, [stretch(db, "state-1", CREATED)], afterwards)
    writeKey(db, topicOwner, true, [stretch(db, "ines", CREATED)], afterwards)
    const theo = stretch(db, "theo", CHANGED)

    writeKey(db, OWNER, true, [endedBy(stretch(db, "maya", CREATED), theo), theo], RECORDED)
    writeKey(db, OWNER, true, [], NEXT_DAY)

    expect(versions(db, STATUS)).toEqual([{ id: 1, value: "state-1", recorded: afterwards, retracted: null, why: null }])
    expect(versions(db, topicOwner)).toEqual([{ id: 2, value: "ines", recorded: afterwards, retracted: null, why: null }])
    expect(versions(db)).toEqual([
      { id: 3, value: "theo", recorded: RECORDED, retracted: NEXT_DAY, why: "gone" },
      { id: 4, value: "maya", recorded: RECORDED, retracted: NEXT_DAY, why: "gone" }
    ])
  })

  test.each([
    ["a millisecond before the version was recorded", "2026-10-10T10:05:59.999Z", RECORDED],
    ["at the instant the version was recorded", RECORDED, RECORDED],
    ["a millisecond after the version was recorded", "2026-10-10T10:06:00.001Z", "2026-10-10T10:06:00.001Z"]
  ])("a write dated %s dates its retraction and its new versions no earlier than that version", (_when, at, dated) => {
    const db = timelineDatabase()
    // A proposal that was recorded days before stays through every write: the key's newest instant decides, not its oldest.
    const ines = stretch(db, "ines", CREATED, { status: "proposed", tier: 2 })
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [ines], FIRST)
    writeKey(db, OWNER, true, [ines, maya], RECORDED)

    writeKey(db, OWNER, true, [ines, endedBy(maya, theo), theo], at)

    expect(versions(db)).toEqual([
      { id: 1, value: "ines", recorded: FIRST, retracted: null, why: null },
      { id: 2, value: "maya", recorded: RECORDED, retracted: dated, why: "closed" },
      { id: 3, value: "theo", recorded: dated, retracted: null, why: null },
      { id: 4, value: "maya", recorded: dated, retracted: null, why: null }
    ])
  })

  test.each([
    ["a millisecond before that write", "2026-10-10T10:05:59.999Z", RECORDED],
    ["a millisecond after it", "2026-10-10T10:06:00.001Z", "2026-10-10T10:06:00.001Z"]
  ])("after a write that only retracted, a write dated %s records its version no earlier than that retraction", (_when, at, dated) => {
    const db = timelineDatabase()
    writeKey(db, OWNER, true, [stretch(db, "maya", CREATED)], FIRST)
    writeKey(db, OWNER, true, [], RECORDED)

    writeKey(db, OWNER, true, [stretch(db, "theo", CREATED)], at)

    expect(versions(db)).toEqual([
      { id: 1, value: "maya", recorded: FIRST, retracted: RECORDED, why: "gone" },
      { id: 2, value: "theo", recorded: dated, retracted: null, why: null }
    ])
  })

  test("refuses a stretch that rests on no basis, before it writes anything", () => {
    const db = timelineDatabase()
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    const sam = stretch(db, "sam", NEXT_DAY)
    const nobody = stretch(db, "", CHANGED, { valueKind: "none" })
    writeKey(db, OWNER, true, [maya], FIRST)
    // Theo's stretch with its one claim as support only: it has evidence, and none that it began with.
    const unfounded: Stretch = { ...theo, claims: theo.claims.map((link) => ({ ...link, role: "corroborates" })) }
    const before = changes(db)

    // Given after a sound stretch and before one: every stretch is looked at, wherever it stands.
    expect(() => writeKey(db, OWNER, true, [endedBy(maya, unfounded), unfounded], RECORDED)).toThrow(NO_BASIS)
    expect(() => writeKey(db, OWNER, true, [unfounded, endedBy(maya, unfounded)], RECORDED)).toThrow(NO_BASIS)
    expect(() => writeKey(db, OWNER, true, [{ ...theo, claims: [] }], RECORDED)).toThrow(NO_BASIS)
    // Whatever the stretch is: a proposal or a dispute beside the value that stands, and one that has ended, between two sound ones.
    expect(() => writeKey(db, OWNER, true, [maya, { ...theo, status: "proposed", tier: 2, claims: [] }], RECORDED)).toThrow(NO_BASIS)
    expect(() => writeKey(db, OWNER, true, [maya, { ...theo, status: "disputed", tier: 2, claims: [] }], RECORDED)).toThrow(NO_BASIS)
    expect(() => writeKey(db, OWNER, true, [endedBy(maya, theo), { ...endedBy(theo, sam), claims: [] }, sam], NEXT_DAY)).toThrow(NO_BASIS)
    // Whatever it is of: no value at all, and one of two values of a key that holds several at once.
    expect(() => writeKey(db, OWNER, true, [endedBy(maya, nobody), { ...nobody, claims: [] }], RECORDED)).toThrow(NO_BASIS)
    expect(() => writeKey(db, OWNER, false, [maya, { ...theo, claims: [] }], RECORDED)).toThrow(NO_BASIS)
    expect(() => writeKey(db, OWNER, true, [unfounded], RECORDED)).toThrow(KurokoError)
    expect(changes(db) - before).toBe(0)
  })

  test("refuses a stretch that is believed already and comes again without its basis: it keeps the evidence it has", () => {
    const db = timelineDatabase()
    const theo = stretch(db, "theo", CHANGED)
    writeKey(db, OWNER, true, [theo], RECORDED)

    expect(() => writeKey(db, OWNER, true, [{ ...theo, claims: [] }], NEXT_DAY)).toThrow(NO_BASIS)

    expect(evidence(db, 1)).toEqual(theo.claims)
  })

  test("a write that the table refuses half way leaves the key as it was", () => {
    const db = timelineDatabase()
    const maya = stretch(db, "maya", CREATED)
    const theo = stretch(db, "theo", CHANGED)
    const ines = stretch(db, "ines", CHANGED, { status: "proposed", tier: 2 })
    writeKey(db, OWNER, true, [maya], FIRST)
    // Each is refused after Maya's open version was retracted: her stretch ended by one that is not given, a second
    // proposal under an id that is taken, and a claim linked twice. The writer passes over nothing the table refuses.
    const orphan: Stretch = { ...maya, validTo: CHANGED, closedBy: `sam@${CHANGED}` }
    const twin: Stretch = { ...ines, valueText: "Ines Calder" }
    const linkedTwice: Stretch = { ...theo, claims: [...theo.claims, ...theo.claims] }

    expect(() => writeKey(db, OWNER, true, [orphan], RECORDED)).toThrow(CLOSED_BY)
    expect(() => writeKey(db, OWNER, true, [endedBy(maya, theo), theo, ines, twin], RECORDED)).toThrow(ONE_VERSION)
    expect(() => writeKey(db, OWNER, true, [endedBy(maya, theo), linkedTwice], RECORDED)).toThrow(ONE_LINK)

    expect(versions(db)).toEqual([{ id: 1, value: "maya", recorded: FIRST, retracted: null, why: null }])
    expect(evidence(db, 1)).toEqual(maya.claims)
  })

  test("of the stretches that start at one instant the asserted one is written first, and the others by their ids", () => {
    const db = timelineDatabase()
    const given = [
      stretch(db, "sam", CHANGED, { episodeId: "b", status: "proposed", tier: 2 }),
      stretch(db, "ines", CHANGED, { episodeId: "a", status: "proposed", tier: 2 }),
      stretch(db, "theo", CHANGED, { episodeId: "c" })
    ]

    writeKey(db, OWNER, true, given, RECORDED)

    expect(byRow(db)).toBe("theo ines sam")
  })
})

describe("writeKeyCounted", () => {
  /** A minute after Sam's stretch began, when the key is written, and the next day. */
  const WRITTEN = "2026-10-12T00:01:00.000Z"
  const AGAIN = "2026-10-13T00:00:00.000Z"
  /** What a write says that finds the three versions as they are given. */
  const ALL_KEPT: KeyWrite = { retracted: 0, inserted: 0, kept: 3, relinked: 0 }

  /** A database where `writeKey` has just written the three owners, with the stretches it was given and the rows it left. */
  function written(): { db: Db; given: Stretch[]; sound: Rows } {
    const db = timelineDatabase()
    const given = threeOwners(db)
    writeKey(db, OWNER, true, given, WRITTEN)
    return { db, given, sound: rows(db) }
  }

  test("given the stretches it holds, keeps every version and links none again, in whatever order each one's links come", () => {
    const { db, given, sound } = written()
    const before = changes(db)
    // The same evidence in the other order is the same evidence: of the two orders one is not the order the table keeps.
    const reversed = given.map((each): Stretch => ({ ...each, claims: [...each.claims].reverse() }))

    expect(writeKeyCounted(db, OWNER, true, given, AGAIN)).toEqual(ALL_KEPT)
    expect(writeKeyCounted(db, OWNER, true, reversed, "2026-10-14T00:00:00.000Z")).toEqual(ALL_KEPT)

    expect(changes(db) - before).toBe(0)
    expect(rows(db)).toEqual(sound)
  })

  test("links a kept version again when one of its links went or took another role, and counts it; the version keeps its row", () => {
    const { db, given, sound } = written()
    const maya = believedRow(db, "maya")
    db.run("DELETE FROM fact_claim WHERE fact_id = ? AND role = 'closes'", maya)

    expect(writeKeyCounted(db, OWNER, true, given, AGAIN)).toEqual({ ...ALL_KEPT, relinked: 1 })
    // The link is back, and the version has the id and the record time it had: every row is as it was written.
    expect(rows(db)).toEqual(sound)
    expect(writeKeyCounted(db, OWNER, true, given, "2026-10-14T00:00:00.000Z")).toEqual(ALL_KEPT)

    db.run("UPDATE fact_claim SET role = 'corroborates' WHERE fact_id = ? AND role = 'closes'", maya)
    expect(writeKeyCounted(db, OWNER, true, given, "2026-10-15T00:00:00.000Z")).toEqual({ ...ALL_KEPT, relinked: 1 })
    expect(rows(db)).toEqual(sound)
  })

  test("counts a version once however many of its links it put right, and writeKey puts the same damage right row for row", () => {
    const counted = written()
    const plain = written()
    // The same damage to both: Maya's version loses both its links, and the claim that closed Theo's stretch takes another role.
    for (const { db } of [counted, plain]) {
      db.run("DELETE FROM fact_claim WHERE fact_id = ?", believedRow(db, "maya"))
      db.run("UPDATE fact_claim SET role = 'corroborates' WHERE fact_id = ? AND role = 'closes'", believedRow(db, "theo"))
    }

    expect(writeKeyCounted(counted.db, OWNER, true, counted.given, AGAIN)).toEqual({ ...ALL_KEPT, relinked: 2 })
    expect(writeKey(plain.db, OWNER, true, plain.given, AGAIN)).toEqual({ retracted: 0, inserted: 0, kept: 3 })

    expect(rows(counted.db)).toEqual(counted.sound)
    expect(rows(plain.db)).toEqual(rows(counted.db))
  })
})
