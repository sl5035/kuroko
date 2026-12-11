import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import {
  deleteObjectClaims,
  insertClaim,
  keyClaims,
  liveObjectsWithoutClaims,
  objectClaims,
  objectDerivations,
  type NewClaim
} from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, timelineDatabase } from "./timelineTables/support"

// What the table says when a quote and who made the claim do not go together, word for word. It is held at both ends,
// because `toThrow` takes a string as a part of the message, and a rule that said more would pass.
const QUOTE_RULE =
  /^CHECK constraint failed: \(method = 'llm'\) = \(quote_start IS NOT NULL AND quote_end IS NOT NULL AND speech_act IS NOT NULL\)$/

// That Theo owns the issue since its owner changed, as code read it from the tracker's own record of the issue.
const CLAIM: NewClaim = {
  id: "claim-1",
  accountId: ACCOUNT,
  source: "linear",
  objectId: "issue:ENG-101",
  eventSeq: 7,
  ordinal: 2,
  subjectId: ISSUE,
  predicate: "owner",
  op: "set",
  valueKind: "identity",
  valueKey: "identity-theo",
  valueText: "Theo Brandt",
  valueCategory: null,
  effectiveFrom: CHANGED,
  effectiveBasis: "recorded",
  assertedAt: "2026-10-10T10:05:30.000Z",
  actorIdentityId: "identity-maya",
  tier: 1,
  method: "code",
  quote: null,
  derivationId: "derivation-1"
}

function storedIds(db: Db): string[] {
  return db.all<{ id: string }>("SELECT id FROM claim ORDER BY id").map((claim) => claim.id)
}

describe("insertClaim", () => {
  test("stores a claim that code read, every column as given and no quote", () => {
    const db = timelineDatabase()

    insertClaim(db, CLAIM)

    expect(db.all("SELECT * FROM claim")).toEqual([
      {
        id: "claim-1",
        account_id: ACCOUNT,
        source: "linear",
        object_id: "issue:ENG-101",
        event_seq: 7,
        ordinal: 2,
        subject_id: ISSUE,
        predicate: "owner",
        op: "set",
        value_kind: "identity",
        value_key: "identity-theo",
        value_text: "Theo Brandt",
        value_category: null,
        effective_from: CHANGED,
        effective_basis: "recorded",
        asserted_at: "2026-10-10T10:05:30.000Z",
        actor_identity_id: "identity-maya",
        tier: 1,
        method: "code",
        speech_act: null,
        quote_start: null,
        quote_end: null,
        derivation_id: "derivation-1"
      }
    ])
  })

  test("stores where a model read a claim, and what it took it for", () => {
    const db = timelineDatabase()

    insertClaim(db, { ...CLAIM, tier: 2, method: "llm", quote: { speechAct: "states", start: 4, end: 31 } })

    expect(db.all("SELECT method, tier, speech_act, quote_start, quote_end FROM claim")).toEqual([
      { method: "llm", tier: 2, speech_act: "states", quote_start: 4, quote_end: 31 }
    ])
  })

  test("a model's claim needs its quote, and a claim by code may have none", () => {
    const db = timelineDatabase()

    expect(() => insertClaim(db, { ...CLAIM, method: "llm" })).toThrow(QUOTE_RULE)
    expect(() => insertClaim(db, { ...CLAIM, quote: { speechAct: "states", start: 4, end: 31 } })).toThrow(QUOTE_RULE)
    expect(storedIds(db)).toEqual([])
  })

  test("refuses a second claim under an id that is taken, and leaves the first as it was", () => {
    const db = timelineDatabase()
    insertClaim(db, CLAIM)

    expect(() => insertClaim(db, { ...CLAIM, valueText: "Someone Else" })).toThrow(/^UNIQUE constraint failed: claim\.id$/)
    expect(db.all("SELECT id, value_text FROM claim")).toEqual([{ id: "claim-1", value_text: "Theo Brandt" }])
  })

  test("refuses a claim about a subject that is no entity", () => {
    const db = timelineDatabase()

    expect(() => insertClaim(db, { ...CLAIM, subjectId: "entity-none" })).toThrow(/^FOREIGN KEY constraint failed$/)
    expect(() => insertClaim(db, CLAIM)).not.toThrow()
  })
})

describe("keyClaims", () => {
  test("gives what the fold reads of every claim about a key, and nothing of another key", () => {
    const db = timelineDatabase()
    const unassigned = "2026-10-14T12:00:00.000Z"
    insertClaim(db, CLAIM)
    insertClaim(db, { ...CLAIM, id: "claim-2", ordinal: 3, valueKind: "none", valueKey: "", valueText: "", effectiveFrom: unassigned })
    insertClaim(db, {
      ...CLAIM,
      id: "claim-3",
      predicate: "status",
      valueKind: "category",
      valueKey: "state-1",
      valueText: "In Progress",
      valueCategory: "started"
    })

    const owner = keyClaims(db, { subjectId: ISSUE, predicate: "owner" })

    expect(owner.sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual([
      {
        id: "claim-1",
        op: "set",
        valueKind: "identity",
        valueKey: "identity-theo",
        valueText: "Theo Brandt",
        valueCategory: null,
        effectiveFrom: CHANGED,
        tier: 1,
        ordinal: 2
      },
      {
        id: "claim-2",
        op: "set",
        valueKind: "none",
        valueKey: "",
        valueText: "",
        valueCategory: null,
        effectiveFrom: unassigned,
        tier: 1,
        ordinal: 3
      }
    ])
    expect(keyClaims(db, { subjectId: ISSUE, predicate: "status" }).map((claim) => claim.valueCategory)).toEqual(["started"])
    expect(keyClaims(db, { subjectId: ISSUE, predicate: "due_date" })).toEqual([])
    expect(keyClaims(db, { subjectId: "entity-none", predicate: "owner" })).toEqual([])
  })
})

describe("deleteObjectClaims", () => {
  test("deletes every claim read from the object, and names each key they spoke of once, by subject and then predicate", () => {
    const db = timelineDatabase()
    const topic = "topic-billing"
    insertAccount(db, {
      id: "acct-other",
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    // A second subject, which is of no account: only an order by subject first puts its owner after the issue's status.
    insert(db, "entity", { id: topic, type: "topic", label: "Billing migration", created_at: CREATED })
    insertClaim(db, { ...CLAIM, id: "claim-1", predicate: "status" })
    insertClaim(db, { ...CLAIM, id: "claim-2" })
    insertClaim(db, { ...CLAIM, id: "claim-3", effectiveFrom: CREATED })
    insertClaim(db, { ...CLAIM, id: "claim-4", objectId: "issue:ENG-102" })
    insertClaim(db, { ...CLAIM, id: "claim-5", source: "slack" })
    insertClaim(db, { ...CLAIM, id: "claim-6", accountId: "acct-other" })
    insertClaim(db, { ...CLAIM, id: "claim-7", subjectId: topic })

    const keys = deleteObjectClaims(db, { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" })

    expect(keys).toEqual([
      { subjectId: ISSUE, predicate: "owner" },
      { subjectId: ISSUE, predicate: "status" },
      { subjectId: topic, predicate: "owner" }
    ])
    expect(storedIds(db)).toEqual(["claim-4", "claim-5", "claim-6"])
  })

  test("names no key for an object nothing was read from", () => {
    const db = timelineDatabase()
    insertClaim(db, CLAIM)

    expect(deleteObjectClaims(db, { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-102" })).toEqual([])
    expect(storedIds(db)).toEqual(["claim-1"])
  })
})

describe("objectClaims", () => {
  const OBJECT = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" }
  // That the issue is due on a day, as a model read it: stored after the tracker's claim, and its id sorts before that one's.
  const QUOTED: NewClaim = {
    ...CLAIM,
    id: "claim-0",
    predicate: "due_date",
    valueKind: "date",
    valueKey: "2026-11-14",
    valueText: "2026-11-14",
    effectiveBasis: "said",
    actorIdentityId: null,
    tier: 2,
    method: "llm",
    quote: { speechAct: "states", start: 4, end: 31 },
    derivationId: "derivation-2"
  }

  test("gives back every claim read from the object, each column as it was stored, in the order of their ids, and none for an object nothing was read from", () => {
    const db = timelineDatabase()
    insertAccount(db, {
      id: "acct-other",
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    insertClaim(db, CLAIM)
    insertClaim(db, QUOTED)
    // Each of these three is read from another object: under another id, under another source, in another account.
    insertClaim(db, { ...CLAIM, id: "claim-4", objectId: "issue:ENG-102" })
    insertClaim(db, { ...CLAIM, id: "claim-5", source: "slack" })
    insertClaim(db, { ...CLAIM, id: "claim-6", accountId: "acct-other" })

    expect(objectClaims(db, OBJECT)).toEqual([QUOTED, CLAIM])
    expect(objectClaims(db, { ...OBJECT, objectId: "issue:ENG-103" })).toEqual([])
  })

  test("gives them whatever the state of the object's account: a reading asks first whether the account is on its way out", () => {
    const db = timelineDatabase()
    insertClaim(db, CLAIM)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(objectClaims(db, OBJECT)).toEqual([CLAIM])
  })

  test("finds an object's claims through the index of an object's claims, and sorts the few it finds by their ids", () => {
    const steps = planOf(timelineDatabase(), (noting) => objectClaims(noting, OBJECT))

    expect(steps).toBe("SEARCH claim USING INDEX claim_object (account_id=? AND source=? AND object_id=?) | USE TEMP B-TREE FOR ORDER BY")
  })
})

describe("objectDerivations", () => {
  const OBJECT = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" }

  test("gives each derivation the claims read from one object carry once, and none for an object nothing was read from", () => {
    const db = timelineDatabase()
    insertAccount(db, {
      id: "acct-other",
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    insertClaim(db, CLAIM)
    insertClaim(db, { ...CLAIM, id: "claim-2", predicate: "status" })
    const ofOneReading = objectDerivations(db, OBJECT)
    insertClaim(db, { ...CLAIM, id: "claim-3", derivationId: "derivation-2" })
    // Each of these three is read from another object: under another id, under another source, in another account.
    insertClaim(db, { ...CLAIM, id: "claim-4", objectId: "issue:ENG-102", derivationId: "derivation-3" })
    insertClaim(db, { ...CLAIM, id: "claim-5", source: "slack", derivationId: "derivation-4" })
    insertClaim(db, { ...CLAIM, id: "claim-6", accountId: "acct-other", derivationId: "derivation-5" })

    expect(ofOneReading).toEqual(["derivation-1"])
    expect(objectDerivations(db, OBJECT).sort()).toEqual(["derivation-1", "derivation-2"])
    expect(objectDerivations(db, { ...OBJECT, objectId: "issue:ENG-103" })).toEqual([])
  })

  test("gives them whatever the state of the object's account: a job that reads an object again asks first whether the account is on its way out", () => {
    const db = timelineDatabase()
    insertClaim(db, CLAIM)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(objectDerivations(db, OBJECT)).toEqual(["derivation-1"])
  })

  test("finds an object's claims through the index of an object's claims, and reads no table whole", () => {
    const steps = planOf(timelineDatabase(), (noting) => objectDerivations(noting, OBJECT))

    expect(steps).toContain("SEARCH claim USING INDEX claim_object (account_id=? AND source=? AND object_id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("liveObjectsWithoutClaims", () => {
  const ITEM_KINDS = ["issue", "pull_request"]
  const OTHER = "acct-other"

  interface Head {
    accountId?: string
    source?: string
    kind?: string
    op?: string
  }

  /** The newest version of an object as the table of heads holds it: a live issue of the tracker, unless the test says otherwise. */
  function head(db: Db, objectId: string, key: string | null, rest: Head = {}): void {
    const { accountId = ACCOUNT, source = "linear", kind = "issue", op = "upsert" } = rest
    insert(db, "object_head", {
      account_id: accountId,
      source,
      object_id: objectId,
      kind,
      latest_seq: 1,
      op,
      occurred_at: CREATED,
      source_version: CREATED,
      created_at: CREATED,
      parent_id: null,
      container_id: null,
      key
    })
  }

  /**
   * Two accounts with the heads of ten objects. Four are live items no claim was read from, and their keys sort in another
   * order than their accounts, sources and ids do.
   */
  function withHeads(): Db {
    const db = timelineDatabase()
    insertAccount(db, {
      id: OTHER,
      source: "linear",
      label: "Another made-up workspace",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    head(db, "issue:ENG-102", "ZED-102", { accountId: OTHER })
    head(db, "pull:9", "#9", { source: "github", kind: "pull_request" })
    head(db, "issue:ENG-102", "ENG-102")
    head(db, "issue:ENG-105", "ENG-005")
    // Read already, deleted, out of sight, and three objects of a kind nobody asks for.
    head(db, "issue:ENG-101", "ENG-101")
    insertClaim(db, CLAIM)
    head(db, "issue:ENG-103", "ENG-103", { op: "tombstone" })
    head(db, "issue:ENG-104", "ENG-104", { op: "absent" })
    head(db, "message:1", null, { source: "slack", kind: "message" })
    head(db, "doc:1", "DOC-1", { source: "gdrive", kind: "document" })
    head(db, "doc:2", null, { source: "gdrive", kind: "document" })
    return db
  }

  const OTHERS_ISSUE = { accountId: OTHER, source: "linear", objectId: "issue:ENG-102" }
  const PULL = { accountId: ACCOUNT, source: "github", objectId: "pull:9" }
  const UNREAD = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-102" }
  const UNREAD_TOO = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-105" }

  test("gives the live objects of the kinds asked for that no claim was read from, by account, source and id", () => {
    const db = withHeads()

    expect(liveObjectsWithoutClaims(db, ITEM_KINDS)).toEqual([OTHERS_ISSUE, PULL, UNREAD, UNREAD_TOO])
    expect(liveObjectsWithoutClaims(db, ["issue"])).toEqual([OTHERS_ISSUE, UNREAD, UNREAD_TOO])
    expect(liveObjectsWithoutClaims(db, [])).toEqual([])
  })

  test("takes a claim read from the same id under another source, or in another account, for no claim of the object", () => {
    const db = withHeads()
    insertClaim(db, { ...CLAIM, id: "claim-2", objectId: "issue:ENG-105", source: "slack" })
    insertClaim(db, { ...CLAIM, id: "claim-3", objectId: "issue:ENG-105", accountId: OTHER })

    expect(liveObjectsWithoutClaims(db, ITEM_KINDS)).toEqual([OTHERS_ISSUE, PULL, UNREAD, UNREAD_TOO])

    // One claim read from the object itself, whatever it is about, and it is owed nothing.
    insertClaim(db, { ...CLAIM, id: "claim-4", objectId: "issue:ENG-105" })
    expect(liveObjectsWithoutClaims(db, ITEM_KINDS)).toEqual([OTHERS_ISSUE, PULL, UNREAD])
  })

  test("gives none of an account that is on its way out, and those of a paused account as of any other", () => {
    const db = withHeads()

    setAccountStatus(db, OTHER, "paused")
    expect(liveObjectsWithoutClaims(db, ITEM_KINDS)).toEqual([OTHERS_ISSUE, PULL, UNREAD, UNREAD_TOO])

    setAccountStatus(db, OTHER, "disconnected")
    expect(liveObjectsWithoutClaims(db, ITEM_KINDS)).toEqual([PULL, UNREAD, UNREAD_TOO])
  })

  test("reads the heads that carry a key through their index, and asks for an object's claims through the index of the object", () => {
    const db = withHeads()

    const steps = planOf(db, (noting) => liveObjectsWithoutClaims(noting, ITEM_KINDS))

    expect(steps).toContain("SEARCH h USING INDEX object_head_key (key>?)")
    expect(steps).toContain("SEARCH c USING COVERING INDEX claim_object (account_id=? AND source=? AND object_id=?)")
    // The list of accounts is the one table read whole, as by every read that leaves out an account on its way out.
    expect(steps.replaceAll("SCAN source_account", "")).not.toContain("SCAN")
    // The index holds no head without a key: of the two documents, the one that has none is not found.
    expect(liveObjectsWithoutClaims(db, ["document"])).toEqual([{ accountId: ACCOUNT, source: "gdrive", objectId: "doc:1" }])
  })
})
