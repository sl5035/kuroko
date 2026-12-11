import { describe, expect, test } from "vitest"
import { recomputeKey } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { insertClaim, type EffectiveBasis, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { statedSubjects, supersededKeys, type StatingChunk, type SupersededKey } from "../../src/store/facts"
import { MEETINGS_ACCOUNT } from "../../src/store/meetings"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, believed, CHANGED, CREATED, insertFact, ISSUE, retract, timelineDatabase } from "./timelineTables/support"

/** A chat beside the tracker, whose messages a model reads statements from. */
const CHAT = "acct-chat"
const MESSAGE: ObjectRef = { accountId: CHAT, source: "slack", objectId: "message:C01/1" }
/** The fields a record words, as a reader hands them in. */
const FIELDS = ["owner", "status", "due_date"]
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
/** A moment of Maya's stretch, one of Theo's, and one after Theo's start: where a test has the issue change hands again. */
const DURING_MAYA = "2026-10-02T09:00:00.000Z"
const DURING_THEO = "2026-10-12T09:00:00.000Z"
const LATER = "2026-10-20T09:00:00.000Z"
/** When the store folds a key: after every moment a test names. */
const FOLDED = "2026-10-26T00:00:00.000Z"
/** The row of the issue's owner that a chunk stating Maya while she held it gives, once Theo took over. */
const OWNER_REPLACED: SupersededKey = {
  subjectId: ISSUE,
  predicate: "owner",
  label: "ENG-101",
  object: ISSUE_OBJECT,
  endedAt: CHANGED,
  endedBasis: "recorded"
}

/** The tracker's account and its issue, with the chat's account beside them. */
function chatDatabase(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** The tracker's own word on who owns the issue. */
function tracked(db: Db, value: string, at: string, basis: EffectiveBasis = "recorded"): void {
  insertClaim(db, { ...said({ value, at }), effectiveBasis: basis })
}

/** The tracker's word that Maya owned the issue from its start, and Theo from the change. */
function mayaThenTheo(db: Db): void {
  tracked(db, "maya", CREATED)
  tracked(db, "theo", CHANGED)
}

/** What a message of the chat states in writing, as a model reads it: one tier below the tracker's word. */
function stated(db: Db, value: string, at: string, message = MESSAGE.objectId, claim: Partial<Said> = {}): void {
  insertClaim(db, { ...said({ value, at, tier: 2, object: { ...MESSAGE, objectId: message }, ...claim }), effectiveBasis: "stated" })
}

/** A chunk cut from the objects named, each at its first version; no table holds it. */
function chunkOf(accountId: string, source: string, ...objectIds: string[]): StatingChunk {
  return { accountId, source, spans: objectIds.map((objectId, n) => ({ objectId, eventSeq: 1, start: n * 60, end: n * 60 + 50 })) }
}

/** A chunk of the chat's messages. */
function messages(...objectIds: string[]): StatingChunk {
  return chunkOf(CHAT, "slack", ...objectIds)
}

const ISSUE_CHUNK = chunkOf(ACCOUNT, "linear", ISSUE_OBJECT.objectId)

function read(db: Db, chunk: StatingChunk): SupersededKey[] {
  return supersededKeys(db, chunk, FIELDS)
}

describe("supersededKeys", () => {
  test("names the owner a message states that the tracker later replaced, and nothing of the issue's own chunk", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, "maya", DURING_MAYA)
    recomputeKey(db, OWNER, FOLDED)

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(read(db, ISSUE_CHUNK)).toEqual([])
    expect(read(db, messages(MESSAGE.objectId))).toEqual([OWNER_REPLACED])
  })

  test("leaves out a claim a message holds on the tracker's own basis: only what is written or said marks", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    insertClaim(db, { ...said({ value: "maya", at: DURING_MAYA, tier: 2, object: MESSAGE }), effectiveBasis: "recorded" })
    recomputeKey(db, OWNER, FOLDED)

    expect(db.all("SELECT role FROM fact_claim JOIN claim ON claim.id = claim_id WHERE claim.object_id = ?", MESSAGE.objectId)).toEqual([
      { role: "corroborates" }
    ])
    expect(read(db, messages(MESSAGE.objectId))).toEqual([])
  })

  test("leaves out a chunk another of whose objects supports the owner who holds now, and marks the first message alone", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, "maya", DURING_MAYA, "message:C01/1")
    stated(db, "theo", DURING_THEO, "message:C01/2")
    recomputeKey(db, OWNER, FOLDED)

    expect(read(db, messages("message:C01/1", "message:C01/2"))).toEqual([])
    expect(read(db, messages("message:C01/1"))).toEqual([OWNER_REPLACED])
  })

  test("marks what was said in a kept meeting as it marks what was written", () => {
    const db = chatDatabase()
    insertAccount(db, { id: MEETINGS_ACCOUNT, source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: CREATED })
    const line: ObjectRef = { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: "transcript_segment:mt-1/4" }
    mayaThenTheo(db)
    insertClaim(db, said({ value: "maya", at: DURING_MAYA, tier: 3, object: line }))
    recomputeKey(db, OWNER, FOLDED)

    expect(read(db, chunkOf(MEETINGS_ACCOUNT, "meeting", line.objectId))).toEqual([OWNER_REPLACED])
  })

  test("marks every chunk of a document that states a replaced owner, the one that holds the statement and the others", () => {
    const db = chatDatabase()
    insertAccount(db, { id: "acct-pages", source: "notion", label: "Made-up pages", config: {}, status: "connected", createdAt: CREATED })
    const page: ObjectRef = { accountId: "acct-pages", source: "notion", objectId: "page:7d1f0c2a9b8e4f3a8c6d5e4b3a291807" }
    mayaThenTheo(db)
    insertClaim(db, { ...said({ value: "maya", at: DURING_MAYA, tier: 2, object: page }), effectiveBasis: "stated" })
    recomputeKey(db, OWNER, FOLDED)
    // Two sections of one version of the page, each span counted from its own chunk's text.
    const first: StatingChunk = { ...page, spans: [{ objectId: page.objectId, eventSeq: 1, start: 0, end: 1_600 }] }
    const second: StatingChunk = { ...page, spans: [{ objectId: page.objectId, eventSeq: 1, start: 0, end: 900 }] }

    expect(read(db, first)).toEqual([OWNER_REPLACED])
    expect(read(db, second)).toEqual([OWNER_REPLACED])
  })

  test("names nothing while the owner a message states still holds", () => {
    const db = chatDatabase()
    tracked(db, "maya", CREATED)
    stated(db, "maya", DURING_MAYA)
    recomputeKey(db, OWNER, FOLDED)

    expect(read(db, messages(MESSAGE.objectId))).toEqual([])
  })

  test("of a message that states a replaced owner and a status that holds, names the owner alone", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    const inReview = { key: STATUS, kind: "category", text: "In Review", category: "started" } as const
    insertClaim(db, said({ value: "state-2", at: CREATED, ...inReview }))
    stated(db, "maya", DURING_MAYA)
    stated(db, "state-2", DURING_MAYA, MESSAGE.objectId, inReview)
    recomputeKey(db, OWNER, FOLDED)
    recomputeKey(db, STATUS, FOLDED)

    expect(read(db, messages(MESSAGE.objectId))).toEqual([OWNER_REPLACED])
  })

  test("gives a row for each closed stretch a chunk states, the latest end first", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    tracked(db, "sam", LATER)
    stated(db, "maya", DURING_MAYA, "message:C01/1")
    stated(db, "theo", DURING_THEO, "message:C01/2")
    recomputeKey(db, OWNER, FOLDED)

    expect(read(db, messages("message:C01/1", "message:C01/2"))).toEqual([{ ...OWNER_REPLACED, endedAt: LATER }, OWNER_REPLACED])
  })

  test("gives a stretch once, however many of the chunk's statements support it", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, "maya", DURING_MAYA, "message:C01/1")
    stated(db, "maya", "2026-10-03T09:00:00.000Z", "message:C01/2")
    recomputeKey(db, OWNER, FOLDED)

    expect(read(db, messages("message:C01/1", "message:C01/2"))).toEqual([OWNER_REPLACED])
  })

  test("leaves out a value that a change replaced and a later change restored, and names the stretch that came between", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    tracked(db, "maya", LATER)
    stated(db, "maya", DURING_MAYA, "message:C01/1")
    stated(db, "theo", DURING_THEO, "message:C01/2")
    recomputeKey(db, OWNER, FOLDED)
    const theoReplaced = { ...OWNER_REPLACED, endedAt: LATER }

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-20T09:00) maya[10-20T09:00,open)")
    expect(read(db, messages("message:C01/1"))).toEqual([])
    expect(read(db, messages("message:C01/2"))).toEqual([theoReplaced])
    expect(read(db, messages("message:C01/1", "message:C01/2"))).toEqual([theoReplaced])
  })

  test("marks an old statement beside a later one that opened a proposal, while the record says nothing of the field, and never the proposal", () => {
    for (const proposed of ["sam", "maya"]) {
      const db = chatDatabase()
      mayaThenTheo(db)
      stated(db, "maya", DURING_MAYA, "message:C01/1")
      stated(db, proposed, LATER, "message:C01/2")
      recomputeKey(db, OWNER, FOLDED)

      expect(believed(db)).toBe(`maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) ${proposed}[10-20T09:00,open):proposed`)
      expect(read(db, messages("message:C01/1", "message:C01/2"))).toEqual([OWNER_REPLACED])
      expect(read(db, messages("message:C01/2"))).toEqual([])
    }
  })

  test("says how the beginning of the stretch that closed the stated one is known: here only shown by a later version", () => {
    const db = chatDatabase()
    tracked(db, "maya", CREATED)
    tracked(db, "theo", CHANGED, "observed")
    stated(db, "maya", DURING_MAYA)
    recomputeKey(db, OWNER, FOLDED)

    expect(read(db, messages(MESSAGE.objectId))).toEqual([{ ...OWNER_REPLACED, endedBasis: "observed" }])
  })

  test("marks a statement made 1,209,600,000 ms before the tracker showed its value, and not one made a millisecond earlier, which disputes", () => {
    const theoFrom = "2026-10-20T09:00:00.000Z"
    const samFrom = "2026-10-25T09:00:00.000Z"
    const before = (ms: number): string => new Date(Date.parse(theoFrom) - ms).toISOString()
    for (const [lead, marked] of [
      [1_209_600_000, true],
      [1_209_600_001, false]
    ] as const) {
      const db = chatDatabase()
      tracked(db, "maya", CREATED)
      tracked(db, "theo", theoFrom)
      tracked(db, "sam", samFrom)
      stated(db, "theo", before(lead))
      recomputeKey(db, OWNER, FOLDED)

      expect(read(db, messages(MESSAGE.objectId))).toEqual(marked ? [{ ...OWNER_REPLACED, endedAt: samFrom }] : [])
    }
  })

  test("leaves out a statement the tracker disputed, whose stretch is closed", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, "sam", DURING_MAYA)
    recomputeKey(db, OWNER, FOLDED)

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) sam[10-02T09:00,10-10T10:05):disputed theo[10-10T10:05,open)")
    expect(read(db, messages(MESSAGE.objectId))).toEqual([])
  })

  test("leaves out a proposal, open or closed by a later proposal as strong", () => {
    const open = chatDatabase()
    mayaThenTheo(open)
    stated(open, "sam", LATER)
    recomputeKey(open, OWNER, FOLDED)
    const closed = chatDatabase()
    tracked(closed, "maya", CREATED)
    stated(closed, "sam", "2026-10-05T09:00:00.000Z", "message:C01/1")
    stated(closed, "priya", "2026-10-08T09:00:00.000Z", "message:C01/2")
    recomputeKey(closed, OWNER, FOLDED)

    expect(read(open, messages(MESSAGE.objectId))).toEqual([])
    expect(believed(closed)).toBe("maya[10-01T09:30,open) sam[10-05T09:00,10-08T09:00):proposed priya[10-08T09:00,open):proposed")
    expect(read(closed, messages("message:C01/1"))).toEqual([])
  })

  test("leaves out an owner of a pull request on github, who is one of several and whose stretches no other closes", () => {
    const db = chatDatabase()
    insertAccount(db, {
      id: "acct-code",
      source: "github",
      label: "A made-up organisation",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    const pullRequest: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }
    const subject = "entity-pr-214"
    insert(db, "entity", { id: subject, type: "pull_request", ...columnsOf(pullRequest), label: "#214", created_at: CREATED })
    const owners: FactKey = { subjectId: subject, predicate: "owner" }
    insertClaim(db, said({ value: "maya", at: CREATED, key: owners, object: pullRequest, op: "add" }))
    insertClaim(db, said({ value: "maya", at: CHANGED, key: owners, object: pullRequest, op: "remove", ordinal: 1 }))
    insertClaim(db, said({ value: "theo", at: CHANGED, key: owners, object: pullRequest, op: "add", ordinal: 2 }))
    stated(db, "maya", DURING_MAYA, MESSAGE.objectId, { key: owners })
    recomputeKey(db, owners, FOLDED)

    expect(db.get("SELECT count(*) AS closed FROM fact WHERE subject_id = ? AND valid_to IS NOT NULL", subject)).toEqual({ closed: 1 })
    expect(read(db, messages(MESSAGE.objectId))).toEqual([])
  })

  test("leaves out a stretch that only a retracted version links to the statement", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, "maya", DURING_MAYA)
    recomputeKey(db, OWNER, FOLDED)
    expect(read(db, messages(MESSAGE.objectId))).toEqual([OWNER_REPLACED])
    const maya = episodeIdOf(OWNER, "maya", CREATED)
    for (const { id } of db.all<{ id: number }>("SELECT id FROM fact WHERE episode_id = ? AND retracted_at IS NULL", maya)) {
      retract(db, id, "2026-10-26T00:01:00.000Z", "restated")
    }
    // The same stretch believed again, resting on nothing the message said.
    insertFact(db, { episode: maya, value: "maya", from: CREATED, to: CHANGED, closedBy: episodeIdOf(OWNER, "theo", CHANGED) })

    expect(believed(db)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(read(db, messages(MESSAGE.objectId))).toEqual([])
  })

  test("leaves out a decision a later decision replaced unless the predicates handed in name it", () => {
    const db = chatDatabase()
    const decision: FactKey = { subjectId: ISSUE, predicate: "decision" }
    stated(db, "five retries", DURING_MAYA, "message:C01/1", { key: decision, kind: "text" })
    stated(db, "three retries", DURING_THEO, "message:C01/2", { key: decision, kind: "text" })
    recomputeKey(db, decision, FOLDED)
    const chunk = messages("message:C01/1")

    expect(read(db, chunk)).toEqual([])
    expect(statedSubjects(db, chunk, FIELDS)).toEqual([])
    expect(supersededKeys(db, chunk, ["decision"])).toEqual([
      { subjectId: ISSUE, predicate: "decision", label: "ENG-101", object: ISSUE_OBJECT, endedAt: DURING_THEO, endedBasis: "stated" }
    ])
    expect(statedSubjects(db, chunk, ["decision"])).toEqual([ISSUE])
  })

  test("names nothing while the chat's account is on its way out, nor of a key while the tracker's is, though the item is still stated", () => {
    for (const leaving of [CHAT, ACCOUNT]) {
      const db = chatDatabase()
      mayaThenTheo(db)
      stated(db, "maya", DURING_MAYA)
      recomputeKey(db, OWNER, FOLDED)
      setAccountStatus(db, leaving, "disconnected")
      const chunk = messages(MESSAGE.objectId)

      expect(read(db, chunk)).toEqual([])
      expect(statedSubjects(db, chunk, FIELDS)).toEqual(leaving === CHAT ? [] : [ISSUE])
    }
  })

  test("finds the chunk's claims by their objects and each stretch by its row, and reads no table whole but the list of accounts", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, "maya", DURING_MAYA)
    recomputeKey(db, OWNER, FOLDED)

    const steps = planOf(db, (noting) => read(noting, messages(MESSAGE.objectId)))

    expect(readWhole(steps)).toEqual([])
    expect(steps).toBe(
      [
        "SCAN part VIRTUAL TABLE INDEX 1:",
        "SEARCH c USING INDEX claim_object (account_id=? AND source=? AND object_id=?)",
        "LIST SUBQUERY 2",
        "SCAN json_each VIRTUAL TABLE INDEX 1:",
        "CREATE BLOOM FILTER",
        "SEARCH link USING COVERING INDEX fact_claim_claim (claim_id=?)",
        "SEARCH old USING INTEGER PRIMARY KEY (rowid=?)",
        "CORRELATED SCALAR SUBQUERY 4",
        "SEARCH entity USING INDEX sqlite_autoindex_entity_1 (id=?)",
        "LIST SUBQUERY 3",
        "SCAN source_account",
        "CREATE BLOOM FILTER",
        "CORRELATED SCALAR SUBQUERY 6",
        "SEARCH said USING INDEX claim_key (subject_id=? AND predicate=?)",
        "LIST SUBQUERY 5",
        "SCAN source_account",
        "CREATE BLOOM FILTER",
        "CORRELATED SCALAR SUBQUERY 7",
        "SEARCH now USING INDEX fact_one_current (subject_id=? AND predicate=?)",
        "CORRELATED SCALAR SUBQUERY 8",
        "SCAN mine VIRTUAL TABLE INDEX 1:",
        "SEARCH c2 USING INDEX claim_object (account_id=? AND source=? AND object_id=?)",
        "SEARCH link2 USING COVERING INDEX fact_claim_claim (claim_id=?)",
        "SEARCH holding USING INTEGER PRIMARY KEY (rowid=?)",
        "SEARCH later USING INDEX fact_one_version (episode_id=?)",
        "SEARCH subject USING INDEX sqlite_autoindex_entity_1 (id=?)",
        "CORRELATED SCALAR SUBQUERY 1",
        "SEARCH opened USING PRIMARY KEY (fact_id=?)",
        "SEARCH opener USING INDEX sqlite_autoindex_claim_1 (id=?)",
        "USE TEMP B-TREE FOR DISTINCT",
        "USE TEMP B-TREE FOR ORDER BY"
      ].join(" | ")
    )
  })
})

describe("statedSubjects", () => {
  test("names each item a chunk's messages state a value of, once and in order", () => {
    const db = chatDatabase()
    insert(db, "entity", {
      id: "entity-eng-102",
      type: "issue",
      ...columnsOf({ ...ISSUE_OBJECT, objectId: "issue:ENG-102" }),
      label: "ENG-102",
      created_at: CREATED
    })
    const otherOwner: FactKey = { subjectId: "entity-eng-102", predicate: "owner" }
    stated(db, "sam", DURING_MAYA, "message:C01/1", { key: otherOwner })
    stated(db, "maya", DURING_MAYA, "message:C01/1")
    stated(db, "state-2", DURING_THEO, "message:C01/2", { key: STATUS, kind: "category", text: "In Review", category: "started" })

    expect(statedSubjects(db, messages("message:C01/1", "message:C01/2"), FIELDS)).toEqual([ISSUE, "entity-eng-102"])
  })

  test("names none of a chunk that holds only a tracker's own word", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    recomputeKey(db, OWNER, FOLDED)

    expect(statedSubjects(db, ISSUE_CHUNK, FIELDS)).toEqual([])
  })

  test("finds the chunk's claims by their objects, and reads no table whole but the list of accounts", () => {
    const db = chatDatabase()

    const steps = planOf(db, (noting) => statedSubjects(noting, messages(MESSAGE.objectId), FIELDS))

    expect(readWhole(steps)).toEqual([])
    expect(steps).toBe(
      [
        "SCAN part VIRTUAL TABLE INDEX 1:",
        "LIST SUBQUERY 2",
        "SCAN source_account",
        "CREATE BLOOM FILTER",
        "SEARCH c USING INDEX claim_object (account_id=? AND source=? AND object_id=?)",
        "LIST SUBQUERY 1",
        "SCAN json_each VIRTUAL TABLE INDEX 1:",
        "CREATE BLOOM FILTER",
        "USE TEMP B-TREE FOR DISTINCT"
      ].join(" | ")
    )
  })
})

/** The tables a plan reads whole, but the list of accounts, which is a handful of rows, and the lists the read is handed. */
function readWhole(steps: string): string[] {
  return steps.split(" | ").filter((step) => step.startsWith("SCAN ") && !step.includes("VIRTUAL TABLE") && step !== "SCAN source_account")
}

/** An object's columns as a row of `entity` holds them. */
function columnsOf({ accountId, source, objectId }: ObjectRef): { account_id: string; source: string; object_id: string } {
  return { account_id: accountId, source, object_id: objectId }
}
