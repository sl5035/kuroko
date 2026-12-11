import { describe, expect, test } from "vitest"
import { foldMany, foldSingle, LEAD_MS } from "../../src/ledger/fold"
import { episodeIdOf } from "../../src/ledger/ids"
import { seededRandom } from "../../src/platform/random"
import type { FactKey, KeyClaim } from "../../src/store/claims"
import type { ObjectRef } from "../../src/store/events"
import type { Stretch } from "../../src/store/facts"
import { ACCOUNT, CHANGED, CREATED, ISSUE } from "../store/timelineTables/support"
import { heard, OWNER, type Said } from "./support"

/** What was decided on a topic: the one key here that written text decides, and no tracker. */
const DECISION: FactKey = { subjectId: "topic-1", predicate: "decision" }
/** A pull request on github, and who is assigned to it: there an owner is one of several at once. */
const PULL_REQUEST: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }
const ASSIGNEES: FactKey = { subjectId: "entity-pr-214", predicate: "owner" }

/** Stretches in the order the fold gave them: "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) ines[11-02T08:00,open):proposed". */
function shown(stretches: readonly Stretch[]): string {
  return stretches
    .map(({ valueKey, validFrom, validTo, status }) => {
      const until = validTo === null ? "open" : validTo.slice(5, 16)
      return `${valueKey}[${validFrom.slice(5, 16)},${until})${status === "asserted" ? "" : `:${status}`}`
    })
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

/** What a message says: written text, one tier below a tracker's own word. Each message is an object of its own. */
function written(value: string, at: string, message = "message:C01/1"): Said {
  return { value, at, tier: 2, object: { accountId: ACCOUNT, source: "slack", objectId: message } }
}

/** What somebody said in a meeting, as a line of its transcript holds it: the weakest word there is. */
function spoken(value: string, at: string, line = "transcript_segment:meeting-1/4"): Said {
  return { value, at, tier: 3, object: { accountId: "meetings", source: "meeting", objectId: line } }
}

/** A claim about what was decided on the topic. */
function decided(claim: Said): KeyClaim {
  return heard({ ...claim, kind: "text", key: DECISION })
}

/** What the pull request's own record says when somebody is assigned to it. */
function assigned(value: string, at: string, ordinal = 0): KeyClaim {
  return heard({ value, at, op: "add", ordinal, key: ASSIGNEES, object: PULL_REQUEST })
}

/** What it says when somebody is taken off it. */
function unassigned(value: string, at: string, ordinal = 0): KeyClaim {
  return heard({ value, at, op: "remove", ordinal, key: ASSIGNEES, object: PULL_REQUEST })
}

// The issue's owner as its tracker recorded it, five changes, and what three messages said of it: one agrees with the
// tracker's last change, one names somebody new after it, and one contradicts what the tracker held at the time.
const HISTORY = [
  heard({ value: "maya", at: CREATED }),
  heard({ value: "theo", at: CHANGED }),
  heard({ value: "", at: "2026-10-14T12:00:00.000Z" }),
  heard({ value: "sam", at: "2026-10-20T08:00:00.000Z" }),
  heard({ value: "theo", at: "2026-10-25T08:00:00.000Z" }),
  heard(written("theo", "2026-10-26T08:00:00.000Z", "message:C01/1")),
  heard(written("ines", "2026-11-02T08:00:00.000Z", "message:C01/2")),
  heard(written("jonas", "2026-10-05T08:00:00.000Z", "message:C01/3"))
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

  test("a stretch keeps all it has of the claim that opened it, however another claim of its value joins it, but for a proposal's strength", () => {
    const key = { subjectId: ISSUE, predicate: "status" }
    // What the claim that opens the stretch calls the state, and what the claim that joins it calls the same state.
    const opening: Omit<Said, "at"> = { value: "state-2", kind: "category", text: "In Review", category: "started", key }
    const joining: Omit<Said, "at"> = { ...opening, kind: "text", text: "Reviewing", category: "completed" }
    const other = (value: string, at: string): Said => ({ value, at, kind: "category", key })
    // Each way a second claim of a value comes to the stretch that the first one opened, each time from a source of another
    // strength. The claim that opens the stretch is the first of its list, whatever its time: the fold orders them itself.
    const joined: Record<string, [Said, ...Said[]]> = {
      "the user names it again": [
        { ...opening, at: CREATED },
        { ...joining, at: CHANGED, tier: 0 }
      ],
      "it is back at the instant it was replaced, on the user's word": [
        { ...opening, at: CREATED },
        other("state-3", CHANGED),
        { ...joining, at: CHANGED, tier: 0 }
      ],
      "a message agrees with it while it holds": [
        { ...opening, at: CREATED },
        { ...joining, ...written("state-2", CHANGED) }
      ],
      "a message said it a day before the tracker showed it": [
        { ...opening, at: CHANGED },
        other("state-1", CREATED),
        { ...joining, ...written("state-2", "2026-10-09T10:05:00.000Z") }
      ],
      "what a message proposed is said again in a meeting": [
        { ...opening, ...written("state-2", CREATED) },
        { ...joining, ...spoken("state-2", CHANGED) }
      ],
      // At one instant the weaker claim comes first, so here it is what was said that opens the stretch.
      "a message disputes the line with it at the instant a meeting did": [
        { ...opening, ...spoken("state-2", "2026-10-05T08:00:00.000Z") },
        other("state-1", CREATED),
        other("state-3", CHANGED),
        { ...joining, ...written("state-2", "2026-10-05T08:00:00.000Z") }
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

  test("a claim that ends a stretch, or disputes it, leaves the stretch all it has of the claim that opened it", () => {
    const key = { subjectId: ISSUE, predicate: "status" }
    const opening: Omit<Said, "at"> = { value: "state-2", kind: "category", text: "In Review", category: "started", key }
    // A claim of another state, of another kind, text and category than the claim that opens the stretch gives its own.
    const another: Omit<Said, "at"> = { value: "state-3", kind: "text", text: "Shipped", category: "completed", key }
    // What the stretch then rests on, and the claims: the one that opens it first. The other state's is of another strength each time.
    const ways: Record<string, [string, Said, ...Said[]]> = {
      "the user's word ends it": ["basis closes", { ...opening, at: CREATED }, { ...another, at: CHANGED, tier: 0 }],
      "a message's proposal ends what a meeting proposed": [
        "basis closes",
        { ...opening, ...spoken("state-2", CREATED) },
        { ...another, ...written("state-3", CHANGED) }
      ],
      "a message disputes it while it holds, before the tracker shows the next state": [
        "basis closes disputes",
        { ...opening, at: CREATED },
        { value: "state-4", at: CHANGED, kind: "category", key },
        { ...another, ...written("state-3", "2026-10-05T08:00:00.000Z") }
      ]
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
    const claims = [decided(written("3", CHANGED, "message:C01/8")), decided(written("5", CHANGED, "message:C02/8"))]

    const stretches = foldSingle(DECISION, claims, 2)

    expect(stretches).toHaveLength(1)
    expect(foldSingle(DECISION, [...claims].reverse(), 2)).toEqual(stretches)
  })

  test("a weaker claim that agrees with the value in force is evidence of it", () => {
    const claims = [heard({ value: "maya", at: CREATED }), heard(written("maya", "2026-10-01T09:45:00.000Z"))]
    // At the instant of a change the value in force is the new one: a stretch holds from its start and not at its end.
    const atTheChange = [heard({ value: "maya", at: CREATED }), heard({ value: "theo", at: CHANGED }), heard(written("theo", CHANGED))]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,open)")
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:corroborates"])
    expect(evidence(foldSingle(OWNER, atTheChange, 1), atTheChange)).toEqual(["1:basis 2:closes", "2:basis 3:corroborates"])
  })

  test("a weaker claim newer than the newest asserted change, and of another value, is proposed beside the line", () => {
    const maya = heard({ value: "maya", at: CREATED })

    const stretches = foldSingle(OWNER, [maya, heard(written("ines", "2026-11-02T08:00:00.000Z"))], 1)
    const atTheStart = foldSingle(OWNER, [maya, heard(written("ines", CREATED))], 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,open) ines[11-02T08:00,open):proposed")
    expect(stretches[1]).toMatchObject({ tier: 2, closedBy: null })
    expect(shown(atTheStart)).toBe("maya[10-01T09:30,open) ines[10-01T09:30,open):proposed")
  })

  test("a weaker claim about a time the line covers with another value is disputed, until the next asserted change", () => {
    const maya = heard({ value: "maya", at: CREATED })
    const theo = heard({ value: "theo", at: CHANGED })
    const claims = [maya, theo, heard(written("jonas", "2026-10-05T08:00:00.000Z"))]

    const stretches = foldSingle(OWNER, claims, 1)
    // Said at the very instant the value it contradicts began to hold, it ends at the next change too, not where it starts.
    const atTheStart = foldSingle(OWNER, [maya, theo, heard(written("jonas", CREATED))], 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) jonas[10-05T08:00,10-10T10:05):disputed")
    expect(stretches[2]?.closedBy).toBeNull()
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:closes 3:disputes", "2:basis", "3:basis"])
    expect(shown(atTheStart)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) jonas[10-01T09:30,10-10T10:05):disputed")
  })

  test("said up to 14 days before the tracker showed it, a weaker claim is evidence of the change; a millisecond earlier it is a dispute", () => {
    const tracker = [heard({ value: "maya", at: "2026-01-01T00:00:00.000Z" }), heard({ value: "theo", at: "2026-10-15T00:00:00.000Z" })]
    const inTime = [...tracker, heard(written("theo", "2026-10-01T00:00:00.000Z"))]
    const tooEarly = [...tracker, heard(written("theo", "2026-09-30T23:59:59.999Z"))]

    const announced = foldSingle(OWNER, inTime, 1)

    expect(LEAD_MS).toBe(1_209_600_000)
    expect(shown(announced)).toBe("maya[01-01T00:00,10-15T00:00) theo[10-15T00:00,open)")
    expect(evidence(announced, inTime)).toEqual(["1:basis 2:closes", "2:basis 3:corroborates"])
    expect(shown(foldSingle(OWNER, tooEarly, 1))).toBe(
      "maya[01-01T00:00,10-15T00:00) theo[10-15T00:00,open) theo[09-30T23:59,10-15T00:00):disputed"
    )
  })

  test("a weaker claim is evidence of the next asserted value only: of the one after that it is a dispute, even inside 14 days", () => {
    const claims = [
      heard({ value: "maya", at: CREATED }),
      heard({ value: "sam", at: "2026-10-05T00:00:00.000Z" }),
      heard({ value: "theo", at: CHANGED }),
      heard(written("theo", "2026-10-03T00:00:00.000Z"))
    ]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe(
      "maya[10-01T09:30,10-05T00:00) sam[10-05T00:00,10-10T10:05) theo[10-10T10:05,open) theo[10-03T00:00,10-05T00:00):disputed"
    )
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:closes 4:disputes", "2:basis 3:closes", "3:basis", "4:basis"])
  })

  test("a weaker claim about a time before the line begins is disputed until then, unless it names the value the line begins with", () => {
    const maya = heard({ value: "maya", at: CREATED })
    const ofAnother = [maya, heard(written("theo", "2026-09-28T08:00:00.000Z"))]
    // Said three days before the line begins with that value, it is in time to be evidence of the first stretch.
    const ofTheFirst = [maya, heard(written("maya", "2026-09-28T08:00:00.000Z"))]

    const stretches = foldSingle(OWNER, ofAnother, 1)

    expect(shown(stretches)).toBe("maya[10-01T09:30,open) theo[09-28T08:00,10-01T09:30):disputed")
    // No value was in force at that time, so no stretch is told that it is disputed.
    expect(evidence(stretches, ofAnother)).toEqual(["1:basis", "2:basis"])
    expect(evidence(foldSingle(OWNER, ofTheFirst, 1), ofTheFirst)).toEqual(["1:basis 2:corroborates"])
  })

  test("with nothing asserted, what a weaker source says is proposed", () => {
    expect(shown(foldSingle(OWNER, [heard(written("theo", CHANGED))], 1))).toBe("theo[10-10T10:05,open):proposed")
  })

  test("a second weaker claim of a value that is proposed and open is evidence of it", () => {
    const claims = [heard(written("ines", CREATED)), heard(written("ines", CHANGED, "message:C02/7"))]
    // A proposal that another one has ended is open no more: the same value said after that is a stretch of its own.
    const ended = [
      heard(written("ines", CREATED)),
      heard(written("sam", CHANGED, "message:C02/7")),
      heard(written("ines", "2026-10-20T08:00:00.000Z", "message:C02/9"))
    ]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("ines[10-01T09:30,open):proposed")
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:corroborates"])
    expect(shown(foldSingle(OWNER, ended, 1))).toBe(
      "ines[10-01T09:30,10-10T10:05):proposed sam[10-10T10:05,10-20T08:00):proposed ines[10-20T08:00,open):proposed"
    )
  })

  test("a newer proposal ends an older one when it is as strong or stronger, and never when it is weaker", () => {
    const asStrong = [heard(written("ines", CREATED)), heard(written("sam", CHANGED, "message:C02/7"))]
    const stronger = [heard(spoken("ines", CREATED)), heard(written("sam", CHANGED))]
    const weaker = [heard(written("ines", CREATED)), heard(spoken("sam", CHANGED))]
    // Neither of two proposals of one instant is the newer one: both stay open, and no stretch of no length is made.
    const atOneInstant = [heard(written("ines", CREATED)), heard(written("sam", CREATED, "message:C02/7"))]

    const ended = foldSingle(OWNER, asStrong, 1)

    expect(shown(ended)).toBe("ines[10-01T09:30,10-10T10:05):proposed sam[10-10T10:05,open):proposed")
    expect(ended[0]?.closedBy).toBe(episodeIdOf(OWNER, "sam", CHANGED))
    expect(evidence(ended, asStrong)).toEqual(["1:basis 2:closes", "2:basis"])
    expect(shown(foldSingle(OWNER, stronger, 1))).toBe("ines[10-01T09:30,10-10T10:05):proposed sam[10-10T10:05,open):proposed")
    expect(shown(foldSingle(OWNER, weaker, 1))).toBe("ines[10-01T09:30,open):proposed sam[10-10T10:05,open):proposed")
    expect(foldSingle(OWNER, atOneInstant, 1).map((stretch) => stretch.validTo)).toEqual([null, null])
  })

  test("a newer proposal ends every older one that is open and no stronger, not the first of them alone", () => {
    // What was written and what was then said stand open side by side, until something is written again.
    const claims = [
      heard(written("ines", CREATED)),
      heard(spoken("sam", CHANGED)),
      heard(written("theo", "2026-10-20T08:00:00.000Z", "message:C02/7"))
    ]
    const theo = episodeIdOf(OWNER, "theo", "2026-10-20T08:00:00.000Z")

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe(
      "ines[10-01T09:30,10-20T08:00):proposed sam[10-10T10:05,10-20T08:00):proposed theo[10-20T08:00,open):proposed"
    )
    expect(stretches.map((stretch) => stretch.closedBy)).toEqual([theo, theo, null])
    expect(evidence(stretches, claims)).toEqual(["1:basis 3:closes", "2:basis 3:closes", "3:basis"])
  })

  test("a proposal is as strong as the strongest claim that supports it: said, then written, it is not ended by what is said next", () => {
    const claims = [
      heard(spoken("ines", CREATED)),
      heard(written("ines", "2026-10-05T00:00:00.000Z")),
      heard(spoken("sam", CHANGED, "transcript_segment:meeting-2/9"))
    ]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("ines[10-01T09:30,open):proposed sam[10-10T10:05,open):proposed")
    expect(stretches[0]?.tier).toBe(2)
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:corroborates", "3:basis"])
  })

  test("a proposal said, then written, is ended by what is written next: it is as strong as writing, and no stronger", () => {
    const claims = [
      heard(spoken("ines", CREATED)),
      heard(written("ines", "2026-10-05T00:00:00.000Z")),
      heard(written("sam", CHANGED, "message:C02/7"))
    ]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe("ines[10-01T09:30,10-10T10:05):proposed sam[10-10T10:05,open):proposed")
    expect(stretches.map((stretch) => stretch.tier)).toEqual([2, 2])
    expect(stretches[0]?.closedBy).toBe(episodeIdOf(OWNER, "sam", CHANGED))
    expect(evidence(stretches, claims)).toEqual(["1:basis 2:corroborates 3:closes", "3:basis"])
  })

  test("a proposal written, then said, is as strong as writing still: ended by what is written next, and not by what is said", () => {
    const supported = [heard(written("ines", CREATED)), heard(spoken("ines", "2026-10-05T00:00:00.000Z"))]
    const writtenNext = [...supported, heard(written("sam", CHANGED, "message:C02/7"))]
    const saidNext = [...supported, heard(spoken("sam", CHANGED, "transcript_segment:meeting-2/9"))]

    const ended = foldSingle(OWNER, writtenNext, 1)

    expect(shown(ended)).toBe("ines[10-01T09:30,10-10T10:05):proposed sam[10-10T10:05,open):proposed")
    expect(ended[0]?.tier).toBe(2)
    expect(evidence(ended, writtenNext)).toEqual(["1:basis 2:corroborates 3:closes", "3:basis"])
    expect(shown(foldSingle(OWNER, saidNext, 1))).toBe("ines[10-01T09:30,open):proposed sam[10-10T10:05,open):proposed")
  })

  test("a proposal that a stronger claim supports gives the same stretches whatever order the claims come in", () => {
    // Beside the tracker's line Ines is said, then written: what is said next ends only what was said, and what is written next ends all.
    const claims = [
      heard({ value: "maya", at: CREATED }),
      heard(spoken("ines", "2026-10-02T08:00:00.000Z")),
      heard(written("ines", "2026-10-05T00:00:00.000Z")),
      heard(spoken("sam", CHANGED, "transcript_segment:meeting-2/9")),
      heard(spoken("theo", "2026-10-20T08:00:00.000Z", "transcript_segment:meeting-3/2")),
      heard(written("jonas", "2026-11-02T08:00:00.000Z", "message:C02/7"))
    ]
    const random = seededRandom(12345)

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe(
      "maya[10-01T09:30,open) ines[10-02T08:00,11-02T08:00):proposed sam[10-10T10:05,10-20T08:00):proposed theo[10-20T08:00,11-02T08:00):proposed jonas[11-02T08:00,open):proposed"
    )
    expect(stretches.map((stretch) => stretch.tier)).toEqual([1, 2, 3, 3, 2])
    for (let run = 0; run < 200; run += 1) {
      const left = [...claims]
      const arrived: KeyClaim[] = []
      while (left.length > 0) arrived.push(...left.splice(random.int(left.length), 1))
      expect(foldSingle(OWNER, arrived, 1), `run ${run}`).toEqual(stretches)
    }
  })

  test("two weaker claims of one value at one instant are one stretch with two pieces of evidence", () => {
    const claims = [
      heard({ value: "maya", at: CREATED }),
      heard({ value: "theo", at: CHANGED }),
      heard(written("sam", "2026-10-05T08:00:00.000Z", "message:C01/5")),
      heard(written("sam", "2026-10-05T08:00:00.000Z", "message:C02/5")),
      heard(written("ines", "2026-10-20T08:00:00.000Z", "message:C01/6")),
      heard(written("ines", "2026-10-20T08:00:00.000Z", "message:C02/6"))
    ]

    const stretches = foldSingle(OWNER, claims, 1)

    expect(shown(stretches)).toBe(
      "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) sam[10-05T08:00,10-10T10:05):disputed ines[10-20T08:00,open):proposed"
    )
    // Which of two such claims opens their stretch is the order of two hashes, so each link is held by its role alone.
    expect(stretches.map((stretch) => stretch.claims.map((link) => link.role))).toEqual([
      ["basis", "closes", "disputes", "disputes"],
      ["basis"],
      ["basis", "corroborates"],
      ["basis", "corroborates"]
    ])
    expect(new Set(stretches.map((stretch) => stretch.episodeId)).size).toBe(4)
  })

  test("where written text is the record, a later written value closes the earlier and a spoken one is proposed beside it", () => {
    const claims = [
      decided(written("5", "2026-10-05T14:00:00.000Z")),
      decided(written("3", "2026-11-01T10:00:00.000Z", "message:C01/9")),
      decided(spoken("4", "2026-11-04T15:00:00.000Z"))
    ]

    expect(shown(foldSingle(DECISION, claims, 2))).toBe("5[10-05T14:00,11-01T10:00) 3[11-01T10:00,open) 4[11-04T15:00,open):proposed")
    expect(shown(foldSingle(DECISION, claims, 1))).toBe(
      "5[10-05T14:00,11-01T10:00):proposed 3[11-01T10:00,open):proposed 4[11-04T15:00,open):proposed"
    )
  })

  test("a claim that only takes a value away says nothing", () => {
    const added = heard({ value: "theo", at: CREATED, op: "add" })
    const removed = heard({ value: "theo", at: CHANGED, op: "remove" })
    // From a weaker source too: it neither proposes the value it takes away nor is evidence of the one in force.
    const ofAnother = [added, heard({ ...written("ines", CHANGED), op: "remove" })]
    const ofTheOneInForce = [added, heard({ ...written("theo", CHANGED), op: "remove" })]

    expect(foldSingle(OWNER, [heard({ value: "theo", at: CREATED, op: "remove" })], 1)).toEqual([])
    expect(shown(foldSingle(OWNER, [added, removed], 1))).toBe("theo[10-01T09:30,open)")
    expect(shown(foldSingle(OWNER, ofAnother, 1))).toBe("theo[10-01T09:30,open)")
    expect(evidence(foldSingle(OWNER, ofTheOneInForce, 1), ofTheOneInForce)).toEqual(["1:basis"])
  })

  test("gives the same stretches whatever order the claims come in, and leaves what it is given as it was", () => {
    const frozen = Object.freeze(HISTORY.map((claim) => Object.freeze({ ...claim })))

    const stretches = foldSingle(OWNER, frozen, 1)

    expect(shown(stretches)).toBe(
      "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-14T12:00) [10-14T12:00,10-20T08:00) sam[10-20T08:00,10-25T08:00) theo[10-25T08:00,open) jonas[10-05T08:00,10-10T10:05):disputed ines[11-02T08:00,open):proposed"
    )
    expect(foldSingle(OWNER, [...frozen].reverse(), 1)).toEqual(stretches)
  })

  test("every stretch rests on one basis, and on no claim twice in one role", () => {
    const stretches = foldSingle(OWNER, HISTORY, 1)

    expect(stretches.map((stretch) => stretch.claims.filter((link) => link.role === "basis").length)).toEqual([1, 1, 1, 1, 1, 1, 1])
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
    const message = heard({ ...written("theo", AT), op: "add", key: ASSIGNEES })
    const nobody = heard({ value: "", at: AT, key: ASSIGNEES, object: PULL_REQUEST })

    expect(foldMany(ASSIGNEES, [message], 1)).toEqual([])
    expect(shown(foldMany(ASSIGNEES, [message], 2))).toBe("theo[10-27T11:00,open)")
    expect(foldMany(ASSIGNEES, [nobody], 1)).toEqual([])
  })

  test("reads a claim that sets a value as one that adds it", () => {
    const theo = heard({ value: "theo", at: AT, ordinal: 0, key: ASSIGNEES, object: PULL_REQUEST })
    const maya = heard({ value: "maya", at: AT, ordinal: 1, key: ASSIGNEES, object: PULL_REQUEST })

    // Given in the other order than their places in the source, which is the order they come out in.
    expect(shown(foldMany(ASSIGNEES, [maya, theo], 1))).toBe("theo[10-27T11:00,open) maya[10-27T11:00,open)")
  })
})
