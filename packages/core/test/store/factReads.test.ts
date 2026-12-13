import { describe, expect, test } from "vitest"
import { ensureEntity, recomputeKey, replaceObjectClaims } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount } from "../../src/store/accounts"
import { insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import {
  deleteRetractedBefore,
  factEvidence,
  factsAsOf,
  oldestRetraction,
  subjectFacts,
  timelineKeys,
  type Fact
} from "../../src/store/facts"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, believedOf, CHANGED, CREATED, insertFact, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** When the store first took the issue in. */
const FIRST = "2026-10-01T09:31:00.000Z"
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
/** A message of a channel: an object of its own, which a model reads claims from. */
const MESSAGE: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "message:C01/1" }
/** A pull request on github: there an owner is one of several at once. */
const PULL_REQUEST: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }
/** What the plan of a statement holds when every row it found is sorted, and not only those that tie on what an index orders. */
const SORT_OF_EVERY_ROW = "USE TEMP B-TREE FOR ORDER BY"
/** When the second issue was read again and said nothing more, when Sam took the first issue over, and when that was folded. */
const READ_AGAIN = "2026-10-15T00:00:00.000Z"
const SAM_TOOK_OVER = "2026-10-20T08:00:00.000Z"
const FOLDED_SAM = "2026-10-20T08:01:00.000Z"
/** A moment after every other a test names: whatever is retracted was retracted before it. */
const LAST_MOMENT = "9999-12-31T23:59:59.999Z"

/** What a message says: written text, one tier below a tracker's own word. Each message is an object of its own. */
function written(value: string, at: string, message = MESSAGE.objectId): Said {
  return { value, at, tier: 2, object: { ...MESSAGE, objectId: message } }
}

/** A change of owner as the store takes it in: Maya from the start, then Theo, each folded a minute after it happened. */
function changeOwner(db: Db): void {
  insertClaim(db, said({ value: "maya", at: CREATED, text: "Maya Okafor" }))
  recomputeKey(db, OWNER, FIRST)
  insertClaim(db, said({ value: "theo", at: CHANGED, text: "Theo Brandt" }))
  recomputeKey(db, OWNER, RECORDED)
}

/**
 * What stands beside the first issue's owner in the table: a second issue with an owner of its own, and the first issue's
 * state. Returns the key of the second issue's owner.
 */
function neighbours(db: Db): FactKey {
  const secondIssue: ObjectRef = { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }
  const otherOwner: FactKey = {
    subjectId: ensureEntity(db, { ...secondIssue, type: "issue", label: "ENG-102" }, CREATED),
    predicate: "owner"
  }
  insertClaim(db, said({ value: "sam", at: CREATED, key: otherOwner, object: secondIssue }))
  recomputeKey(db, otherOwner, FIRST)
  insertClaim(db, said({ value: "state-2", at: CREATED, key: STATUS, kind: "category", text: "In Review", category: "started" }))
  recomputeKey(db, STATUS, FIRST)
  return otherOwner
}

/** Stores the pull request's account and the pull request, and returns the key of its owners. */
function pullRequestOwners(db: Db): FactKey {
  insertAccount(db, {
    id: PULL_REQUEST.accountId,
    source: "github",
    label: "A made-up organisation",
    config: {},
    status: "connected",
    createdAt: CREATED
  })
  return { subjectId: ensureEntity(db, { ...PULL_REQUEST, type: "pull_request", label: "#214" }, CREATED), predicate: "owner" }
}

/** The values of the facts a read gave, in the order it gave them. */
function values(facts: readonly Fact[]): string[] {
  return facts.map((fact) => fact.valueKey)
}

/** The values a key held at a moment, as it is believed now or, with a second moment, as it was believed at that one. */
function heldAt(db: Db, key: FactKey, at: string, believedAt?: string): string[] {
  return values(factsAsOf(db, key, { at, believedAt }))
}

/**
 * Three versions that stopped being believed: the first issue's owner as it stood before each of its two changes, and the
 * second issue's owner once its record said nothing more. Returns the second issue's owner.
 */
function threeRetracted(db: Db): FactKey {
  changeOwner(db)
  const secondOwner = neighbours(db)
  insertClaim(db, said({ value: "sam", at: SAM_TOOK_OVER, text: "Sam Whitlock", ordinal: 1 }))
  recomputeKey(db, OWNER, FOLDED_SAM)
  replaceObjectClaims(db, { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }, [], READ_AGAIN)
  return secondOwner
}

/** When each retracted version was retracted, oldest first. */
function retractions(db: Db): string[] {
  return db
    .all<{ at: string }>("SELECT retracted_at AS at FROM fact WHERE retracted_at IS NOT NULL ORDER BY retracted_at")
    .map((row) => row.at)
}

describe("factsAsOf", () => {
  test("gives the value that held at a moment, and none before the first", () => {
    const db = timelineDatabase()
    changeOwner(db)

    expect(heldAt(db, OWNER, "2026-10-05T00:00:00.000Z")).toEqual(["maya"])
    expect(heldAt(db, OWNER, "2026-09-30T00:00:00.000Z")).toEqual([])
    expect(heldAt(db, OWNER, "2026-12-06T00:00:00.000Z")).toEqual(["theo"])
  })

  test("at the instant of a change gives the new value, and a millisecond before it the old", () => {
    const db = timelineDatabase()
    changeOwner(db)

    expect(heldAt(db, OWNER, CHANGED)).toEqual(["theo"])
    expect(heldAt(db, OWNER, "2026-10-10T10:04:59.999Z")).toEqual(["maya"])
    expect(heldAt(db, OWNER, CREATED)).toEqual(["maya"])
    expect(heldAt(db, OWNER, "2026-10-01T09:29:59.999Z")).toEqual([])
  })

  test("gives the whole row of the version that is believed", () => {
    const db = timelineDatabase()
    changeOwner(db)

    expect(factsAsOf(db, OWNER, { at: "2026-10-05T00:00:00.000Z" })).toEqual([
      {
        subjectId: ISSUE,
        predicate: "owner",
        episodeId: episodeIdOf(OWNER, "maya", CREATED),
        single: true,
        valueKind: "identity",
        valueKey: "maya",
        valueText: "Maya Okafor",
        valueCategory: null,
        validFrom: CREATED,
        validTo: CHANGED,
        closedBy: episodeIdOf(OWNER, "theo", CHANGED),
        status: "asserted",
        tier: 1,
        recordedAt: RECORDED,
        retractedAt: null,
        retractReason: null
      }
    ])
  })

  test("as believed at a moment gives what this installation held then: the old value until the change was recorded", () => {
    const db = timelineDatabase()
    changeOwner(db)
    const about = "2026-10-12T00:00:00.000Z"

    expect(heldAt(db, OWNER, about, "2026-10-05T00:00:00.000Z")).toEqual(["maya"])
    expect(heldAt(db, OWNER, about, "2026-12-06T00:00:00.000Z")).toEqual(["theo"])
    expect(heldAt(db, OWNER, about, RECORDED)).toEqual(["theo"])
    expect(heldAt(db, OWNER, about, "2026-10-10T10:05:59.999Z")).toEqual(["maya"])
    expect(heldAt(db, OWNER, about, FIRST)).toEqual(["maya"])
    expect(heldAt(db, OWNER, about, "2026-10-01T09:30:59.999Z")).toEqual([])
    // What was held on the fifth is the version that has been retracted since: Maya's stretch while it was still open.
    expect(factsAsOf(db, OWNER, { at: about, believedAt: "2026-10-05T00:00:00.000Z" })).toMatchObject([
      { valueKey: "maya", validTo: null, closedBy: null, recordedAt: FIRST, retractedAt: RECORDED, retractReason: "closed" }
    ])
  })

  test("leaves out what is only proposed or disputed, on either clock", () => {
    const db = timelineDatabase()
    changeOwner(db)
    // Two messages: one names Jonas in Maya's time, against the tracker, and one names Ines after Theo.
    insertClaim(db, said(written("jonas", "2026-10-05T08:00:00.000Z", "message:C01/1")))
    insertClaim(db, said(written("ines", "2026-11-02T08:00:00.000Z", "message:C01/2")))
    recomputeKey(db, OWNER, "2026-11-03T00:00:00.000Z")
    expect(believedOf(db, OWNER)).toBe(
      "maya[10-01T09:30,10-10T10:05) jonas[10-05T08:00,10-10T10:05):disputed theo[10-10T10:05,open) ines[11-02T08:00,open):proposed"
    )
    // A third states a decision, which written text decides: as weak a word as the two others, and asserted.
    const decision: FactKey = { subjectId: ISSUE, predicate: "decision" }
    const stated = written("3", "2026-11-02T08:00:00.000Z", "message:C01/3")
    insertClaim(db, said({ ...stated, kind: "text", text: "Retry three times", key: decision }))
    recomputeKey(db, decision, "2026-11-03T00:00:00.000Z")
    expect(believedOf(db, decision)).toBe("3[11-02T08:00,open)")

    for (const believedAt of [undefined, "2026-11-04T00:00:00.000Z"]) {
      expect(heldAt(db, OWNER, "2026-10-06T00:00:00.000Z", believedAt), believedAt).toEqual(["maya"])
      expect(heldAt(db, OWNER, "2026-11-05T00:00:00.000Z", believedAt), believedAt).toEqual(["theo"])
      expect(heldAt(db, decision, "2026-11-05T00:00:00.000Z", believedAt), believedAt).toEqual(["3"])
    }
  })

  test("leaves out the facts of another subject and of another predicate, on either clock", () => {
    const db = timelineDatabase()
    changeOwner(db)
    const otherOwner = neighbours(db)
    const at = "2026-10-05T00:00:00.000Z"

    for (const believedAt of [undefined, "2026-12-06T00:00:00.000Z"]) {
      expect(heldAt(db, OWNER, at, believedAt), believedAt).toEqual(["maya"])
      expect(heldAt(db, otherOwner, at, believedAt), believedAt).toEqual(["sam"])
      expect(heldAt(db, STATUS, at, believedAt), believedAt).toEqual(["state-2"])
    }
  })

  test("gives every value of a key that holds several, in the order of their values", () => {
    const db = timelineDatabase()
    const assignees = pullRequestOwners(db)
    // What the pull request's own record says, folded as each change comes in.
    const record = (op: Said["op"], value: string, at: string, ordinal: number): void => {
      insertClaim(db, said({ value, at, op, ordinal, key: assignees, object: PULL_REQUEST }))
      recomputeKey(db, assignees, at)
    }
    // Theo's row is written before Maya's: two stretches of one start, stored in the other order than their values'.
    record("add", "theo", CREATED, 0)
    record("add", "maya", CREATED, 1)
    expect(heldAt(db, assignees, "2026-10-05T00:00:00.000Z")).toEqual(["maya", "theo"])
    record("remove", "theo", CHANGED, 2)

    expect(heldAt(db, assignees, "2026-10-05T00:00:00.000Z")).toEqual(["maya", "theo"])
    expect(heldAt(db, assignees, CHANGED)).toEqual(["maya"])
    expect(factsAsOf(db, assignees, { at: CHANGED })).toMatchObject([{ valueKey: "maya", single: false }])
    // Theo is assigned again ten days later: of two values the one that began later comes first, whatever their values.
    record("add", "theo", "2026-10-20T08:00:00.000Z", 3)
    expect(heldAt(db, assignees, "2026-10-21T00:00:00.000Z")).toEqual(["theo", "maya"])
  })

  test("after a key's rows were written again, nothing was believed before that: the second clock is this installation's own", () => {
    const db = timelineDatabase()
    changeOwner(db)
    const about = "2026-10-12T00:00:00.000Z"
    expect(heldAt(db, OWNER, about, "2026-10-31T23:59:59.999Z")).toEqual(["theo"])

    // What an erasure does to a key: every version of it goes, and the key is folded again from its claims.
    db.run("DELETE FROM fact WHERE subject_id = ? AND predicate = 'owner'", ISSUE)
    recomputeKey(db, OWNER, "2026-11-01T00:00:00.000Z")

    expect(heldAt(db, OWNER, about)).toEqual(["theo"])
    expect(heldAt(db, OWNER, about, "2026-10-31T23:59:59.999Z")).toEqual([])
    expect(heldAt(db, OWNER, about, "2026-11-01T00:00:00.000Z")).toEqual(["theo"])
  })
})

describe("subjectFacts", () => {
  test("gives every believed stretch of a subject, by predicate and within one newest first, each with how its beginning is known", () => {
    const db = timelineDatabase()
    const decision: FactKey = { subjectId: ISSUE, predicate: "decision" }
    // The issue was Maya's when it was made, which no change tells of, and Theo's since a change. Two messages name others:
    // Jonas in Maya's time, against the tracker, and Ines after Theo, with the day she takes it over.
    insertClaim(db, { ...said({ value: "maya", at: CREATED, text: "Maya Okafor" }), effectiveBasis: "created" })
    insertClaim(db, said({ value: "theo", at: CHANGED, text: "Theo Brandt" }))
    insertClaim(db, said(written("jonas", "2026-10-05T08:00:00.000Z", "message:C01/1")))
    insertClaim(db, { ...said(written("ines", "2026-11-02T08:00:00.000Z", "message:C01/2")), effectiveBasis: "stated" })
    // Its state is what a version showed, with no change to tell since when, and a third message decided something.
    const state = said({ value: "state-2", at: CHANGED, key: STATUS, kind: "category", text: "In Review", category: "started" })
    insertClaim(db, { ...state, effectiveBasis: "observed" })
    insertClaim(db, said({ ...written("3", CREATED, "message:C01/3"), kind: "text", text: "Retry three times", key: decision }))
    for (const key of [OWNER, STATUS, decision]) recomputeKey(db, key, RECORDED)

    const stretches = subjectFacts(db, ISSUE)

    expect(stretches.map(({ predicate, valueKey, status, basis }) => `${predicate} ${valueKey} ${status} ${basis}`)).toEqual([
      "decision 3 asserted said",
      "owner ines proposed stated",
      "owner theo asserted recorded",
      "owner jonas disputed said",
      "owner maya asserted created",
      "status state-2 asserted observed"
    ])
    // Each is the whole row of the version that is believed, and how its beginning is known beside it.
    expect(stretches[4]).toEqual({
      subjectId: ISSUE,
      predicate: "owner",
      episodeId: episodeIdOf(OWNER, "maya", CREATED),
      single: true,
      valueKind: "identity",
      valueKey: "maya",
      valueText: "Maya Okafor",
      valueCategory: null,
      validFrom: CREATED,
      validTo: CHANGED,
      closedBy: episodeIdOf(OWNER, "theo", CHANGED),
      status: "asserted",
      tier: 1,
      recordedAt: RECORDED,
      retractedAt: null,
      retractReason: null,
      basis: "created"
    })
    expect(stretches[5]).toMatchObject({ valueText: "In Review", valueCategory: "started", validTo: null, closedBy: null })
  })

  test("takes how a stretch's beginning is known from the claim it began with, also where another claim it rests on comes first", () => {
    const db = timelineDatabase()
    // The ids are given by hand, so that each stretch's own claim is the last of those it rests on in the order of their ids.
    insertClaim(db, { ...said({ value: "maya", at: CREATED }), id: "claim-3", effectiveBasis: "created" })
    insertClaim(db, { ...said({ value: "theo", at: CHANGED }), id: "claim-2" })
    // A message agrees with the tracker two days after the change.
    insertClaim(db, { ...said(written("theo", "2026-10-12T08:00:00.000Z")), id: "claim-1" })
    recomputeKey(db, OWNER, RECORDED)
    const restsOn = (value: string): string[] =>
      db
        .all<{ link: string }>(
          `SELECT claim_id || ' ' || role AS link FROM fact_claim JOIN fact ON fact.id = fact_id
           WHERE value_key = ? AND retracted_at IS NULL ORDER BY claim_id`,
          value
        )
        .map((row) => row.link)

    expect(restsOn("maya")).toEqual(["claim-2 closes", "claim-3 basis"])
    expect(restsOn("theo")).toEqual(["claim-1 corroborates", "claim-2 basis"])
    expect(subjectFacts(db, ISSUE).map(({ valueKey, basis }) => `${valueKey} ${basis}`)).toEqual(["theo recorded", "maya created"])
  })

  test("leaves out the versions that were retracted, and the facts of another subject", () => {
    const db = timelineDatabase()
    const shown = (subjectId: string): string[] => subjectFacts(db, subjectId).map((fact) => `${fact.predicate}:${fact.valueKey}`)
    expect(shown(ISSUE)).toEqual([])
    changeOwner(db)
    const otherOwner = neighbours(db)

    // Maya's stretch has two versions: the open one was retracted when Theo's change closed it.
    expect(
      db.all("SELECT value_key AS value, retract_reason AS why FROM fact WHERE predicate = 'owner' AND subject_id = ? ORDER BY id", ISSUE)
    ).toEqual([
      { value: "maya", why: "closed" },
      { value: "theo", why: null },
      { value: "maya", why: null }
    ])
    expect(subjectFacts(db, ISSUE).map((fact) => [fact.predicate, fact.valueKey, fact.validTo])).toEqual([
      ["owner", "theo", null],
      ["owner", "maya", CHANGED],
      ["status", "state-2", null]
    ])
    expect(shown(otherOwner.subjectId)).toEqual(["owner:sam"])
    expect(shown("entity-nowhere")).toEqual([])
    // The issue can no longer be seen: its claims go, and what was believed of it is retracted. Theo's stretch never ended.
    replaceObjectClaims(db, ISSUE_OBJECT, [], "2026-10-11T00:00:00.000Z")
    expect(shown(ISSUE)).toEqual([])
    expect(shown(otherOwner.subjectId)).toEqual(["owner:sam"])
  })

  test("of the stretches of one key that start at one instant gives the asserted one first, then the others by their values", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "theo", at: CHANGED }))
    // Two messages of that instant name two others. Sam's is folded before Ines's is there, so his row is written first.
    for (const value of ["sam", "ines"]) {
      insertClaim(db, said(written(value, CHANGED, `message:C01/${value}`)))
      recomputeKey(db, OWNER, RECORDED)
    }

    expect(subjectFacts(db, ISSUE).map((fact) => `${fact.valueKey}:${fact.status}`)).toEqual([
      "theo:asserted",
      "ines:proposed",
      "sam:proposed"
    ])
  })

  test("gives every stretch of a key that holds several values, and says of each that the key holds several", () => {
    const db = timelineDatabase()
    const assignees = pullRequestOwners(db)
    // Theo and Maya have the pull request from the start. Theo leaves at the change, and is assigned again ten days later.
    const record: [op: Said["op"], value: string, at: string][] = [
      ["add", "theo", CREATED],
      ["add", "maya", CREATED],
      ["remove", "theo", CHANGED],
      ["add", "theo", "2026-10-20T08:00:00.000Z"]
    ]
    for (const [ordinal, [op, value, at]] of record.entries()) {
      insertClaim(db, said({ value, at, op, ordinal, key: assignees, object: PULL_REQUEST }))
    }
    recomputeKey(db, assignees, RECORDED)

    expect(subjectFacts(db, assignees.subjectId).map(({ valueKey, validTo, single }) => ({ valueKey, validTo, single }))).toEqual([
      { valueKey: "theo", validTo: null, single: false },
      { valueKey: "maya", validTo: null, single: false },
      { valueKey: "theo", validTo: CHANGED, single: false }
    ])
  })

  test("finds them through the index of the key, and asks for each one's basis through its own links", () => {
    const db = timelineDatabase()

    const steps = planOf(db, (noting) => subjectFacts(noting, ISSUE))

    expect(steps).toMatch(/^SEARCH fact USING INDEX fact_key \(subject_id=\?\)/)
    // The index gives a subject's stretches by predicate and then newest first: only those of one key and one instant are sorted.
    expect(steps).not.toContain(SORT_OF_EVERY_ROW)
    expect(steps).toContain("SEARCH link USING PRIMARY KEY (fact_id=?)")
    expect(steps).toContain("SEARCH claim USING INDEX sqlite_autoindex_claim_1 (id=?)")
  })
})

describe("factEvidence", () => {
  test("gives the claims the believed version of a stretch rests on, by role and then oldest first", () => {
    const db = timelineDatabase()
    changeOwner(db)
    // Two messages agree that Maya has the issue. The one written first speaks of the later time and has the greater id,
    // so that the order they were written in is neither the order of the times they speak of nor that of their ids.
    const first: NewClaim = {
      ...said(written("maya", "2026-10-02T08:00:00.000Z", "message:C01/1")),
      id: "claim-of-the-first-message",
      eventSeq: 9,
      assertedAt: "2026-10-03T09:15:00.000Z"
    }
    const second: NewClaim = {
      ...said(written("maya", "2026-10-01T12:00:00.000Z", "message:C01/2")),
      id: "claim-of-a-later-message",
      assertedAt: "2026-10-04T09:15:00.000Z"
    }
    insertClaim(db, second)
    insertClaim(db, first)
    recomputeKey(db, OWNER, "2026-10-11T00:00:00.000Z")

    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toEqual([
      { role: "basis", ...ISSUE_OBJECT, eventSeq: 1, quoteStart: null, quoteEnd: null, assertedAt: CREATED, speechAct: null },
      { role: "closes", ...ISSUE_OBJECT, eventSeq: 1, quoteStart: null, quoteEnd: null, assertedAt: CHANGED, speechAct: null },
      {
        role: "corroborates",
        ...MESSAGE,
        eventSeq: 9,
        quoteStart: 0,
        quoteEnd: 10,
        assertedAt: "2026-10-03T09:15:00.000Z",
        speechAct: "states"
      },
      {
        role: "corroborates",
        ...MESSAGE,
        objectId: "message:C01/2",
        eventSeq: 1,
        quoteStart: 0,
        quoteEnd: 10,
        assertedAt: "2026-10-04T09:15:00.000Z",
        speechAct: "states"
      }
    ])
  })

  test("gives nothing for a stretch that is not believed, and nothing for a name no stretch has", () => {
    const db = timelineDatabase()
    const announced = "2026-10-09T10:00:00.000Z"
    insertClaim(db, said({ value: "maya", at: CREATED }))
    // A message says a day early that Theo takes the issue: a proposal of its own, until the tracker shows the change.
    insertClaim(db, said(written("theo", announced)))
    recomputeKey(db, OWNER, "2026-10-09T10:01:00.000Z")
    expect(factEvidence(db, episodeIdOf(OWNER, "theo", announced))).toMatchObject([{ role: "basis", ...MESSAGE }])
    insertClaim(db, said({ value: "theo", at: CHANGED }))
    recomputeKey(db, OWNER, RECORDED)

    // The proposal's version is retracted and keeps its link in the table: the read gives the evidence of no such version.
    expect(db.all("SELECT role FROM fact_claim JOIN fact ON fact.id = fact_id WHERE retract_reason = 'gone'")).toEqual([{ role: "basis" }])
    expect(factEvidence(db, episodeIdOf(OWNER, "theo", announced))).toEqual([])
    expect(factEvidence(db, "no such stretch")).toEqual([])
  })
})

describe("timelineKeys", () => {
  const DUE: FactKey = { subjectId: ISSUE, predicate: "due_date" }
  /** The owner of a second issue, whose entity is stored by hand so that its id sorts after the first issue's. */
  const SECOND_OWNER: FactKey = { subjectId: "entity-eng-102", predicate: "owner" }

  /** Keys held each in another way: by claims and versions, by a claim alone, by a believed version alone, by a retracted one alone. */
  function keysHeldEveryWay(db: Db): void {
    changeOwner(db)
    // A claim stored and not folded: no version rests on it.
    insertClaim(db, said({ value: "state-2", at: CREATED, key: STATUS, kind: "category", text: "In Review", category: "started" }))
    // A version written by hand with no claim under it.
    insertFact(db, { episode: "due-1", value: "2026-11-14", from: CREATED, predicate: "due_date", kind: "date" })
    const secondIssue: ObjectRef = { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }
    insert(db, "entity", {
      id: SECOND_OWNER.subjectId,
      type: "issue",
      account_id: ACCOUNT,
      source: "linear",
      object_id: "issue:ENG-102",
      label: "ENG-102",
      created_at: CREATED
    })
    insertClaim(db, said({ value: "sam", at: CREATED, key: SECOND_OWNER, object: secondIssue }))
    recomputeKey(db, SECOND_OWNER, FIRST)
    // Read again with nothing: its one version stops being believed, and no claim is left of it.
    replaceObjectClaims(db, secondIssue, [], RECORDED)
  }

  /** How many claims of a key there are, how many believed versions, and how many retracted. */
  function heldBy(db: Db, { subjectId, predicate }: FactKey): unknown {
    return db.get(
      `SELECT (SELECT count(*) FROM claim WHERE subject_id = ?1 AND predicate = ?2) AS claims,
         (SELECT count(*) FROM fact WHERE subject_id = ?1 AND predicate = ?2 AND retracted_at IS NULL) AS believed,
         (SELECT count(*) FROM fact WHERE subject_id = ?1 AND predicate = ?2 AND retracted_at IS NOT NULL) AS retracted`,
      subjectId,
      predicate
    )
  }

  test("gives each key once, whether claims, believed versions or retracted ones alone hold it, in the order of subject and predicate", () => {
    const db = timelineDatabase()
    keysHeldEveryWay(db)

    expect([DUE, OWNER, STATUS, SECOND_OWNER].map((key) => heldBy(db, key))).toEqual([
      { claims: 0, believed: 1, retracted: 0 },
      { claims: 2, believed: 2, retracted: 1 },
      { claims: 1, believed: 0, retracted: 0 },
      { claims: 0, believed: 0, retracted: 1 }
    ])
    expect(timelineKeys(db, { limit: 10 })).toEqual([DUE, OWNER, STATUS, SECOND_OWNER])
  })

  test("gives at most as many as the limit, from the key after the one it is given, and none after the last", () => {
    const db = timelineDatabase()
    keysHeldEveryWay(db)

    expect(timelineKeys(db, { limit: 2 })).toEqual([DUE, OWNER])
    expect(timelineKeys(db, { after: OWNER, limit: 2 })).toEqual([STATUS, SECOND_OWNER])
    expect(timelineKeys(db, { after: STATUS, limit: 2 })).toEqual([SECOND_OWNER])
    expect(timelineKeys(db, { after: SECOND_OWNER, limit: 2 })).toEqual([])
    expect(timelineKeys(timelineDatabase(), { limit: 2 })).toEqual([])
  })

  test("merges the keys of the claims and those of the versions as their two indexes give them, from where the page before ended", () => {
    const db = timelineDatabase()
    // Each side is read in the order of its index alone, and the two are merged: no row is sorted, and no table read whole.
    const merged = [
      "MERGE (UNION)",
      "LEFT",
      "SEARCH claim USING COVERING INDEX claim_key ((subject_id,predicate)>(?,?))",
      "RIGHT",
      "SEARCH fact USING COVERING INDEX fact_key ((subject_id,predicate)>(?,?))"
    ].join(" | ")

    const steps = [
      planOf(db, (noting) => timelineKeys(noting, { limit: 200 })),
      planOf(db, (noting) => timelineKeys(noting, { after: OWNER, limit: 200 }))
    ]

    expect(steps).toEqual([merged, merged])
  })
})

describe("deleteRetractedBefore", () => {
  test("deletes the versions retracted at the moment or before it, the oldest first and so many at most, and gives whose each was", () => {
    const db = timelineDatabase()
    const secondOwner = threeRetracted(db)
    expect(retractions(db)).toEqual([RECORDED, READ_AGAIN, FOLDED_SAM])

    expect(deleteRetractedBefore(db, "2026-10-20T08:00:59.999Z", 1)).toEqual([ISSUE])
    expect(retractions(db)).toEqual([READ_AGAIN, FOLDED_SAM])
    expect(deleteRetractedBefore(db, "2026-10-20T08:00:59.999Z", 10)).toEqual([secondOwner.subjectId])
    expect(retractions(db)).toEqual([FOLDED_SAM])
    expect(deleteRetractedBefore(db, FOLDED_SAM, 10)).toEqual([ISSUE])
    expect(retractions(db)).toEqual([])
    expect(deleteRetractedBefore(db, LAST_MOMENT, 10)).toEqual([])
  })

  test("gives a subject once for each of its versions that went", () => {
    const db = timelineDatabase()
    const secondOwner = threeRetracted(db)

    const subjects = deleteRetractedBefore(db, FOLDED_SAM, 10)

    expect(subjects.toSorted()).toEqual([ISSUE, ISSUE, secondOwner.subjectId].toSorted())
  })

  test("leaves every believed version, open or closed, whatever its age, and every claim; no link names a version it deleted", () => {
    const db = timelineDatabase()
    threeRetracted(db)
    const believed = db.all("SELECT * FROM fact WHERE retracted_at IS NULL ORDER BY id")
    const claims = db.all("SELECT * FROM claim ORDER BY id")
    const links = (): unknown[] => db.all("SELECT * FROM fact_claim ORDER BY fact_id, claim_id, role")
    const linksOfBelieved = db.all(
      "SELECT * FROM fact_claim WHERE fact_id IN (SELECT id FROM fact WHERE retracted_at IS NULL) ORDER BY fact_id, claim_id, role"
    )
    const retractedIds = db.all<{ id: number }>("SELECT id FROM fact WHERE retracted_at IS NOT NULL").map((row) => row.id)
    const linksOfRetracted = (): number =>
      db.get<{ links: number }>(
        `SELECT count(*) AS links FROM fact_claim WHERE fact_id IN (${retractedIds.map(() => "?").join(", ")})`,
        ...retractedIds
      )?.links ?? -1
    // The versions of Maya's and Theo's open stretches still rest on the claims that opened them.
    expect(linksOfRetracted()).toBe(2)
    const owners = "maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-20T08:00) sam[10-20T08:00,open)"
    expect(believedOf(db, OWNER)).toBe(owners)

    expect(deleteRetractedBefore(db, LAST_MOMENT, 10)).toHaveLength(3)

    expect(believedOf(db, OWNER)).toBe(owners)
    expect(db.all("SELECT * FROM fact ORDER BY id")).toEqual(believed)
    expect(db.all("SELECT * FROM claim ORDER BY id")).toEqual(claims)
    expect(links()).toEqual(linksOfBelieved)
    expect(linksOfRetracted()).toBe(0)
  })

  test("finds the versions that are due through the index of retractions, and the links of each by its own id", () => {
    const db = timelineDatabase()
    threeRetracted(db)

    const steps = planOf(db, (noting) => deleteRetractedBefore(noting, FOLDED_SAM, 200))

    expect(steps).toBe(
      [
        "SEARCH fact USING INTEGER PRIMARY KEY (rowid=?)",
        "LIST SUBQUERY 1",
        "SEARCH fact USING COVERING INDEX fact_retracted (retracted_at>? AND retracted_at<?)",
        "SEARCH fact_claim USING PRIMARY KEY (fact_id=?)"
      ].join(" | ")
    )
  })
})

describe("oldestRetraction", () => {
  test("gives when the version retracted longest ago was retracted, and nothing where no version was", () => {
    const db = timelineDatabase()
    expect(oldestRetraction(db)).toBeUndefined()
    // One believed version, which nothing has replaced yet.
    insertClaim(db, said({ value: "maya", at: CREATED, text: "Maya Okafor" }))
    recomputeKey(db, OWNER, FIRST)
    expect(oldestRetraction(db)).toBeUndefined()

    const other = timelineDatabase()
    threeRetracted(other)
    expect(oldestRetraction(other)).toBe(RECORDED)
    deleteRetractedBefore(other, RECORDED, 10)
    expect(oldestRetraction(other)).toBe(READ_AGAIN)
  })

  test("reads it from the index of retractions alone", () => {
    const db = timelineDatabase()
    threeRetracted(db)

    expect(planOf(db, (noting) => oldestRetraction(noting))).toBe("SEARCH fact USING COVERING INDEX fact_retracted (retracted_at>?)")
  })
})

describe("the reads of the timeline", () => {
  // The list of accounts is the one table every read reads whole, to learn which are on their way out: a handful of rows.
  const butAccounts = (steps: string): string => steps.replaceAll("SCAN source_account", "")

  test("find a key's stretches through the index of the key, and sort no more than those that start at one instant", () => {
    const db = timelineDatabase()

    const asOfNow = planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED }))
    const asOfThen = planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED, believedAt: RECORDED }))

    for (const steps of [asOfNow, asOfThen]) {
      expect(steps).toContain("USING INDEX fact_key (subject_id=? AND predicate=? AND valid_from<?)")
      expect(steps).not.toContain(SORT_OF_EVERY_ROW)
    }
  })

  test("find the evidence of a stretch without reading a table whole but the list of accounts", () => {
    const db = timelineDatabase()

    const evidence = planOf(db, (noting) => factEvidence(noting, episodeIdOf(OWNER, "maya", CREATED)))

    expect(evidence).toMatch(/^SEARCH fact USING INDEX fact_one_version \(episode_id=\?\)/)
    expect(butAccounts(evidence)).not.toContain("SCAN")
  })

  test("ask whether an account is on its way out through the subject's id and the key's claims, once for a read of one key, and read no other table whole", () => {
    const db = timelineDatabase()

    const ofOneKey = [
      planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED })),
      planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED, believedAt: RECORDED }))
    ]
    // A subject's stretches are of several keys, and a stretch's key is known only by its row: these two ask row by row.
    const ofEachRowsKey = [
      planOf(db, (noting) => subjectFacts(noting, ISSUE)),
      planOf(db, (noting) => factEvidence(noting, episodeIdOf(OWNER, "maya", CREATED)))
    ]
    const entity = planOf(db, (noting) => readEntity(noting, ISSUE))

    for (const steps of [...ofOneKey, ...ofEachRowsKey]) {
      expect(steps).toContain("SEARCH entity USING INDEX sqlite_autoindex_entity_1 (id=?)")
      expect(steps).toContain("SEARCH said USING INDEX claim_key (subject_id=? AND predicate=?)")
      expect(butAccounts(steps)).not.toContain("SCAN")
    }
    // A plan marks so a condition that is worked out for every row the statement finds, and not once for the statement.
    for (const steps of ofOneKey) expect(steps).not.toContain("CORRELATED")
    expect(entity).toMatch(/^SEARCH entity USING INDEX sqlite_autoindex_entity_1 \(id=\?\)/)
    // What speaks of a topic is found by the topic's id, both times the read asks: for an account that stays, and for one that goes.
    expect(entity.match(/SEARCH claim USING INDEX claim_key \(subject_id=\?\)/g)).toHaveLength(2)
    expect(butAccounts(entity)).not.toContain("SCAN")
  })

  test("read a topic's label through the index of the topic's decision claims, and each one's question by its claim", () => {
    const steps = planOf(timelineDatabase(), (noting) => readEntity(noting, "topic-retries"))

    expect(steps).toContain("SEARCH c USING INDEX claim_key (subject_id=? AND predicate=?)")
    expect(steps).toContain("SEARCH q USING PRIMARY KEY (claim_id=?)")
    expect(butAccounts(steps)).not.toContain("SCAN")
  })
})
