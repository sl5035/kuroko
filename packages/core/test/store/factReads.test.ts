import { describe, expect, test } from "vitest"
import { ensureEntity, recomputeKey, replaceObjectClaims } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount } from "../../src/store/accounts"
import { insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db, SqlValue } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { currentFacts, factEvidence, factHistory, factsAsOf, type Fact } from "../../src/store/facts"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { ACCOUNT, believedOf, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** When the store first took the issue in. */
const FIRST = "2026-10-01T09:31:00.000Z"
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
/** A message of a channel: an object of its own, which a model reads claims from. */
const MESSAGE: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "message:C01/1" }
/** A pull request on github: there an owner is one of several at once. */
const PULL_REQUEST: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }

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

/** The values of the facts a read gave, in the order it gave them. */
function values(facts: readonly Fact[]): string[] {
  return facts.map((fact) => fact.valueKey)
}

/** The values a key held at a moment, as it is believed now or, with a second moment, as it was believed at that one. */
function heldAt(db: Db, key: FactKey, at: string, believedAt?: string): string[] {
  return values(factsAsOf(db, key, { at, believedAt }))
}

/** The steps the engine takes for a statement, as one line. */
function plan(db: Db, sql: string, ...params: SqlValue[]): string {
  return db
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
    .map((step) => step.detail)
    .join(" | ")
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
    insertAccount(db, {
      id: PULL_REQUEST.accountId,
      source: "github",
      label: "A made-up organisation",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    const assignees: FactKey = {
      subjectId: ensureEntity(db, { ...PULL_REQUEST, type: "pull_request", label: "#214" }, CREATED),
      predicate: "owner"
    }
    // What the pull request's own record says, folded as each change comes in.
    const record = (op: Said["op"], value: string, at: string, ordinal: number): void => {
      insertClaim(db, said({ value, at, op, ordinal, key: assignees, object: PULL_REQUEST }))
      recomputeKey(db, assignees, at)
    }
    // Theo's row is written before Maya's: two stretches of one start, stored in the other order than their values'.
    record("add", "theo", CREATED, 0)
    record("add", "maya", CREATED, 1)
    expect(heldAt(db, assignees, "2026-10-05T00:00:00.000Z")).toEqual(["maya", "theo"])
    expect(values(currentFacts(db, assignees.subjectId))).toEqual(["maya", "theo"])
    record("remove", "theo", CHANGED, 2)

    expect(heldAt(db, assignees, "2026-10-05T00:00:00.000Z")).toEqual(["maya", "theo"])
    expect(heldAt(db, assignees, CHANGED)).toEqual(["maya"])
    expect(currentFacts(db, assignees.subjectId)).toMatchObject([{ valueKey: "maya", single: false }])
    // Theo is assigned again ten days later: of two values the one that began later comes first, whatever their values.
    record("add", "theo", "2026-10-20T08:00:00.000Z", 3)
    expect(heldAt(db, assignees, "2026-10-21T00:00:00.000Z")).toEqual(["theo", "maya"])
    expect(values(currentFacts(db, assignees.subjectId))).toEqual(["theo", "maya"])
  })

  test("after a key's rows were written again, nothing was believed before that: the second clock is this installation's own", () => {
    const db = timelineDatabase()
    changeOwner(db)
    const about = "2026-10-12T00:00:00.000Z"
    expect(heldAt(db, OWNER, about, "2026-10-31T23:59:59.999Z")).toEqual(["theo"])

    // What an erasure or a rebuild does to a key: every version of it goes, and the key is folded again from its claims.
    db.run("DELETE FROM fact WHERE subject_id = ? AND predicate = 'owner'", ISSUE)
    recomputeKey(db, OWNER, "2026-11-01T00:00:00.000Z")

    expect(heldAt(db, OWNER, about)).toEqual(["theo"])
    expect(heldAt(db, OWNER, about, "2026-10-31T23:59:59.999Z")).toEqual([])
    expect(heldAt(db, OWNER, about, "2026-11-01T00:00:00.000Z")).toEqual(["theo"])
  })
})

describe("currentFacts", () => {
  test("gives every open stretch of a subject, by predicate, the asserted before the proposed", () => {
    const db = timelineDatabase()
    changeOwner(db)
    // After Theo's change a message names Ines, and a day later somebody in a meeting names Sam: speech ends nothing written.
    const line: ObjectRef = { accountId: "meetings", source: "meeting", objectId: "transcript_segment:meeting-1/4" }
    insertAccount(db, { id: "meetings", source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: CREATED })
    insertClaim(db, said(written("ines", "2026-11-02T08:00:00.000Z")))
    insertClaim(db, said({ value: "sam", at: "2026-11-03T08:00:00.000Z", tier: 3, object: line }))
    recomputeKey(db, OWNER, "2026-11-04T00:00:00.000Z")
    insertClaim(db, said({ value: "state-2", at: CREATED, key: STATUS, kind: "category", text: "In Review", category: "started" }))
    recomputeKey(db, STATUS, RECORDED)

    const open = currentFacts(db, ISSUE)

    expect(open.map((fact) => `${fact.predicate}:${fact.valueKey}:${fact.status}:${fact.tier}`)).toEqual([
      "owner:theo:asserted:1",
      "owner:ines:proposed:2",
      "owner:sam:proposed:3",
      "status:state-2:asserted:1"
    ])
    expect(open[3]).toEqual({
      subjectId: ISSUE,
      predicate: "status",
      episodeId: episodeIdOf(STATUS, "state-2", CREATED),
      single: true,
      valueKind: "category",
      valueKey: "state-2",
      valueText: "In Review",
      valueCategory: "started",
      validFrom: CREATED,
      validTo: null,
      closedBy: null,
      status: "asserted",
      tier: 1,
      recordedAt: RECORDED,
      retractedAt: null,
      retractReason: null
    })
  })

  test("leaves out the facts of another subject", () => {
    const db = timelineDatabase()
    changeOwner(db)
    const otherOwner = neighbours(db)
    const open = (subjectId: string): string[] => currentFacts(db, subjectId).map((fact) => `${fact.predicate}:${fact.valueKey}`)

    expect(open(ISSUE)).toEqual(["owner:theo", "status:state-2"])
    expect(open(otherOwner.subjectId)).toEqual(["owner:sam"])
  })

  test("gives nothing for a subject with no fact, and nothing once its facts are retracted", () => {
    const db = timelineDatabase()

    expect(currentFacts(db, ISSUE)).toEqual([])
    expect(currentFacts(db, "entity-nowhere")).toEqual([])
    changeOwner(db)
    expect(values(currentFacts(db, ISSUE))).toEqual(["theo"])
    // The issue can no longer be seen: its claims go, and what was believed of it is retracted. Theo's stretch never ended.
    replaceObjectClaims(db, ISSUE_OBJECT, [], "2026-10-11T00:00:00.000Z")
    expect(currentFacts(db, ISSUE)).toEqual([])
  })
})

describe("factHistory", () => {
  test("gives the believed stretches of a key newest first: the current value, then what it replaced", () => {
    const db = timelineDatabase()
    changeOwner(db)

    const history = factHistory(db, OWNER)

    expect(values(history)).toEqual(["theo", "maya"])
    expect(history[0]?.episodeId).toBe(episodeIdOf(OWNER, "theo", CHANGED))
    expect(history[1]?.closedBy).toBe(history[0]?.episodeId)
    // Each is the row that the read as of a moment gives, whole.
    expect(history).toEqual([...factsAsOf(db, OWNER, { at: CHANGED }), ...factsAsOf(db, OWNER, { at: CREATED })])
    expect(factHistory(db, STATUS)).toEqual([])
  })

  test("leaves out the stretches of another subject and of another predicate", () => {
    const db = timelineDatabase()
    changeOwner(db)
    const otherOwner = neighbours(db)

    expect(values(factHistory(db, OWNER))).toEqual(["theo", "maya"])
    expect(values(factHistory(db, otherOwner))).toEqual(["sam"])
    expect(values(factHistory(db, STATUS))).toEqual(["state-2"])
  })

  test("gives a proposal that is newer than the current value before it, and counts it toward the limit", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "sam", at: "2026-10-20T08:00:00.000Z" }))
    insertClaim(db, said({ value: "theo", at: "2026-10-25T08:00:00.000Z" }))
    // Two messages: one names Jonas while the tracker says Sam, and one names Ines a week after Theo took over.
    insertClaim(db, said(written("jonas", "2026-10-22T08:00:00.000Z", "message:C01/1")))
    insertClaim(db, said(written("ines", "2026-11-02T08:00:00.000Z", "message:C01/2")))
    recomputeKey(db, OWNER, "2026-11-03T00:00:00.000Z")
    const shown = (limit?: number): string[] => factHistory(db, OWNER, limit).map((fact) => `${fact.valueKey}:${fact.status}`)

    expect(shown(2)).toEqual(["ines:proposed", "theo:asserted"])
    expect(shown()).toEqual(["ines:proposed", "theo:asserted", "jonas:disputed", "sam:asserted"])
    // The current value is the asserted stretch that is open, and what it replaced is the stretch that names it as its closer.
    const history = factHistory(db, OWNER)
    const current = history.find((fact) => fact.status === "asserted" && fact.validTo === null)
    expect(current?.valueKey).toBe("theo")
    expect(values(history.filter((fact) => fact.closedBy === current?.episodeId))).toEqual(["sam"])
  })

  test("gives at most as many as asked for, and all of them when no number is given", () => {
    const db = timelineDatabase()
    // Nine owners, one a day from the first of October.
    for (let day = 1; day <= 9; day += 1) insertClaim(db, said({ value: `person-${day}`, at: `2026-10-0${day}T00:00:00.000Z` }))
    recomputeKey(db, OWNER, RECORDED)

    expect(values(factHistory(db, OWNER, 4))).toEqual(["person-9", "person-8", "person-7", "person-6"])
    expect(factHistory(db, OWNER, 9)).toHaveLength(9)
    expect(factHistory(db, OWNER, 10)).toHaveLength(9)
    expect(factHistory(db, OWNER)).toHaveLength(9)
  })

  test("of the stretches that start at one instant gives the asserted one first, then the others by their values", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "theo", at: CHANGED }))
    // Two messages of that instant name two others. Sam's is folded before Ines's is there, so his row is written first.
    for (const value of ["sam", "ines"]) {
      insertClaim(db, said(written(value, CHANGED, `message:C01/${value}`)))
      recomputeKey(db, OWNER, RECORDED)
    }
    const shown = (limit?: number): string[] => factHistory(db, OWNER, limit).map((fact) => `${fact.valueKey}:${fact.status}`)

    expect(shown()).toEqual(["theo:asserted", "ines:proposed", "sam:proposed"])
    expect(shown(2)).toEqual(["theo:asserted", "ines:proposed"])
  })

  test("leaves out the versions that were retracted", () => {
    const db = timelineDatabase()
    changeOwner(db)

    expect(db.all("SELECT value_key AS value, retract_reason AS why FROM fact ORDER BY id")).toEqual([
      { value: "maya", why: "closed" },
      { value: "theo", why: null },
      { value: "maya", why: null }
    ])
    expect(factHistory(db, OWNER).map((fact) => [fact.valueKey, fact.validTo])).toEqual([
      ["theo", null],
      ["maya", CHANGED]
    ])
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
      { role: "basis", ...ISSUE_OBJECT, eventSeq: 1, quoteStart: null, quoteEnd: null, assertedAt: CREATED },
      { role: "closes", ...ISSUE_OBJECT, eventSeq: 1, quoteStart: null, quoteEnd: null, assertedAt: CHANGED },
      { role: "corroborates", ...MESSAGE, eventSeq: 9, quoteStart: 0, quoteEnd: 10, assertedAt: "2026-10-03T09:15:00.000Z" },
      {
        role: "corroborates",
        ...MESSAGE,
        objectId: "message:C01/2",
        eventSeq: 1,
        quoteStart: 0,
        quoteEnd: 10,
        assertedAt: "2026-10-04T09:15:00.000Z"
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

describe("the reads of the timeline", () => {
  // What the plan of a statement holds when every row it found is sorted, and not only those that tie on what an index orders.
  const SORT_OF_EVERY_ROW = "USE TEMP B-TREE FOR ORDER BY"
  // The list of accounts is the one table every read reads whole, to learn which are on their way out: a handful of rows.
  const butAccounts = (steps: string): string => steps.replaceAll("SCAN source_account", "")

  /** The steps the engine takes for the statement a read runs: the read's own, noted as the read hands it to the connection. */
  function planOf(db: Db, read: (noting: Db) => unknown): string {
    const ran: { sql: string; params: SqlValue[] }[] = []
    const noting: Db = {
      ...db,
      all<T extends object>(sql: string, ...params: SqlValue[]): T[] {
        ran.push({ sql, params })
        return db.all<T>(sql, ...params)
      },
      get<T extends object>(sql: string, ...params: SqlValue[]): T | undefined {
        ran.push({ sql, params })
        return db.get<T>(sql, ...params)
      }
    }
    read(noting)
    return ran.map(({ sql, params }) => plan(db, sql, ...params)).join(" || ")
  }

  test("find a key's stretches through the index of the key, and sort no more than those that start at one instant", () => {
    const db = timelineDatabase()

    const history = planOf(db, (noting) => factHistory(noting, OWNER, 4))
    const asOfNow = planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED }))
    const asOfThen = planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED, believedAt: RECORDED }))

    expect(history).toContain("USING INDEX fact_key (subject_id=? AND predicate=?)")
    expect(history).not.toContain(SORT_OF_EVERY_ROW)
    for (const steps of [asOfNow, asOfThen]) {
      expect(steps).toContain("USING INDEX fact_key (subject_id=? AND predicate=? AND valid_from<?)")
      expect(steps).not.toContain(SORT_OF_EVERY_ROW)
    }
  })

  test("find a subject's open stretches through the same index, and the evidence of a stretch without reading a table whole but the list of accounts", () => {
    const db = timelineDatabase()

    const current = planOf(db, (noting) => currentFacts(noting, ISSUE))
    const evidence = planOf(db, (noting) => factEvidence(noting, episodeIdOf(OWNER, "maya", CREATED)))

    expect(current).toContain("USING INDEX fact_key (subject_id=?)")
    expect(current).not.toContain(SORT_OF_EVERY_ROW)
    expect(evidence).toMatch(/^SEARCH fact USING INDEX fact_one_version \(episode_id=\?\)/)
    expect(butAccounts(evidence)).not.toContain("SCAN")
  })

  test("ask whether an account is on its way out through the subject's id and the key's claims, once for a read of one key, and read no other table whole", () => {
    const db = timelineDatabase()

    const ofOneKey = [
      planOf(db, (noting) => factHistory(noting, OWNER, 4)),
      planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED })),
      planOf(db, (noting) => factsAsOf(noting, OWNER, { at: CHANGED, believedAt: RECORDED }))
    ]
    // A subject's open stretches are of several keys, and a stretch's key is known only by its row: these two ask row by row.
    const ofEachRowsKey = [
      planOf(db, (noting) => currentFacts(noting, ISSUE)),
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
    // What speaks of a topic is found by the topic's id.
    expect(entity).toContain("SEARCH claim USING INDEX claim_key (subject_id=?)")
    expect(butAccounts(entity)).not.toContain("SCAN")
  })
})
