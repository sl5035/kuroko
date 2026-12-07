import { describe, expect, test } from "vitest"
import { ensureEntity, recomputeKey, replaceObjectClaims } from "../../src/ledger/facts"
import { identityIdOf } from "../../src/ledger/ids"
import { recordPerson, seeIdentity, type PersonRef, type PersonVersion } from "../../src/ledger/people"
import { subjectTimeline, type KeyTimeline, type ShownFact } from "../../src/ledger/timeline"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT, OWNER, said, type Said } from "./support"

/** The issue's state, its due date and what was decided about it: three more keys of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
const DUE: FactKey = { subjectId: ISSUE, predicate: "due_date" }
const DECISION: FactKey = { subjectId: ISSUE, predicate: "decision" }
/** When the issue's due date moved, and a moment after everything else the tests say happened. */
const MOVED = "2026-11-05T09:10:00.000Z"
const LATER = "2026-11-20T09:00:00.000Z"
/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** Maya and Theo as the tracker knows them, and the ids of their identities there: what the issue's owner is keyed by. */
const MAYA_REF: PersonRef = { accountId: ACCOUNT, source: "linear", ref: "linear:user:u-maya" }
const THEO_REF: PersonRef = { accountId: ACCOUNT, source: "linear", ref: "linear:user:u-theo" }
const MAYA = identityIdOf(MAYA_REF.accountId, MAYA_REF.source, MAYA_REF.ref)
const THEO = identityIdOf(THEO_REF.accountId, THEO_REF.source, THEO_REF.ref)
/** The issue's entity, as a read gives it. */
const SUBJECT = { id: ISSUE, type: "issue", ...ISSUE_OBJECT, label: "ENG-101", createdAt: CREATED }
/** A pull request on github: there an owner is one of several at once. */
const PULL_REQUEST: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }

/** What a message says: written text, one tier below a tracker's own word. Each message is an object of its own. */
function written(value: string, at: string, message: string): Said {
  return { value, at, tier: 2, object: { accountId: ACCOUNT, source: "slack", objectId: `message:C01/${message}` } }
}

/** The issue as its tracker has it: Maya's when it was made and Theo's since, in review, and due a week later than at first. */
function tracked(db: Db): void {
  insertClaim(db, { ...said({ value: MAYA, at: CREATED, text: "Maya Okafor" }), effectiveBasis: "created" })
  insertClaim(db, said({ value: THEO, at: CHANGED, text: "Theo Brandt", ordinal: 1 }))
  const state = said({ value: "state-2", at: CHANGED, key: STATUS, kind: "category", text: "In Review", category: "started" })
  insertClaim(db, { ...state, effectiveBasis: "observed" })
  insertClaim(db, { ...said({ value: "2026-11-14", at: CREATED, key: DUE, kind: "date" }), effectiveBasis: "created" })
  insertClaim(db, said({ value: "2026-11-21", at: MOVED, key: DUE, kind: "date", ordinal: 2 }))
  for (const key of [OWNER, STATUS, DUE]) recomputeKey(db, key, RECORDED)
}

/**
 * One stretch as a reader is shown it. What is left out is an asserted value, read as its key, that holds since a change
 * its source recorded.
 */
function shown(stretch: Pick<ShownFact, "valueKind" | "valueKey" | "validFrom"> & Partial<ShownFact>): ShownFact {
  return { status: "asserted", text: stretch.valueKey, category: null, validTo: null, basis: "recorded", ...stretch }
}

/** What the timeline holds of who owns a subject. */
function ownerOf(db: Db, subjectId = ISSUE): KeyTimeline | undefined {
  return subjectTimeline(db, subjectId)?.keys.find((key) => key.predicate === "owner")
}

/**
 * One version of a person's own event. What is left out is the newest word on somebody with no handle and no address, as
 * the issue changed hands.
 */
function person(who: PersonRef, displayName: string, says: Partial<PersonVersion> = {}): PersonVersion {
  return { ...who, displayName, handle: null, email: null, bot: false, at: CHANGED, newest: true, ...says }
}

/** The pull request with its account, and the key of its owners with the way to store what its record says of one. */
function pullRequest(db: Db): { owners: FactKey; record(op: Said["op"], value: string, at: string): void } {
  insertAccount(db, {
    id: PULL_REQUEST.accountId,
    source: "github",
    label: "A made-up code host",
    config: {},
    status: "connected",
    createdAt: CREATED
  })
  const owners: FactKey = {
    subjectId: ensureEntity(db, { ...PULL_REQUEST, type: "pull_request", label: "#214" }, CREATED),
    predicate: "owner"
  }
  let ordinal = 0
  return {
    owners,
    record(op, value, at) {
      insertClaim(db, said({ key: owners, object: PULL_REQUEST, op, value, at, ordinal }))
      ordinal += 1
    }
  }
}

describe("a subject's timeline", () => {
  test("gives, for each property in the order they are declared, what holds now, what that replaced, and every stretch newest first", () => {
    const db = timelineDatabase()
    tracked(db)
    // A message decided something about the issue: the one property that written text decides.
    insertClaim(db, said({ ...written("3", MOVED, "1"), kind: "text", text: "Retry three times", key: DECISION }))
    recomputeKey(db, DECISION, RECORDED)
    const theo = shown({ valueKind: "identity", valueKey: THEO, text: "Theo Brandt", validFrom: CHANGED })
    const maya = shown({
      valueKind: "identity",
      valueKey: MAYA,
      text: "Maya Okafor",
      validFrom: CREATED,
      validTo: CHANGED,
      basis: "created"
    })
    const state = shown({
      valueKind: "category",
      valueKey: "state-2",
      text: "In Review",
      category: "started",
      validFrom: CHANGED,
      basis: "observed"
    })
    const later = shown({ valueKind: "date", valueKey: "2026-11-21", validFrom: MOVED })
    const sooner = shown({ valueKind: "date", valueKey: "2026-11-14", validFrom: CREATED, validTo: MOVED, basis: "created" })
    const decided = shown({ valueKind: "text", valueKey: "3", text: "Retry three times", validFrom: MOVED, basis: "said" })

    // The whole of it: a stretch leaves with no id of its own, and with none of what ended it.
    expect(subjectTimeline(db, ISSUE)).toEqual({
      subject: SUBJECT,
      keys: [
        { predicate: "owner", single: true, current: [theo], replaced: maya, history: [theo, maya] },
        { predicate: "status", single: true, current: [state], replaced: null, history: [state] },
        { predicate: "due_date", single: true, current: [later], replaced: sooner, history: [later, sooner] },
        { predicate: "decision", single: true, current: [decided], replaced: null, history: [decided] }
      ]
    })
  })

  test("takes for what the current value replaced the stretch it ended, and never a proposal or a disputed stretch that lies beside it", () => {
    const db = timelineDatabase()
    tracked(db)
    // Three messages name others: Jonas in Maya's time, against the tracker, and after Theo first Wren and a day later Ines.
    insertClaim(db, said(written("jonas", "2026-10-05T09:00:00.000Z", "1")))
    insertClaim(db, said(written("wren", "2026-11-01T09:00:00.000Z", "2")))
    insertClaim(db, said(written("ines", "2026-11-02T09:00:00.000Z", "3")))
    recomputeKey(db, OWNER, RECORDED)

    const owner = ownerOf(db)

    // Wren's stretch was ended too, by Ines's: a proposal that another replaced, newer than the value the current one replaced.
    expect(owner?.history.map((fact) => `${fact.text}:${fact.status}:${fact.validTo === null ? "open" : "ended"}`)).toEqual([
      "ines:proposed:open",
      "wren:proposed:ended",
      "Theo Brandt:asserted:open",
      "jonas:disputed:ended",
      "Maya Okafor:asserted:ended"
    ])
    expect(owner?.current.map((fact) => fact.text)).toEqual(["Theo Brandt"])
    expect(owner?.replaced).toMatchObject({ text: "Maya Okafor", status: "asserted", validTo: CHANGED })
  })

  test("names an owner as the accounts in use name the person now, and by the item's own word while nobody has named them", () => {
    const db = timelineDatabase()
    tracked(db)
    // Nothing has stored the person yet; then an event names their id, and says nothing of what they are called.
    expect(ownerOf(db)?.current[0]?.text).toBe("Theo Brandt")
    seeIdentity(db, THEO_REF, CHANGED)
    expect(ownerOf(db)?.current[0]?.text).toBe("Theo Brandt")

    // The person's own event names them, and a later version of it renames them: the claim keeps the word it was read with.
    recordPerson(db, person(THEO_REF, "Theo B."))
    expect(ownerOf(db)?.current[0]?.text).toBe("Theo B.")
    recordPerson(db, person(THEO_REF, "Theodore Brandt", { at: MOVED }))

    const owner = ownerOf(db)
    expect(owner?.current).toMatchObject([{ valueKey: THEO, text: "Theodore Brandt" }])
    // Whoever nobody has named keeps the item's word beside them, as what the current value replaced and in the history.
    expect(owner?.replaced).toMatchObject({ valueKey: MAYA, text: "Maya Okafor" })
    expect(owner?.history.map((fact) => fact.text)).toEqual(["Theodore Brandt", "Maya Okafor"])
  })

  test("names whoever owned it before as the accounts in use name the person now: as what the current value replaced, and in the history", () => {
    const db = timelineDatabase()
    tracked(db)
    // Her own event renames Maya after she handed the issue over: the claim of her stretch keeps the word it was read with.
    recordPerson(db, person(MAYA_REF, "Maya Okafor-Reyes", { at: MOVED }))

    const owner = ownerOf(db)

    expect(owner?.replaced).toMatchObject({ valueKey: MAYA, text: "Maya Okafor-Reyes" })
    expect(owner?.history.map((fact) => fact.text)).toEqual(["Theo Brandt", "Maya Okafor-Reyes"])
  })

  test("names an owner by the name of the person they are, which another account gave where it knew them first, until that account is on its way out", () => {
    const db = timelineDatabase()
    insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
    tracked(db)
    // The chat knew Theo first, by the address the tracker has for him too: the two are one person, called as the chat calls him.
    const address = "theo@example.test"
    recordPerson(db, person({ accountId: CHAT, source: "slack", ref: "slack:user:U02" }, "Theo B.", { email: address, at: CREATED }))
    recordPerson(db, person(THEO_REF, "Theodore Brandt", { email: address }))
    expect(ownerOf(db)?.current).toMatchObject([{ valueKey: THEO, text: "Theo B." }])

    setAccountStatus(db, CHAT, "disconnected")

    expect(ownerOf(db)?.current).toMatchObject([{ valueKey: THEO, text: "Theodore Brandt" }])
  })

  test("names only a value that is a person as one: a state under the id of somebody's identity keeps its own name", () => {
    const db = timelineDatabase()
    // A made-up state whose id is the one Theo's identity has, which no source could give it.
    insertClaim(db, said({ value: THEO, at: CREATED, key: STATUS, kind: "category", text: "In Review", category: "started" }))
    recomputeKey(db, STATUS, RECORDED)
    recordPerson(db, person(THEO_REF, "Theodore Brandt"))

    expect(subjectTimeline(db, ISSUE)?.keys).toMatchObject([{ predicate: "status", current: [{ valueKey: THEO, text: "In Review" }] }])
  })

  test("shows a stretch with no value as one, with no text: nobody owns the issue", () => {
    const db = timelineDatabase()
    tracked(db)
    insertClaim(db, said({ value: "", at: MOVED, ordinal: 3 }))
    recomputeKey(db, OWNER, RECORDED)

    const owner = ownerOf(db)

    expect(owner?.current).toEqual([shown({ valueKind: "none", valueKey: "", validFrom: MOVED })])
    // Of the two owners before, the one this stretch ended.
    expect(owner?.replaced).toMatchObject({ text: "Theo Brandt", validFrom: CHANGED, validTo: MOVED })
    expect(owner?.history.map((fact) => fact.text)).toEqual(["", "Theo Brandt", "Maya Okafor"])
  })

  test("gives each owner of a property that holds several as current, and nothing as replaced", () => {
    const db = timelineDatabase()
    const { owners, record } = pullRequest(db)
    // Maya and Sam have the pull request from the start; at the change Sam leaves and Theo joins.
    record("add", "mokafor", CREATED)
    record("add", "sam", CREATED)
    record("remove", "sam", CHANGED)
    record("add", "tbrandt", CHANGED)
    recomputeKey(db, owners, RECORDED)
    const theo = shown({ valueKind: "identity", valueKey: "tbrandt", validFrom: CHANGED })
    const maya = shown({ valueKind: "identity", valueKey: "mokafor", validFrom: CREATED })
    const sam = shown({ valueKind: "identity", valueKey: "sam", validFrom: CREATED, validTo: CHANGED })

    expect(subjectTimeline(db, owners.subjectId)?.keys).toEqual([
      { predicate: "owner", single: false, current: [theo, maya], replaced: null, history: [theo, maya, sam] }
    ])
  })

  test("keeps the property of several owners who have each left, with nobody as current: the newest end says since when", () => {
    const db = timelineDatabase()
    const { owners, record } = pullRequest(db)
    record("add", "mokafor", CREATED)
    record("add", "tbrandt", CHANGED)
    record("remove", "tbrandt", MOVED)
    record("remove", "mokafor", LATER)
    recomputeKey(db, owners, RECORDED)
    const theo = shown({ valueKind: "identity", valueKey: "tbrandt", validFrom: CHANGED, validTo: MOVED })
    const maya = shown({ valueKind: "identity", valueKey: "mokafor", validFrom: CREATED, validTo: LATER })

    expect(ownerOf(db, owners.subjectId)).toEqual({ predicate: "owner", single: false, current: [], replaced: null, history: [theo, maya] })
  })

  test("has no keys for a subject nothing is believed of, and is none for an id that names nothing and for an account on its way out", () => {
    const db = timelineDatabase()

    expect(subjectTimeline(db, ISSUE)).toEqual({ subject: SUBJECT, keys: [] })
    expect(subjectTimeline(db, "entity-nowhere")).toBeUndefined()
    tracked(db)
    expect(subjectTimeline(db, ISSUE)?.keys).toHaveLength(3)
    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(subjectTimeline(db, ISSUE)).toBeUndefined()
  })

  test("has no keys for an item that is out of sight: what was believed of it is history that no reader is shown", () => {
    const db = timelineDatabase()
    tracked(db)

    replaceObjectClaims(db, ISSUE_OBJECT, [], LATER)

    expect(db.all("SELECT DISTINCT retract_reason AS why FROM fact WHERE subject_id = ?", ISSUE)).toEqual([{ why: "gone" }])
    expect(subjectTimeline(db, ISSUE)).toEqual({ subject: SUBJECT, keys: [] })
  })
})
