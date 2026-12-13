import { describe, expect, test } from "vitest"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { factEvidence, factsAsOf, subjectFacts, type Fact } from "../../src/store/facts"
import { ISSUE_OBJECT, OWNER, said } from "../ledger/support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
/** A moment after everything the tests say happened, on either clock. */
const TODAY = "2026-12-06T00:00:00.000Z"
/** What each read gives of the issue's owner while every account is in use. */
const OWNER_READS = [["owner:ines", "owner:maya"], ["owner:ines"], ["owner:ines"]]

/** A message of the chat: an object of its own. */
function message(id: string): ObjectRef {
  return { accountId: CHAT, source: "slack", objectId: `message:${id}` }
}

/** What Maya's stretch rests on while every account is in use: the issue's word, and the chat's message that ends it. */
const MAYA_EVIDENCE = [
  { role: "basis", ...ISSUE_OBJECT },
  { role: "closes", ...message("1") }
]

/**
 * The tracker's issue with an owner and a state of its own, and a chat whose one message names a later owner. It is held as
 * a tracker's word, so that every read gives it.
 */
function twoAccounts(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  insertClaim(db, said({ value: "maya", at: CREATED }))
  insertClaim(db, said({ value: "ines", at: CHANGED, object: message("1") }))
  insertClaim(db, said({ value: "state-2", at: CREATED, key: STATUS, kind: "category", text: "In Review", category: "started" }))
  for (const key of [OWNER, STATUS]) recomputeKey(db, key, RECORDED)
  return db
}

/** The facts a read gave, each as its predicate and its value, in the order it gave them. */
function shown(facts: readonly Fact[]): string[] {
  return facts.map((fact) => `${fact.predicate}:${fact.valueKey}`)
}

/** What each read gives of one key: the subject's every stretch of that key, what held today, and the same as it was believed today. */
function everyRead(db: Db, key: FactKey): string[][] {
  return [
    shown(subjectFacts(db, key.subjectId).filter((fact) => fact.predicate === key.predicate)),
    shown(factsAsOf(db, key, { at: TODAY })),
    shown(factsAsOf(db, key, { at: TODAY, believedAt: TODAY }))
  ]
}

/** What the three reads give of a key when each gives the same: nothing, when no value is named. */
function threeTimes(...values: string[]): string[][] {
  return [values, values, values]
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

describe("the reads of the timeline, while an account is on its way out", () => {
  test("with every account in use, each read gives what is believed", () => {
    const db = twoAccounts()

    expect(everyRead(db, OWNER)).toEqual(OWNER_READS)
    expect(everyRead(db, STATUS)).toEqual(threeTimes("status:state-2"))
    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toMatchObject(MAYA_EVIDENCE)
    expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
  })

  test("nothing is read of a subject whose account is on its way out, by any read, on either clock, nor its entity", () => {
    const db = twoAccounts()

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(everyRead(db, OWNER)).toEqual(threeTimes())
    expect(everyRead(db, STATUS)).toEqual(threeTimes())
    expect(subjectFacts(db, ISSUE)).toEqual([])
    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toEqual([])
    expect(readEntity(db, ISSUE)).toBeUndefined()
  })

  test("the read of a subject's every stretch leaves out what the others do: a subject of such an account, and a key such an account spoke of", () => {
    const db = twoAccounts()
    expect(shown(subjectFacts(db, ISSUE))).toEqual(["owner:ines", "owner:maya", "status:state-2"])

    // The chat spoke of the issue's owner, and not of the issue's state.
    setAccountStatus(db, CHAT, "disconnected")
    expect(shown(subjectFacts(db, ISSUE))).toEqual(["status:state-2"])

    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(subjectFacts(db, ISSUE)).toEqual([])
  })

  test("nothing is read of such a subject where another account alone spoke of the key either", () => {
    const db = twoAccounts()
    const dueDate: FactKey = { subjectId: ISSUE, predicate: "due_date" }
    // Only a message of the chat gives the issue a date. It is held as a tracker's word, so that every read gives it.
    insertClaim(db, said({ value: "2026-11-14", at: CREATED, kind: "date", key: dueDate, object: message("4") }))
    recomputeKey(db, dueDate, RECORDED)
    const before = everyRead(db, dueDate)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(before).toEqual(threeTimes("due_date:2026-11-14"))
    expect(everyRead(db, dueDate)).toEqual(threeTimes())
    expect(factEvidence(db, episodeIdOf(dueDate, "2026-11-14", CREATED))).toEqual([])
  })

  test.each(["paused", "error"] as const)(
    "an account that is %s is read as one in use: only a removal that was asked for stops the reads",
    (status) => {
      const db = twoAccounts()

      setAccountStatus(db, ACCOUNT, status)
      setAccountStatus(db, CHAT, status)

      expect(everyRead(db, OWNER)).toEqual(OWNER_READS)
      expect(everyRead(db, STATUS)).toEqual(threeTimes("status:state-2"))
      expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toMatchObject(MAYA_EVIDENCE)
      expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
    }
  )

  test("a key that an account on its way out has spoken of answers nothing, also where the value read was another account's", () => {
    const db = twoAccounts()

    setAccountStatus(db, CHAT, "disconnected")

    // Maya is the issue's own word, and the chat's message named the owner after her: the whole key waits to be folded again.
    expect(everyRead(db, OWNER)).toEqual(threeTimes())
    expect(factEvidence(db, episodeIdOf(OWNER, "maya", CREATED))).toEqual([])
    expect(factEvidence(db, episodeIdOf(OWNER, "ines", CHANGED))).toEqual([])
  })

  test("a key that it has not spoken of is read as before, of the same subject too, and so is the subject's entity", () => {
    const db = twoAccounts()

    setAccountStatus(db, CHAT, "disconnected")

    expect(everyRead(db, STATUS)).toEqual(threeTimes("status:state-2"))
    expect(shown(subjectFacts(db, ISSUE))).toEqual(["status:state-2"])
    expect(factEvidence(db, episodeIdOf(STATUS, "state-2", CREATED))).toMatchObject([{ role: "basis", ...ISSUE_OBJECT }])
    expect(readEntity(db, ISSUE)?.label).toBe("ENG-101")
  })

  test("another account's subject of the same source is read as before", () => {
    const db = twoAccounts()
    insertAccount(db, {
      id: "acct-side",
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    // The second workspace has an issue of the same key, and so of the same object id.
    const namesake: ObjectRef = { ...ISSUE_OBJECT, accountId: "acct-side" }
    const owner: FactKey = { subjectId: ensureEntity(db, { ...namesake, type: "issue", label: "ENG-101" }, CREATED), predicate: "owner" }
    insertClaim(db, said({ value: "sam", at: CREATED, key: owner, object: namesake }))
    recomputeKey(db, owner, RECORDED)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(everyRead(db, owner)).toEqual(threeTimes("owner:sam"))
    expect(readEntity(db, owner.subjectId)?.label).toBe("ENG-101")
  })

  test("with two accounts on their way out at once, nothing is read of either: not its issue, or a key of that issue that an account in use alone spoke of", () => {
    const db = twoAccounts()
    const side = "acct-side"
    insertAccount(db, { id: side, source: "linear", label: "A second workspace", config: {}, status: "connected", createdAt: CREATED })
    const sideIssue: ObjectRef = { accountId: side, source: "linear", objectId: "issue:OPS-1" }
    const sideIssueId = ensureEntity(db, { ...sideIssue, type: "issue", label: "OPS-1" }, CREATED)
    const workDate: FactKey = { subjectId: ISSUE, predicate: "due_date" }
    const sideDate: FactKey = { subjectId: sideIssueId, predicate: "due_date" }
    // What one workspace's mark alone stops the reads of: a date that only the chat, which stays, gives its issue, as a
    // tracker's word so that every read gives it.
    insertClaim(db, said({ value: "2026-11-14", at: CREATED, kind: "date", key: workDate, object: message("6") }))
    insertClaim(db, said({ value: "2026-11-21", at: CREATED, kind: "date", key: sideDate, object: message("7") }))
    const spoken: [key: FactKey, value: string][] = [
      [workDate, "2026-11-14"],
      [sideDate, "2026-11-21"]
    ]
    for (const [key] of spoken) recomputeKey(db, key, RECORDED)
    const read = () =>
      spoken.map(([key, value]) => ({
        entity: readEntity(db, key.subjectId)?.label,
        facts: everyRead(db, key),
        evidence: factEvidence(db, episodeIdOf(key, value, CREATED)).length
      }))
    const before = read()

    setAccountStatus(db, ACCOUNT, "disconnected")
    setAccountStatus(db, side, "disconnected")

    expect(before).toEqual([
      { entity: "ENG-101", facts: threeTimes("due_date:2026-11-14"), evidence: 1 },
      { entity: "OPS-1", facts: threeTimes("due_date:2026-11-21"), evidence: 1 }
    ])
    expect(read()).toEqual(spoken.map(() => ({ entity: undefined, facts: threeTimes(), evidence: 0 })))
  })

  test("the fold writes no version for a subject whose account is on its way out, and folds another account's subject as before", () => {
    const db = twoAccounts()
    const later = "2026-10-20T08:00:00.000Z"
    insertAccount(db, {
      id: "acct-side",
      source: "linear",
      label: "A second workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    const sideIssue: ObjectRef = { accountId: "acct-side", source: "linear", objectId: "issue:OPS-1" }
    const sideOwner: FactKey = { subjectId: ensureEntity(db, { ...sideIssue, type: "issue", label: "OPS-1" }, CREATED), predicate: "owner" }
    insertClaim(db, said({ value: "wren", at: CREATED, key: sideOwner, object: sideIssue }))
    recomputeKey(db, sideOwner, RECORDED)
    setAccountStatus(db, ACCOUNT, "disconnected")
    // One new claim about each issue's owner, neither folded yet.
    insertClaim(db, said({ value: "sam", at: later, ordinal: 1 }))
    insertClaim(db, said({ value: "sam", at: later, ordinal: 1, key: sideOwner, object: sideIssue }))
    const written = changes(db)

    expect(recomputeKey(db, OWNER, "2026-10-20T08:01:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 0 })
    expect(changes(db) - written).toBe(0)

    // The second workspace is in use: Wren's stretch ends where Sam's starts.
    expect(recomputeKey(db, sideOwner, "2026-10-20T08:01:00.000Z")).toEqual({ retracted: 1, inserted: 2, kept: 0 })
  })
})
