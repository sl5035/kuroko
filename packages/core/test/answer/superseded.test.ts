import { describe, expect, test } from "vitest"
import type { BringUpToDate, RecordSeams } from "../../src/answer/entityRoute"
import type { SupersededValue } from "../../src/answer/evidence"
import { RECORD_FIELDS } from "../../src/answer/factLine"
import { supersededOf } from "../../src/answer/superseded"
import type { SourceEvent } from "../../src/connectors/contract"
import { recomputeKey } from "../../src/ledger/facts"
import { TIERS } from "../../src/ledger/predicates"
import { KurokoError } from "../../src/platform/errors"
import { insertAccount } from "../../src/store/accounts"
import { readChunk, type ChunkRow } from "../../src/store/chunks"
import { insertClaim, type EffectiveBasis, type FactKey } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { statedSubjects, subjectFacts } from "../../src/store/facts"
import { chunkDecisions, foundTopic } from "../../src/store/topics"
import { append, deriveQueued, document, line, message, openBench, type Bench } from "../ingest/support"
import { ISSUE_OBJECT, OWNER, said, type Said } from "../ledger/support"
import { insert } from "../store/migrations/support"
import { notingDb, planOf } from "../store/support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, timelineDatabase } from "../store/timelineTables/support"
import { chunkRow, decideOn, STATED_OWNER, statedBench, TRACKED_TICKET, upToDateOn, type Decided } from "./support"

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

    expect(steps).toBe(
      planOf(db, (noting) => {
        statedSubjects(noting, own, RECORD_FIELDS)
        chunkDecisions(noting, own)
      })
    )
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

    expect(value).toMatchObject({ object: { accountId: "acct-work", source: "linear", objectId: "issue:ENG-101" } })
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

describe("supersededOf, of a topic's decision", () => {
  const TOPIC = "topic-retry-cap"
  const QUESTION = "What is the webhook retry cap?"
  /** When the design document stated a cap, when a message decided another, when a meeting proposed one, and when the first came back. */
  const STATED = "2026-10-05T14:00:00.000Z"
  const DECIDED = "2026-10-28T14:30:00.000Z"
  const PROPOSED = "2026-10-30T10:00:00.000Z"
  const BACK = "2026-10-31T09:00:00.000Z"
  /** When the topic's key is folded, on this installation's clock. */
  const DECISIONS_FOLDED = "2026-11-02T10:00:00.000Z"
  const FIVE = "Webhook retries are capped at 5"
  const THREE = "Decision: cap webhook retries at 3"
  /** A design document that states a cap, and a message in a channel of its own that decides another. */
  const DESIGN = document("d-design", {
    title: "Billing migration design",
    createdAt: STATED,
    text: `# Webhooks\n\nHandlers are idempotent on the event id. ${FIVE}, with exponential backoff.\n`
  })
  const DECISION = message("m-decision", {
    containerId: "C-billing",
    containerName: "billing",
    createdAt: DECIDED,
    text: `Agreed. ${THREE}.`
  })
  /** What a chunk of the design document states once the message decided the 3: the topic by its question, and the day of the message. */
  const FIVE_REPLACED: SupersededValue = {
    field: "decision",
    topic: QUESTION,
    objects: [refOf(DESIGN), refOf(DECISION)],
    changedOn: "2026-10-28"
  }

  function refOf(event: SourceEvent): ObjectRef {
    return { accountId: ACCOUNT, source: event.source, objectId: event.objectId }
  }

  /** A bench whose log holds the events, cut into chunks by the real chunker, with the topic founded. */
  async function benchOf(events: SourceEvent[]): Promise<Bench> {
    const bench = openBench()
    append(bench, events)
    await deriveQueued(bench)
    foundTopic(bench.db, { id: TOPIC, createdAt: STATED })
    return bench
  }

  /** A written decision on the topic, read with its question unless told otherwise. */
  function decide(bench: Bench, event: SourceEvent, words: string, at: string, valueKey: string, decided: Partial<Decided> = {}): void {
    decideOn(bench, { topicId: TOPIC, event, words, at, valueKey, question: QUESTION, ...decided })
  }

  function fold(bench: Bench): void {
    recomputeKey(bench.db, { subjectId: TOPIC, predicate: "decision" }, DECISIONS_FOLDED)
  }

  /** The design document's 5 and the message's 3, folded: the message replaced the document's decision. */
  async function replacedWorld(...more: SourceEvent[]): Promise<Bench> {
    const bench = await benchOf([DESIGN, DECISION, ...more])
    decide(bench, DESIGN, FIVE, STATED, "number:5")
    decide(bench, DECISION, THREE, DECIDED, "number:3")
    fold(bench)
    return bench
  }

  /** The one stored chunk whose text holds the words. */
  function chunkHolding(bench: Bench, words: string): ChunkRow {
    const [stored, ...more] = bench.db.all<{ id: string }>("SELECT id FROM chunk WHERE instr(text, ?) > 0", words)
    const chunk = stored === undefined ? undefined : readChunk(bench.db, stored.id)
    if (chunk === undefined || more.length > 0) throw new Error(`not one chunk holds "${words}"`)
    return chunk
  }

  /** What the reader marks of the chunk that holds the words, its decisions read or not. */
  function marksOf(bench: Bench, words: string, decisions?: boolean): readonly SupersededValue[] {
    return supersededOf({ db: bench.db, bringUpToDate: upToDateOn(bench) }, decisions)(chunkHolding(bench, words))
  }

  test("marks a chunk that states a written decision a later written decision replaced, by the topic's question and the day it was replaced", async () => {
    const bench = await replacedWorld()

    expect(marksOf(bench, FIVE)).toEqual([FIVE_REPLACED])
  })

  test("marks nothing of a chunk that states the decision in force", async () => {
    const bench = await replacedWorld()

    expect(marksOf(bench, THREE)).toEqual([])
  })

  test("marks nothing of a chunk that states a decision with only an open spoken proposal of another against it", async () => {
    const proposal = line(1, { createdAt: PROPOSED, text: "Let us cap webhook retries at 3 instead." })
    const bench = await benchOf([DESIGN, proposal])
    decide(bench, DESIGN, FIVE, STATED, "number:5")
    decide(bench, proposal, "cap webhook retries at 3", PROPOSED, "number:3", { tier: TIERS.spoken })
    fold(bench)

    expect(subjectFacts(bench.db, TOPIC).map(({ valueKey, status, validTo }) => [valueKey, status, validTo])).toEqual([
      ["number:3", "proposed", null],
      ["number:5", "asserted", null]
    ])
    expect(marksOf(bench, FIVE)).toEqual([])
  })

  test("marks nothing of a chunk that states the decision in force beside the one it replaced", async () => {
    const root = message("m-root", { containerId: "C-billing", containerName: "billing", createdAt: STATED, text: `${FIVE}, for now.` })
    const reply = message("m-reply", {
      containerId: "C-billing",
      containerName: "billing",
      parentId: "m-root",
      createdAt: DECIDED,
      text: `Agreed. ${THREE}.`
    })
    const bench = await benchOf([root, reply])
    decide(bench, root, FIVE, STATED, "number:5")
    decide(bench, reply, THREE, DECIDED, "number:3")
    fold(bench)

    expect(chunkHolding(bench, FIVE).text).toContain(THREE)
    expect(marksOf(bench, FIVE)).toEqual([])
  })

  test("marks nothing of a chunk whose decision a later written decision took up again", async () => {
    const back = message("m-back", { containerId: "C-ops", containerName: "ops", createdAt: BACK, text: `Going back: ${FIVE}.` })
    const bench = await replacedWorld(back)
    decide(bench, back, FIVE, BACK, "number:5")
    fold(bench)

    expect(marksOf(bench, "Handlers are idempotent")).toEqual([])
  })

  test("names the topic by the question its earliest claim that kept one was read with, and each object its words come from once", async () => {
    const bench = await benchOf([DESIGN, DECISION])
    decide(bench, DESIGN, FIVE, STATED, "number:5", { question: undefined })
    decide(bench, DECISION, THREE, DECIDED, "number:3")
    fold(bench)

    expect(marksOf(bench, FIVE)).toEqual([{ ...FIVE_REPLACED, objects: [refOf(DECISION)] }])
  })

  test("marks nothing of a topic that kept no question to name it by", async () => {
    const bench = await benchOf([DESIGN, DECISION])
    decide(bench, DESIGN, FIVE, STATED, "number:5", { question: undefined })
    decide(bench, DECISION, THREE, DECIDED, "number:3", { question: undefined })
    fold(bench)

    expect(marksOf(bench, FIVE)).toEqual([])
  })

  test("marks a chunk that states a replaced value of an item and a replaced decision with both, the item's first", async () => {
    const statedAt = "2026-11-25T09:00:00.000Z"
    const decidedAt = "2026-11-28T09:00:00.000Z"
    const stating = message("m-stating", {
      containerId: "C-keys",
      containerName: "keys",
      createdAt: statedAt,
      text: `${STATED_OWNER}, tracked in ENG-142. ${FIVE}.`
    })
    const later = message("m-later", {
      containerId: "C-billing",
      containerName: "billing",
      createdAt: decidedAt,
      text: `Agreed. ${THREE}.`
    })
    const bench = await statedBench(stating, [later])
    foundTopic(bench.db, { id: TOPIC, createdAt: statedAt })
    decide(bench, stating, FIVE, statedAt, "number:5")
    decide(bench, later, THREE, decidedAt, "number:3")
    fold(bench)

    expect(marksOf(bench, FIVE)).toEqual([
      { field: "owner", item: "ENG-142", object: TRACKED_TICKET, changedOn: "2026-12-01" },
      { field: "decision", topic: QUESTION, objects: [refOf(stating), refOf(later)], changedOn: "2026-11-28" }
    ])
  })

  test("marks no decision when told to leave decisions out", async () => {
    const bench = await replacedWorld()

    expect(marksOf(bench, FIVE, false)).toEqual([])
  })
})
