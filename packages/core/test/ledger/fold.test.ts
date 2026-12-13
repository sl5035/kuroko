import { describe, expect, test } from "vitest"
import { foldMany, foldSingle } from "../../src/ledger/fold"
import { episodeIdOf } from "../../src/ledger/ids"
import type { FactKey, KeyClaim } from "../../src/store/claims"
import type { ObjectRef } from "../../src/store/events"
import type { Stretch } from "../../src/store/facts"
import { ACCOUNT, CHANGED, CREATED, ISSUE } from "../store/timelineTables/support"
import { heard, OWNER, type Said } from "./support"

/** A pull request on github, and who is assigned to it: there an owner is one of several at once. */
const PULL_REQUEST: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }
const ASSIGNEES: FactKey = { subjectId: "entity-pr-214", predicate: "owner" }

/** Stretches in the order the fold gave them: "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)". */
function shown(stretches: readonly Stretch[]): string {
  return stretches
    .map(({ valueKey, validFrom, validTo }) => `${valueKey}[${validFrom.slice(5, 16)},${validTo === null ? "open" : validTo.slice(5, 16)})`)
    .join(" ")
}

/** What each stretch rests on, a claim by its place in the list the fold was given: "1:basis 2:closes". */
function evidence(stretches: readonly Stretch[], claims: readonly KeyClaim[]): string[] {
  return stretches.map((stretch) =>
    stretch.claims.map((link) => `${claims.findIndex((claim) => claim.id === link.claimId) + 1}:${link.role}`).join(" ")
  )
}

/** What a stretch has of the claim that opened it, whatever came to it since: its id, its start, what it calls the value, its strength. */
function openedBy(key: FactKey, claim: KeyClaim): Partial<Stretch> {
  const { valueKind, valueKey, valueText, valueCategory, effectiveFrom, tier } = claim
  return {
    episodeId: episodeIdOf(key, valueKey, effectiveFrom),
    valueKind,
    valueKey,
    valueText,
    valueCategory,
    validFrom: effectiveFrom,
    tier
  }
}

/** A comment on the tracker: an object of its own, which can speak of the issue. */
function comment(id: string): ObjectRef {
  return { accountId: ACCOUNT, source: "linear", objectId: `comment:${id}` }
}

/** What the pull request's own record says when somebody is assigned to it. */
function assigned(value: string, at: string, ordinal = 0): KeyClaim {
  return heard({ value, at, op: "add", ordinal, key: ASSIGNEES, object: PULL_REQUEST })
}

/** What it says when somebody is taken off it. */
function unassigned(value: string, at: string, ordinal = 0): KeyClaim {
  return heard({ value, at, op: "remove", ordinal, key: ASSIGNEES, object: PULL_REQUEST })
}

// The issue's owner as its tracker recorded it: made with Maya, and four changes.
const HISTORY = [
  heard({ value: "maya", at: CREATED }),
  heard({ value: "theo", at: CHANGED }),
  heard({ value: "", at: "2026-10-14T12:00:00.000Z" }),
  heard({ value: "sam", at: "2026-10-20T08:00:00.000Z" }),
  heard({ value: "theo", at: "2026-10-25T08:00:00.000Z" })
]

describe("the timeline of a key that holds one value", () => {
  test("starts with a claim as an open stretch that rests on it", () => {
    // The issue's state, not its owner: its values carry a category, and the stretch's id has to be of the key given.
    const key = { subjectId: ISSUE, predicate: "status" }
    const claim = heard({ value: "state-2", at: CREATED, kind: "category", text: "In Review", category: "started", key })

    expect(foldSingle(key, [claim], 1)).toEqual([
      {
        episodeId: episodeIdOf(key, "state-2", CREATED),
        valueKind: "category",
        valueKey: "state-2",
        valueText: "In Review",
        valueCategory: "started",
        validFrom: CREATED,
        validTo: null,
        closedBy: null,
        status: "asserted",
        tier: 1,
        claims: [{ claimId: claim.id, role: "basis" }]
      }
    ])
  })

  test("is empty when nothing is claimed", () => {
    expect(foldSingle(OWNER, [], 1)).toEqual([])
  })

  test("a later value closes the earlier one, which then names it", () => {
    const claims = [heard({ value: "maya", at: CREATED }), heard({ value: "theo", at: CHANGED })]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(stretches.map((stretch) => stretch.closedBy)).toEqual([episodeIdOf(OWNER, "theo", CHANGED), null])
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:closes", "2:basis"])
  })

  test("the same value said again is more evidence, not a new stretch", () => {
    const claims = [heard({ value: "maya", at: CREATED }), heard({ value: "maya", at: CHANGED })]
    // Said twice at one instant, the value still rests on the first of the two claims, and the second supports it.
    const atOneInstant = [heard({ value: "maya", at: CREATED, ordinal: 0 }), heard({ value: "maya", at: CREATED, ordinal: 1 })]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,open)")
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:corroborates"])
    expect(evidence(foldSingle(OWNER, atOneInstant, 1), atOneInstant)).toEqual(["1:basis 2:corroborates"])
  })

  test("a stretch keeps all it has of the claim that opened it, however another claim of its value joins it", () => {
    const key = { subjectId: ISSUE, predicate: "status" }
    // What the claim that opens the stretch calls the state, and what the claim that joins it calls the same state.
    const opening: Omit<Said, "at"> = { value: "state-2", kind: "category", text: "In Review", category: "started", key }
    const joining: Omit<Said, "at"> = { ...opening, kind: "text", text: "Reviewing", category: "completed" }
    const other = (value: string, at: string): Said => ({ value, at, kind: "category", key })
    // Each way a second claim of a value comes to the stretch that the first one opened, from a source of another strength.
    // The claim that opens the stretch is the first of its list, whatever its time: the fold orders them itself.
    const joined: Record<string, [Said, ...Said[]]> = {
      "the user names it again": [
        { ...opening, at: CREATED },
        { ...joining, at: CHANGED, tier: 0 }
      ],
      "it is back at the instant it was replaced, on the user's word": [
        { ...opening, at: CREATED },
        other("state-3", CHANGED),
        { ...joining, at: CHANGED, tier: 0 }
      ]
    }

    for (const [how, [first, ...others]] of Object.entries(joined)) {
      const opened = heard(first)
      const stretch = foldSingle(key, [opened, ...others.map(heard)], 1).find((each) => each.valueKey === "state-2")
      const roles = stretch?.claims.map((link) => link.role)

      expect(stretch, how).toMatchObject({ valueText: "In Review", valueCategory: "started" })
      expect(stretch, how).toMatchObject(openedBy(key, opened))
      expect(roles, how).toEqual(["basis", "corroborates"])
    }
  })

  test("a claim that ends a stretch leaves the stretch all it has of the claim that opened it", () => {
    const key = { subjectId: ISSUE, predicate: "status" }
    const opening: Omit<Said, "at"> = { value: "state-2", kind: "category", text: "In Review", category: "started", key }
    // A claim of another state, of another kind, text and category than the claim that opens the stretch gives its own.
    const another: Omit<Said, "at"> = { value: "state-3", kind: "text", text: "Shipped", category: "completed", key }
    // What the stretch then rests on, and the claims: the one that opens it first. The other state's is of another strength.
    const ways: Record<string, [string, Said, ...Said[]]> = {
      "the user's word ends it": ["basis closes", { ...opening, at: CREATED }, { ...another, at: CHANGED, tier: 0 }]
    }

    for (const [how, [rests, first, ...others]] of Object.entries(ways)) {
      const opened = heard(first)
      const stretch = foldSingle(key, [opened, ...others.map(heard)], 1).find((each) => each.valueKey === "state-2")

      expect(stretch, how).toMatchObject(openedBy(key, opened))
      expect(stretch?.claims.map((link) => link.role).join(" "), how).toBe(rests)
    }
  })

  test("no value is a stretch of its own, so the line has no gap", () => {
    const claims = [
      heard({ value: "theo", at: CREATED }),
      heard({ value: "", at: CHANGED }),
      heard({ value: "sam", at: "2026-10-20T08:00:00.000Z" })
    ]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("theo[10-01T09:30,10-10T10:05) [10-10T10:05,10-20T08:00) sam[10-20T08:00,open)")
    expect(stretches[1]).toMatchObject({ valueKind: "none", valueKey: "", valueText: "" })
  })

  test("of two values at one instant the later in the source's order stands, and no stretch of no length is kept", () => {
    const maya = heard({ value: "maya", at: CREATED })
    const sam = heard({ value: "sam", at: CHANGED, ordinal: 0 })
    const theo = heard({ value: "theo", at: CHANGED, ordinal: 1 })
    const claims = [maya, sam, theo]

    const stretches = foldSingle(OWNER, claims, 1)
    // The same two claims with their places changed. Their ids stay, so nothing but the place can have decided.
    const swapped = foldSingle(OWNER, [maya, { ...sam, ordinal: 1 }, { ...theo, ordinal: 0 }], 1)
    // With one more stretch before them, the first stretch of the line is no longer the one that ends at that instant.
    const longer = foldSingle(OWNER, [heard({ value: "ines", at: "2026-09-01T00:00:00.000Z" }), ...claims], 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(stretches[0]?.closedBy).toBe(episodeIdOf(OWNER, "theo", CHANGED))
    // The claim that ended the earlier stretch is the one that first took its value away, though its own value did not stand.
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:closes", "3:basis"])
    expect(shown(swapped)).toBe("maya[10-01T09:30,10-10T10:05) sam[10-10T10:05,open)")
    expect(shown(longer)).toBe("ines[09-01T00:00,10-01T09:30) maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(longer.map((stretch) => stretch.closedBy)).toEqual([
      episodeIdOf(OWNER, "maya", CREATED),
      episodeIdOf(OWNER, "theo", CHANGED),
      null
    ])
  })

  test("a value that is back at the instant it was replaced goes on as one stretch", () => {
    const claims = [
      heard({ value: "maya", at: CREATED }),
      heard({ value: "theo", at: CHANGED, ordinal: 0 }),
      heard({ value: "maya", at: CHANGED, ordinal: 1 })
    ]

    const stretches = foldSingle(OWNER, claims, 1)
    // It is the stretch a later value then closes, as it closes any other.
    const later = foldSingle(OWNER, [...claims, heard({ value: "sam", at: "2026-10-20T08:00:00.000Z" })], 1)
    // With one more stretch before it, the stretch that goes on is no longer the first of the line.
    const afterAnother = [heard({ value: "ines", at: "2026-09-01T00:00:00.000Z" }), ...claims]
    const longer = foldSingle(OWNER, afterAnother, 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,open)")
    expect(stretches[0]?.closedBy).toBeNull()
    expect(evidence(stretches, claims)).toEqual(["1:basis 3:corroborates"])
    expect(shown(later)).toBe("maya[10-01T09:30,10-20T08:00) sam[10-20T08:00,open)")
    expect(shown(longer)).toBe("ines[09-01T00:00,10-01T09:30) maya[10-01T09:30,open)")
    expect(evidence(longer, afterAnother)).toEqual(["1:basis 2:closes", "2:basis 4:corroborates"])
  })

  test("at one instant the stronger claim stands, whatever its place in its source", () => {
    const user = heard({ value: "maya", at: CREATED, tier: 0, ordinal: 0 })
    const tracker = heard({ value: "theo", at: CREATED, tier: 1, ordinal: 5 })

    const stretches = foldSingle(OWNER, [user, tracker], 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,open)")
    expect(stretches[0]?.tier).toBe(0)
  })

  test("two values that share an instant, a strength and a place in their sources give the same stretches whichever is given first", () => {
    const claims = [heard({ value: "3", at: CHANGED, object: comment("c-8") }), heard({ value: "5", at: CHANGED, object: comment("c-9") })]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(stretches).toHaveLength(1)
    expect(foldSingle(OWNER, [...claims].reverse(), 1)).toEqual(stretches)
  })

  test("a claim that only takes a value away says nothing", () => {
    const added = heard({ value: "theo", at: CREATED, op: "add" })
    const removed = heard({ value: "theo", at: CHANGED, op: "remove" })

    expect(foldSingle(OWNER, [heard({ value: "theo", at: CREATED, op: "remove" })], 1)).toEqual([])
    expect(shown(foldSingle(OWNER, [added, removed], 1))).toBe("theo[10-01T09:30,open)")
    expect(evidence(foldSingle(OWNER, [added, removed], 1), [added, removed])).toEqual(["1:basis"])
  })

  test("gives the same stretches whatever order the claims come in, and leaves what it is given as it was", () => {
    const frozen = Object.freeze(HISTORY.map((claim) => Object.freeze({ ...claim })))

    const stretches = foldSingle(OWNER, frozen, 1)

    expect(shown(stretches)).toBe(
      "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-14T12:00) [10-14T12:00,10-20T08:00) sam[10-20T08:00,10-25T08:00) theo[10-25T08:00,open)"
    )
    expect(foldSingle(OWNER, [...frozen].reverse(), 1)).toEqual(stretches)
  })

  test("every stretch rests on one basis, and on no claim twice in one role", () => {
    const stretches = foldSingle(OWNER, HISTORY, 1)

    expect(stretches.map((stretch) => stretch.claims.filter((link) => link.role === "basis").length)).toEqual([1, 1, 1, 1, 1])
    for (const { claims } of stretches) expect(new Set(claims.map((link) => `${link.claimId} ${link.role}`)).size).toBe(claims.length)
  })
})

describe("the timeline of a key that holds several values", () => {
  const AT = "2026-10-27T11:00:00.000Z"

  test("gives each value stretches of its own: two stand at once, and one that returns starts a new stretch", () => {
    const claims = [
      assigned("theo", AT),
      assigned("maya", "2026-10-28T09:00:00.000Z"),
      unassigned("theo", "2026-10-30T09:00:00.000Z"),
      assigned("theo", "2026-11-01T09:00:00.000Z")
    ]

    const stretches = foldMany(ASSIGNEES, claims, 1)

    expect(shown(stretches)).toBe("theo[10-27T11:00,10-30T09:00) maya[10-28T09:00,open) theo[11-01T09:00,open)")
    expect(stretches.map((stretch) => stretch.closedBy)).toEqual([null, null, null])
    expect(evidence(stretches, claims)).toEqual(["1:basis 3:closes", "2:basis", "4:basis"])
    // Given newest first, in a list that takes no change: the fold puts the claims in order itself, in a list of its own.
    expect(foldMany(ASSIGNEES, Object.freeze([...claims].reverse()), 1)).toEqual(stretches)
  })

  test("a value added while it stands is more evidence, not a second stretch of it", () => {
    const claims = [assigned("theo", AT), assigned("theo", "2026-10-28T09:00:00.000Z")]

    const stretches = foldMany(ASSIGNEES, claims, 1)

    expect(shown(stretches)).toBe("theo[10-27T11:00,open)")
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:corroborates"])
  })

  test("a stretch has the strength of the claim that opened it, not the tier that decides the key, and nothing of a later claim of its value", () => {
    // The user's own word, stronger than the tier that decides. The pull request's record then gives him another kind, text
    // and category, both as it names him again and as it takes him off.
    const byTheUser = { ...assigned("theo", AT), tier: 0, valueText: "Theo Brandt" }
    const asRecorded: Partial<KeyClaim> = { valueKind: "text", valueText: "theo-b", valueCategory: "member" }
    const byTheRecord = { ...assigned("theo", "2026-10-28T09:00:00.000Z"), ...asRecorded }
    const takenOff = { ...unassigned("theo", "2026-10-30T09:00:00.000Z"), ...asRecorded }

    const stretches = foldMany(ASSIGNEES, [byTheUser, byTheRecord], 1)
    const ended = foldMany(ASSIGNEES, [byTheUser, byTheRecord, takenOff], 1)

    expect(shown(stretches)).toBe("theo[10-27T11:00,open)")
    expect(stretches[0]).toMatchObject({ tier: 0, valueText: "Theo Brandt" })
    expect(stretches[0]).toMatchObject(openedBy(ASSIGNEES, byTheUser))
    expect(shown(ended)).toBe("theo[10-27T11:00,10-30T09:00)")
    expect(ended[0]).toMatchObject(openedBy(ASSIGNEES, byTheUser))
  })

  test("a value taken away that does not stand changes nothing", () => {
    expect(foldMany(ASSIGNEES, [unassigned("theo", AT)], 1)).toEqual([])
  })

  test("a value added and taken away at one instant leaves no stretch", () => {
    // Between two others that stand, one from before and one of the same instant: it is that value's stretch that goes.
    const amongOthers = [assigned("maya", CREATED), assigned("theo", AT, 0), assigned("sam", AT, 1), unassigned("theo", AT, 2)]

    expect(foldMany(ASSIGNEES, [assigned("theo", AT, 0), unassigned("theo", AT, 1)], 1)).toEqual([])
    expect(shown(foldMany(ASSIGNEES, amongOthers, 1))).toBe("maya[10-01T09:30,open) sam[10-27T11:00,open)")
  })

  test("an add and a remove that share an instant and a place in their sources give the same stretches whichever is given first", () => {
    for (const value of ["theo", "maya", "sam", "ines"]) {
      const claims = [assigned(value, AT), unassigned(value, AT)]

      expect(foldMany(ASSIGNEES, [...claims].reverse(), 1)).toEqual(foldMany(ASSIGNEES, claims, 1))
    }
  })

  test("a value taken away a millisecond after it was added leaves a stretch of that millisecond", () => {
    const stretches = foldMany(ASSIGNEES, [assigned("theo", AT), unassigned("theo", "2026-10-27T11:00:00.001Z")], 1)

    expect(stretches.map((stretch) => [stretch.validFrom, stretch.validTo])).toEqual([[AT, "2026-10-27T11:00:00.001Z"]])
  })

  test("added, taken away and added again at one instant, a value stands from that instant on the last claim", () => {
    const claims = [assigned("theo", AT, 0), unassigned("theo", AT, 1), assigned("theo", AT, 2)]

    const stretches = foldMany(ASSIGNEES, claims, 1)

    expect(shown(stretches)).toBe("theo[10-27T11:00,open)")
    expect(evidence(stretches, claims)).toEqual(["3:basis"])
  })

  test("taken away and added again at one instant, a value ends one stretch there and starts the next", () => {
    const claims = [assigned("theo", CREATED), unassigned("theo", AT, 0), assigned("theo", AT, 1)]

    expect(shown(foldMany(ASSIGNEES, claims, 1))).toBe("theo[10-01T09:30,10-27T11:00) theo[10-27T11:00,open)")
  })

  test("leaves out a claim weaker than the tier that decides the key, and one that names no value", () => {
    const recorded = assigned("theo", AT)
    const nobody = heard({ value: "", at: AT, key: ASSIGNEES, object: PULL_REQUEST })

    expect(foldMany(ASSIGNEES, [recorded], 0)).toEqual([])
    expect(shown(foldMany(ASSIGNEES, [recorded], 1))).toBe("theo[10-27T11:00,open)")
    expect(foldMany(ASSIGNEES, [nobody], 1)).toEqual([])
  })

  test("reads a claim that sets a value as one that adds it", () => {
    const theo = heard({ value: "theo", at: AT, ordinal: 0, key: ASSIGNEES, object: PULL_REQUEST })
    const maya = heard({ value: "maya", at: AT, ordinal: 1, key: ASSIGNEES, object: PULL_REQUEST })

    // Given in the other order than their places in the source, which is the order they come out in.
    expect(shown(foldMany(ASSIGNEES, [maya, theo], 1))).toBe("theo[10-27T11:00,open) maya[10-27T11:00,open)")
  })
})
