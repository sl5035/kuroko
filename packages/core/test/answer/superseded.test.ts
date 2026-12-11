import { describe, expect, test } from "vitest"
import type { BringUpToDate, RecordSeams } from "../../src/answer/entityRoute"
import type { SupersededValue } from "../../src/answer/evidence"
import { RECORD_FIELDS } from "../../src/answer/factLine"
import { supersededOf } from "../../src/answer/superseded"
import { recomputeKey } from "../../src/ledger/facts"
import { KurokoError } from "../../src/platform/errors"
import { insertAccount } from "../../src/store/accounts"
import type { ChunkRow } from "../../src/store/chunks"
import { insertClaim, type EffectiveBasis, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { statedSubjects } from "../../src/store/facts"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { insert } from "../store/migrations/support"
import { notingDb, planOf } from "../store/support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, timelineDatabase } from "../store/timelineTables/support"
import { chunkRow } from "./support"

/** A chat beside the tracker, whose messages a model reads statements from. */
const CHAT = "acct-chat"
/** A second issue of the tracker, whose key sorts before the first's though its id sorts after. */
const OTHER = "entity-eng-102"
const OTHER_OBJECT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue:APP-12" }
const OTHER_OWNER: FactKey = { subjectId: OTHER, predicate: "owner" }
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
const DUE_DATE: FactKey = { subjectId: ISSUE, predicate: "due_date" }
/** A moment of Maya's stretch, one of Theo's, and one after Theo's start: where a test has the issue change hands again. */
const DURING_MAYA = "2026-10-02T09:00:00.000Z"
const DURING_THEO = "2026-10-12T09:00:00.000Z"
const LATER = "2026-10-20T09:00:00.000Z"
/** When the store folds a key: after every moment a test names. */
const FOLDED = "2026-10-26T00:00:00.000Z"
/** What a chunk that states Maya while she held the issue gives once Theo took it over. */
const OWNER_REPLACED: SupersededValue = { field: "owner", item: "ENG-101", object: ISSUE_OBJECT, changedOn: "2026-10-10" }

/** The tracker's account with its two issues, and the chat's account beside them. */
function chatDatabase(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  insert(db, "entity", {
    id: OTHER,
    type: "issue",
    account_id: ACCOUNT,
    source: "linear",
    object_id: OTHER_OBJECT.objectId,
    label: "APP-12",
    created_at: CREATED
  })
  return db
}

/** The tracker's own word on a key of one of its issues: who owns the first, unless the claim says otherwise. */
function tracked(db: Db, claim: Said, basis: EffectiveBasis = "recorded"): void {
  insertClaim(db, { ...said(claim), effectiveBasis: basis })
}

/** The tracker's word that Maya owned the first issue from its start, and Theo from the change. */
function mayaThenTheo(db: Db): void {
  tracked(db, { value: "maya", at: CREATED })
  tracked(db, { value: "theo", at: CHANGED })
}

/** What a message of the chat states in writing, as a model reads it: one tier below the tracker's word. */
function stated(db: Db, claim: Said, message = "message:C01/1"): void {
  const object: ObjectRef = { accountId: CHAT, source: "slack", objectId: message }
  insertClaim(db, { ...said({ ...claim, tier: 2, object }), effectiveBasis: "stated" })
}

/** A chunk of the chat cut from these messages, each at its first version; no table holds it. */
function messages(...objectIds: string[]): ChunkRow {
  const spans = objectIds.map((objectId, n) => ({ objectId, eventSeq: 1, start: n * 60, end: n * 60 + 50 }))
  return chunkRow({ accountId: CHAT, source: "slack", spans })
}

/** Seams over the store whose bringing up to date notes each subject it is handed, in order, and then does what `write` does. */
function seamsOf(db: Db, write: BringUpToDate = () => undefined): { seams: RecordSeams; brought: string[] } {
  const brought: string[] = []
  const bringUpToDate: BringUpToDate = (subjectId) => {
    brought.push(subjectId)
    write(subjectId)
  }
  return { seams: { db, bringUpToDate }, brought }
}

describe("supersededOf", () => {
  test("brings each item a chunk states up to date in order, once for every chunk one reader is asked of, and again for another", () => {
    const db = chatDatabase()
    stated(db, { value: "maya", at: DURING_MAYA }, "message:C01/1")
    stated(db, { value: "sam", at: DURING_MAYA, key: OTHER_OWNER }, "message:C01/1")
    stated(db, { value: "maya", at: DURING_THEO }, "message:C01/2")
    const { seams, brought } = seamsOf(db)
    const reader = supersededOf(seams)

    reader(messages("message:C01/1"))
    reader(messages("message:C01/2"))
    expect(brought).toEqual([ISSUE, OTHER])

    supersededOf(seams)(messages("message:C01/2"))
    expect(brought).toEqual([ISSUE, OTHER, ISSUE])
  })

  test("marks a value that only the version bringing its item up to date stores replaced, and not where that stores nothing", () => {
    const changing = chatDatabase()
    tracked(changing, { value: "maya", at: CREATED })
    stated(changing, { value: "maya", at: DURING_MAYA })
    recomputeKey(changing, OWNER, FOLDED)
    const { seams } = seamsOf(changing, () => {
      tracked(changing, { value: "theo", at: CHANGED })
      recomputeKey(changing, OWNER, FOLDED)
    })
    const still = chatDatabase()
    tracked(still, { value: "maya", at: CREATED })
    stated(still, { value: "maya", at: DURING_MAYA })
    recomputeKey(still, OWNER, FOLDED)

    expect(supersededOf(seams)(messages("message:C01/1"))).toEqual([OWNER_REPLACED])
    expect(supersededOf(seamsOf(still).seams)(messages("message:C01/1"))).toEqual([])
  })

  test("of a chunk that states nothing, brings nothing up to date and reads nothing past the subjects it states", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    recomputeKey(db, OWNER, FOLDED)
    // The issue's own chunk holds a claim of Maya's closed stretch, on the tracker's word.
    const own = chunkRow({
      accountId: ACCOUNT,
      source: "linear",
      spans: [{ objectId: ISSUE_OBJECT.objectId, eventSeq: 1, start: 0, end: 29 }]
    })
    const { seams, brought } = seamsOf(db)
    let values: readonly SupersededValue[] | undefined

    const steps = planOf(db, (noting) => {
      values = supersededOf({ ...seams, db: noting })(own)
    })

    expect(steps).toBe(planOf(db, (noting) => statedSubjects(noting, own, RECORD_FIELDS)))
    expect(values).toEqual([])
    expect(brought).toEqual([])
  })

  test("dates a change the tracker recorded by its UTC day, and gives no day where a later version only showed it", () => {
    for (const [changed, changedOn] of [
      ["2026-10-10T23:30:00.000Z", "2026-10-10"],
      ["2026-10-11T00:30:00.000Z", "2026-10-11"]
    ] as const) {
      const db = chatDatabase()
      tracked(db, { value: "maya", at: CREATED })
      tracked(db, { value: "theo", at: changed })
      stated(db, { value: "maya", at: DURING_MAYA })
      recomputeKey(db, OWNER, FOLDED)

      expect(supersededOf(seamsOf(db).seams)(messages("message:C01/1"))).toEqual([{ ...OWNER_REPLACED, changedOn }])
    }
    const db = chatDatabase()
    tracked(db, { value: "maya", at: CREATED })
    tracked(db, { value: "theo", at: CHANGED }, "observed")
    stated(db, { value: "maya", at: DURING_MAYA })
    recomputeKey(db, OWNER, FOLDED)

    expect(supersededOf(seamsOf(db).seams)(messages("message:C01/1"))).toEqual([{ ...OWNER_REPLACED, changedOn: null }])
  })

  test("gives one value of a key two of whose closed stretches the chunk states, dated by the later end", () => {
    const db = chatDatabase()
    tracked(db, { value: "maya", at: CREATED })
    tracked(db, { value: "theo", at: CHANGED })
    tracked(db, { value: "sam", at: LATER })
    stated(db, { value: "maya", at: DURING_MAYA }, "message:C01/1")
    stated(db, { value: "theo", at: DURING_THEO }, "message:C01/2")
    recomputeKey(db, OWNER, FOLDED)

    expect(supersededOf(seamsOf(db).seams)(messages("message:C01/1", "message:C01/2"))).toEqual([
      { ...OWNER_REPLACED, changedOn: "2026-10-20" }
    ])
  })

  test("writes an item's owner, status and due date in that order, and the items by their keys", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, { value: "maya", at: DURING_MAYA })
    const started = { key: STATUS, kind: "category", category: "started" } as const
    tracked(db, { ...started, value: "state-1", text: "In Progress", at: CREATED })
    tracked(db, { ...started, value: "state-2", text: "In Review", at: CHANGED })
    stated(db, { ...started, value: "state-1", text: "In Progress", at: DURING_MAYA })
    tracked(db, { key: DUE_DATE, kind: "date", value: "2026-11-14", at: CREATED })
    tracked(db, { key: DUE_DATE, kind: "date", value: "2026-11-21", at: CHANGED })
    stated(db, { key: DUE_DATE, kind: "date", value: "2026-11-14", at: DURING_MAYA })
    tracked(db, { key: OTHER_OWNER, object: OTHER_OBJECT, value: "maya", at: CREATED })
    tracked(db, { key: OTHER_OWNER, object: OTHER_OBJECT, value: "theo", at: LATER })
    stated(db, { key: OTHER_OWNER, value: "maya", at: DURING_MAYA })
    for (const key of [OWNER, STATUS, DUE_DATE, OTHER_OWNER]) recomputeKey(db, key, FOLDED)

    expect(supersededOf(seamsOf(db).seams)(messages("message:C01/1"))).toEqual([
      { field: "owner", item: "APP-12", object: OTHER_OBJECT, changedOn: "2026-10-20" },
      OWNER_REPLACED,
      { ...OWNER_REPLACED, field: "status" },
      { ...OWNER_REPLACED, field: "due_date" }
    ])
  })

  test("names the item as an object of its tracker, not of the chat that states its value", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, { value: "maya", at: DURING_MAYA })
    recomputeKey(db, OWNER, FOLDED)

    const [value] = supersededOf(seamsOf(db).seams)(messages("message:C01/1"))

    expect(value?.object).toEqual({ accountId: "acct-work", source: "linear", objectId: "issue:ENG-101" })
  })

  test("throws what bringing an item up to date throws, and reads nothing after it", () => {
    const db = chatDatabase()
    mayaThenTheo(db)
    stated(db, { value: "maya", at: DURING_MAYA })
    stated(db, { value: "sam", at: DURING_MAYA, key: OTHER_OWNER })
    recomputeKey(db, OWNER, FOLDED)
    const chunk = messages("message:C01/1")
    const failure = new KurokoError("the record could not be read")
    const { noting, ran } = notingDb(db)
    const { seams, brought } = seamsOf(noting, () => {
      throw failure
    })
    const alone = notingDb(db)
    statedSubjects(alone.noting, chunk, RECORD_FIELDS)

    expect(() => supersededOf(seams)(chunk)).toThrow(failure)
    expect(brought).toEqual([ISSUE])
    expect(ran).toEqual(alone.ran)
  })
})
