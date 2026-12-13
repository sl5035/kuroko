import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { sourceEventSchema, type SourceEvent } from "../../src/connectors/contract"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { readChunk, type ChunkRow } from "../../src/store/chunks"
import { deleteObjectClaims, insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { deleteEntity, upsertEntity } from "../../src/store/entities"
import { readHead, storedVersion, type ObjectRef } from "../../src/store/events"
import {
  chunkTopics,
  countTopics,
  foundTopic,
  keepQuestions,
  objectDecisionClaims,
  readDecisionClaims,
  topicDecisionClaims,
  type DecisionClaim
} from "../../src/store/topics"
import { append, at, connect, deriveQueued, document, message, openBench, OTHER_ACCOUNT } from "../ingest/support"
import { said } from "../ledger/support"
import { planOf, tempDir } from "./support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "./timelineTables/support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** The question a team decided, and another. */
const RETRIES = "topic-retries"
const CUTOVER = "topic-cutover"
const DECIDED: FactKey = { subjectId: RETRIES, predicate: "decision" }
/** A message of the chat and a document of the tracker, each of which a model read a decision from. */
const MESSAGE: ObjectRef = { accountId: CHAT, source: "slack", objectId: "message:m1" }
const DOCUMENT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "project:billing" }

/** The database with the chat's account and both topics in it. */
function withTopics(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  foundTopic(db, { id: RETRIES, createdAt: CREATED })
  foundTopic(db, { id: CUTOVER, createdAt: CREATED })
  return db
}

/** A decision a model read from an object, stored: on the retries' topic, from the 0th character to the 10th, unless told otherwise. */
function decided(db: Db, value: string, object: ObjectRef, rest: Partial<NewClaim> = {}): NewClaim {
  const claim = { ...said({ value, at: CHANGED, tier: 2, kind: "text", key: DECIDED, object }), ...rest }
  insertClaim(db, claim)
  return claim
}

/** What a plan reads of a stored decision claim, with the question it was read with. */
function asRead(claim: NewClaim, question: DecisionClaim["question"]): DecisionClaim {
  const { id, op, valueKind, valueKey, valueText, valueCategory, effectiveFrom, tier, ordinal } = claim
  const { accountId, source, objectId, subjectId, eventSeq, derivationId, quote } = claim
  if (quote === null) throw new Error(`claim ${id} holds no quote`)
  return {
    id,
    op,
    valueKind,
    valueKey,
    valueText,
    valueCategory,
    effectiveFrom,
    tier,
    ordinal,
    accountId,
    source,
    objectId,
    subjectId,
    eventSeq,
    quoteStart: quote.start,
    quoteEnd: quote.end,
    derivationId,
    question
  }
}

/** The rows of the questions kept, by their claim. */
function questionRows(db: Db): unknown[] {
  return db.all("SELECT claim_id, question, question_norm, names FROM decision_question ORDER BY claim_id")
}

/** Sorts what a read gives in no order. */
function byId(claims: DecisionClaim[]): DecisionClaim[] {
  return claims.toSorted((one, other) => one.id.localeCompare(other.id))
}

describe("a topic a statement founds", () => {
  test("is a topic of no account, source or object, whose row holds no word", () => {
    const db = timelineDatabase()

    foundTopic(db, { id: RETRIES, createdAt: CREATED })

    expect(db.all("SELECT * FROM entity WHERE type = 'topic'")).toEqual([
      { id: RETRIES, type: "topic", account_id: null, source: null, object_id: null, label: "", created_at: CREATED }
    ])
  })

  test("that is already there keeps its row and its date, and is not written again", () => {
    const db = timelineDatabase()
    foundTopic(db, { id: RETRIES, createdAt: CREATED })
    const before = db.get<{ total: number }>("SELECT total_changes() AS total")?.total

    foundTopic(db, { id: RETRIES, createdAt: RECORDED })

    expect(db.get<{ total: number }>("SELECT total_changes() AS total")?.total).toBe(before)
    expect(db.all("SELECT id, label, created_at FROM entity WHERE type = 'topic'")).toEqual([
      { id: RETRIES, label: "", created_at: CREATED }
    ])
  })

  test("is counted once however often it is founded, and no entity of another type is counted among the topics", () => {
    const db = timelineDatabase()
    const others = countTopics(db)

    foundTopic(db, { id: RETRIES, createdAt: CREATED })
    foundTopic(db, { id: CUTOVER, createdAt: CREATED })
    foundTopic(db, { id: RETRIES, createdAt: RECORDED })

    expect(db.all("SELECT 1 FROM entity WHERE type <> 'topic'").length).toBeGreaterThan(0)
    expect(others).toBe(0)
    expect(countTopics(db)).toBe(2)
  })
})

describe("the questions decision claims were read with", () => {
  test("are each kept beside its claim as given, with its folded form and whether it names the claim's topic", () => {
    const db = withTopics()
    const named = decided(db, "3", MESSAGE)
    const apart = decided(db, "5", DOCUMENT, { subjectId: CUTOVER })

    keepQuestions(db, [
      { claimId: named.id, question: "What is the webhook retry cap?", names: true },
      { claimId: apart.id, question: "Cutover: who signs  it off?", names: false }
    ])

    expect(questionRows(db)).toEqual(
      [
        { claim_id: named.id, question: "What is the webhook retry cap?", question_norm: "what is the webhook retry cap", names: 1 },
        { claim_id: apart.id, question: "Cutover: who signs  it off?", question_norm: "cutover who signs it off", names: 0 }
      ].toSorted((one, other) => one.claim_id.localeCompare(other.claim_id))
    )
  })

  test("are refused for a claim that is not stored", () => {
    const db = withTopics()

    expect(() => keepQuestions(db, [{ claimId: "claim-nowhere", question: "What is the webhook retry cap?", names: true }])).toThrow(
      /^FOREIGN KEY constraint failed$/
    )
    expect(questionRows(db)).toEqual([])
  })

  test("go with their claim when the claims of its object are deleted, and another object's stays", () => {
    const db = withTopics()
    const gone = decided(db, "3", MESSAGE)
    const stays = decided(db, "5", DOCUMENT)
    keepQuestions(db, [
      { claimId: gone.id, question: "What is the webhook retry cap?", names: true },
      { claimId: stays.id, question: "What do we cap retries at?", names: true }
    ])

    deleteObjectClaims(db, MESSAGE)

    expect(questionRows(db)).toEqual([
      { claim_id: stays.id, question: "What do we cap retries at?", question_norm: "what do we cap retries at", names: 1 }
    ])
  })

  test("go with their claim when the topic it is about is deleted", () => {
    const db = withTopics()
    const retries = decided(db, "3", MESSAGE)
    const cutover = decided(db, "friday", MESSAGE, { subjectId: CUTOVER })
    keepQuestions(db, [
      { claimId: retries.id, question: "What is the webhook retry cap?", names: true },
      { claimId: cutover.id, question: "When is the cutover?", names: true }
    ])

    deleteEntity(db, RETRIES)

    expect(db.all("SELECT id FROM claim")).toEqual([{ id: cutover.id }])
    expect(questionRows(db)).toEqual([
      { claim_id: cutover.id, question: "When is the cutover?", question_norm: "when is the cutover", names: 1 }
    ])
  })
})

describe("the decision claims about a topic", () => {
  test("are every decision claim about it of an account in use, each with its question or none, and no claim of another predicate", () => {
    const db = withTopics()
    const asked = decided(db, "3", MESSAGE)
    const unasked = decided(db, "5", DOCUMENT, { eventSeq: 4, quote: { speechAct: "decides", start: 12, end: 40 }, tier: 3 })
    const owner = decided(db, "ines", DOCUMENT, { predicate: "owner", ordinal: 1 })
    const otherTopic = decided(db, "friday", DOCUMENT, { subjectId: CUTOVER, ordinal: 2 })
    keepQuestions(db, [
      { claimId: asked.id, question: "What is the webhook retry cap?", names: false },
      { claimId: owner.id, question: "Who owns the retries?", names: true },
      { claimId: otherTopic.id, question: "When is the cutover?", names: true }
    ])

    expect(byId(topicDecisionClaims(db, RETRIES))).toEqual(
      byId([asRead(asked, { question: "What is the webhook retry cap?", names: false }), asRead(unasked, null)])
    )
    expect(topicDecisionClaims(db, CUTOVER)).toEqual([asRead(otherTopic, { question: "When is the cutover?", names: true })])
    expect(topicDecisionClaims(db, ISSUE)).toEqual([])
  })

  test("leave out a claim of an account on its way out, and give it again once the account is in use", () => {
    const db = withTopics()
    const chat = decided(db, "3", MESSAGE)
    const tracker = decided(db, "5", DOCUMENT)

    setAccountStatus(db, CHAT, "disconnected")

    expect(topicDecisionClaims(db, RETRIES)).toEqual([asRead(tracker, null)])
    setAccountStatus(db, CHAT, "paused")
    expect(byId(topicDecisionClaims(db, RETRIES))).toEqual(byId([asRead(chat, null), asRead(tracker, null)]))
  })
})

describe("the decision claims read from an object", () => {
  test("are every decision claim of every reading of it, about any topic, and no claim of another predicate or object", () => {
    const db = withTopics()
    const first = decided(db, "3", MESSAGE)
    const again = decided(db, "4", MESSAGE, { derivationId: "derivation-2" })
    const cutover = decided(db, "friday", MESSAGE, { subjectId: CUTOVER, derivationId: "derivation-3" })
    decided(db, "ines", MESSAGE, { predicate: "owner", ordinal: 1 })
    decided(db, "5", DOCUMENT)
    keepQuestions(db, [{ claimId: cutover.id, question: "When is the cutover?", names: true }])

    expect(byId(objectDecisionClaims(db, MESSAGE))).toEqual(
      byId([asRead(first, null), asRead(again, null), asRead(cutover, { question: "When is the cutover?", names: true })])
    )
    expect(objectDecisionClaims(db, { ...MESSAGE, objectId: "message:m2" })).toEqual([])
  })

  test("are none while the object's account is on its way out", () => {
    const db = withTopics()
    decided(db, "3", MESSAGE)

    setAccountStatus(db, CHAT, "disconnected")

    expect(objectDecisionClaims(db, MESSAGE)).toEqual([])
  })
})

describe("the reads of a topic's decision claims", () => {
  // Whether an account is on its way out is asked of the list of accounts, which is short and read whole.
  const butAccounts = (steps: string): string => steps.replaceAll("SCAN source_account", "")

  test("find the claims through the index of their key, and each question by its claim", () => {
    const steps = planOf(withTopics(), (noting) => topicDecisionClaims(noting, RETRIES))

    expect(steps).toContain("SEARCH c USING INDEX claim_key (subject_id=? AND predicate=?)")
    expect(steps).toContain("SEARCH q USING PRIMARY KEY (claim_id=?)")
    expect(butAccounts(steps)).not.toContain("SCAN")
  })

  test("find an object's claims through the index of their object, and each question by its claim", () => {
    const steps = planOf(withTopics(), (noting) => objectDecisionClaims(noting, MESSAGE))

    expect(steps).toContain("SEARCH c USING INDEX claim_object (account_id=? AND source=? AND object_id=?)")
    expect(steps).toContain("SEARCH q USING PRIMARY KEY (claim_id=?)")
    expect(butAccounts(steps)).not.toContain("SCAN")
  })
})

describe("the topics a chunk states", () => {
  /** The sample workspace, whose webhook thread decides the cap its design document stated. */
  const SAMPLE = path.resolve(import.meta.dirname, "../../../../fixtures/workspaces/small")
  const THREAD = "thread:message:C01/1793196000.000000"
  const DECISION: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "message:C01/1793197800.000000" }
  const DESIGN: ObjectRef = { accountId: ACCOUNT, source: "gdrive", objectId: "document:billing-migration-design" }
  const THREE = "Decision: cap webhook retries at 3"
  const FIVE = "Webhook retries are capped at 5"
  /** Two more questions a team decided, beside the retries' and the cutover's. */
  const BACKOFF = "topic-backoff"
  const ROLLBACK = "topic-rollback"

  /** The events of one of the sample workspace's streams, as its files hold them. */
  function sampleEvents(stream: string): SourceEvent[] {
    const lines = fs.readFileSync(path.join(SAMPLE, `${stream}.jsonl`), "utf8").split("\n")
    return lines.filter((line) => line.trim() !== "").map((line) => sourceEventSchema.parse(JSON.parse(line)))
  }

  /** The chunks of a unit of an account, the bench's unless told otherwise, whole, in their order. */
  function chunksOf(db: Db, unitKey: string, accountId = ACCOUNT): ChunkRow[] {
    const stored = db.all<{ id: string }>("SELECT id FROM chunk WHERE account_id = ? AND unit_key = ? ORDER BY ordinal", accountId, unitKey)
    return stored.flatMap(({ id }) => readChunk(db, id) ?? [])
  }

  /** The version an object is now: its number in the log and its text. */
  function liveVersion(db: Db, object: ObjectRef): { object: ObjectRef; eventSeq: number; text: string } {
    const eventSeq = readHead(db, object)?.latestSeq
    const text = eventSeq === undefined ? undefined : storedVersion(db, eventSeq)?.text
    if (eventSeq === undefined || text === undefined || text === null) throw new Error(`no live version of ${object.objectId} has a text`)
    return { object, eventSeq, text }
  }

  /** A decision a model read from a version where its words stand, quoted there, about a topic: of the retries unless told otherwise. */
  function decidedIn(
    db: Db,
    version: { object: ObjectRef; eventSeq: number; text: string },
    words: string,
    rest: Partial<NewClaim> = {}
  ): NewClaim {
    const start = version.text.indexOf(words)
    if (start < 0) throw new Error(`the version of ${version.object.objectId} does not hold "${words}"`)
    return decided(db, words, version.object, {
      eventSeq: version.eventSeq,
      quote: { speechAct: "decides", start, end: start + words.length },
      ...rest
    })
  }

  /** A bench whose log holds the events, cut into chunks, with the four topics founded. */
  async function benchOf(events: SourceEvent[]): Promise<Db> {
    const bench = openBench()
    append(bench, events)
    await deriveQueued(bench)
    for (const id of [RETRIES, CUTOVER, BACKOFF, ROLLBACK]) foundTopic(bench.db, { id, createdAt: CREATED })
    return bench.db
  }

  test("are found in the sample's webhook thread and design document by the words of each decision, which stand elsewhere than its quote", async () => {
    const db = await benchOf([...sampleEvents("slack"), ...sampleEvents("docs")])
    const message = liveVersion(db, DECISION)
    const design = liveVersion(db, DESIGN)
    const [thread, ...more] = chunksOf(db, THREAD)
    const sections = chunksOf(db, `doc:${DESIGN.objectId}`)
    const webhooks = sections.find((section) => section.title.endsWith("› Webhooks"))
    const others = sections.filter((section) => section !== webhooks)

    // A span counts from its chunk's text, a quote from its version's: compared by their offsets, neither would be found.
    expect(more).toEqual([])
    expect(thread?.spans.find((span) => span.objectId === DECISION.objectId)).toMatchObject({ start: 604, end: 680 })
    expect([message.text.indexOf(THREE), message.text.indexOf(THREE) + THREE.length]).toEqual([8, 42])
    expect(webhooks?.spans).toEqual([{ objectId: DESIGN.objectId, eventSeq: design.eventSeq, start: 0, end: 203 }])
    expect([design.text.indexOf(FIVE), design.text.indexOf(FIVE) + FIVE.length]).toEqual([420, 451])
    expect(others.length).toBeGreaterThan(0)
    expect(others.flatMap((section) => section.spans.map((span) => span.start))).toEqual(others.map(() => 0))
    decidedIn(db, message, THREE)
    decidedIn(db, design, FIVE)

    expect(thread === undefined ? [] : chunkTopics(db, thread)).toEqual([RETRIES])
    expect(webhooks === undefined ? [] : chunkTopics(db, webhooks)).toEqual([RETRIES])
    expect(others.map((section) => chunkTopics(db, section))).toEqual(others.map(() => []))
  })

  test("are one a section for a document of four sections each deciding a question: each section's chunk brings its own alone", async () => {
    const decisions: [topic: string, heading: string, words: string][] = [
      [RETRIES, "Retries", "Webhook retries are capped at 3."],
      [BACKOFF, "Backoff", "Backoff starts at 30 seconds."],
      [CUTOVER, "Cutover", "The cutover is on a Friday."],
      [ROLLBACK, "Rollback", "Priya Raman owns the rollback."]
    ]
    const text = decisions.map(([, heading, words]) => `# ${heading}\n\n${words}\n`).join("\n")
    const db = await benchOf([document("doc-plan", { text })])
    const plan = liveVersion(db, { accountId: ACCOUNT, source: "gdrive", objectId: "doc-plan" })
    for (const [subjectId, , words] of decisions) decidedIn(db, plan, words, { subjectId })

    const sections = chunksOf(db, "doc:doc-plan")

    expect(sections.map((section) => section.title)).toEqual(decisions.map(([, heading]) => `Launch plan › ${heading}`))
    expect(sections.map((section) => chunkTopics(db, section))).toEqual(decisions.map(([topic]) => [topic]))
  })

  test("leave out a decision whose words stand in another section of the same version, though its quote's offsets fall inside this one's span", async () => {
    const history =
      "The first design kept every failed event for a day, then for a week, and the team read the logs of each one for a month."
    const text = `# Retries\n\nRetries stop at 3.\n\n# Backoff\n\nBackoff starts at 30 seconds.\n\n# History\n\n${history}\n`
    const db = await benchOf([document("doc-plan", { text })])
    const plan = liveVersion(db, { accountId: ACCOUNT, source: "gdrive", objectId: "doc-plan" })
    const backoff = decidedIn(db, plan, "Backoff starts at 30 seconds.", { subjectId: BACKOFF })
    const [retries, backoffSection, historySection] = chunksOf(db, "doc:doc-plan")
    const historySpan = historySection?.spans[0]

    expect(historySpan?.start).toBe(0)
    expect(backoff.quote?.end).toBeLessThan(historySpan?.end ?? 0)
    expect([retries, backoffSection, historySection].map((section) => (section === undefined ? [] : chunkTopics(db, section)))).toEqual([
      [],
      [BACKOFF],
      []
    ])
  })

  test("find a decision whose fragment holds a character of two code units before its words", async () => {
    const db = await benchOf([
      message("m1", { text: "\u{1F600} Which cap do we keep?" }),
      message("m2", {
        parentId: "m1",
        createdAt: "2026-10-10T09:01:00.000Z",
        text: "\u{1F600}\u{1F600} Decision: cap webhook retries at 3"
      })
    ])
    const reply = liveVersion(db, { accountId: ACCOUNT, source: "slack", objectId: "m2" })
    decidedIn(db, reply, THREE)
    const [thread] = chunksOf(db, "thread:m1")

    expect(thread?.text.endsWith(`\u{1F600}\u{1F600} ${THREE}`)).toBe(true)
    expect(thread === undefined ? [] : chunkTopics(db, thread)).toEqual([RETRIES])
  })

  test("are none for a chunk cut from another version of the object than the decision was read from", async () => {
    const bench = openBench()
    append(bench, [message("m1", { text: THREE })])
    await deriveQueued(bench)
    foundTopic(bench.db, { id: RETRIES, createdAt: CREATED })
    const first = liveVersion(bench.db, { accountId: ACCOUNT, source: "slack", objectId: "m1" })
    decidedIn(bench.db, first, THREE)
    const [before] = chunksOf(bench.db, "window:C-launch:2026-10-10T09:00:00.000Z")
    append(bench, [message("m1", { text: THREE }, { occurredAt: "2026-10-10T09:07:00.000Z", sourceVersion: "edited" })])
    await deriveQueued(bench)
    const [after] = chunksOf(bench.db, "window:C-launch:2026-10-10T09:00:00.000Z")

    expect(before === undefined ? [] : chunkTopics(bench.db, before)).toEqual([RETRIES])
    expect(after?.text).toBe(before?.text)
    expect(after?.spans.map((span) => span.eventSeq)).not.toEqual(before?.spans.map((span) => span.eventSeq))
    expect(after === undefined ? [RETRIES] : chunkTopics(bench.db, after)).toEqual([])
  })

  test("leave out a claim of another predicate, one about a thing that is no topic, and one of an account on its way out", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    const said = [message("m1", { text: `${THREE}, and Priya Raman owns the rollback.` })]
    append(bench, said)
    append(bench, said, { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    foundTopic(bench.db, { id: RETRIES, createdAt: CREATED })
    upsertEntity(bench.db, {
      id: ISSUE,
      type: "issue",
      accountId: ACCOUNT,
      source: "linear",
      objectId: "issue:ENG-101",
      label: "ENG-101",
      createdAt: CREATED
    })
    const ours = liveVersion(bench.db, { accountId: ACCOUNT, source: "slack", objectId: "m1" })
    const theirs = liveVersion(bench.db, { accountId: OTHER_ACCOUNT, source: "slack", objectId: "m1" })
    decidedIn(bench.db, ours, "Priya Raman owns the rollback.", { predicate: "owner" })
    decidedIn(bench.db, ours, THREE, { subjectId: ISSUE })
    decidedIn(bench.db, theirs, THREE)
    const window = "window:C-launch:2026-10-10T09:00:00.000Z"
    const [chunk] = chunksOf(bench.db, window)
    const [elsewhere] = chunksOf(bench.db, window, OTHER_ACCOUNT)
    const before = elsewhere === undefined ? [] : chunkTopics(bench.db, elsewhere)

    setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")

    expect([chunk?.accountId, elsewhere?.accountId]).toEqual([ACCOUNT, OTHER_ACCOUNT])
    expect(chunk === undefined ? [RETRIES] : chunkTopics(bench.db, chunk)).toEqual([])
    expect(before).toEqual([RETRIES])
    expect(elsewhere === undefined ? [RETRIES] : chunkTopics(bench.db, elsewhere)).toEqual([])
  })

  test("give each topic once, in the order of the spans, and within one span in the order of the quotes", async () => {
    const db = await benchOf([
      message("m1", { text: "The cutover is on a Friday." }),
      message("m2", {
        parentId: "m1",
        createdAt: "2026-10-10T09:01:00.000Z",
        text: "Retries stop at 3, backoff starts at 30 seconds, and the cutover is on a Friday."
      })
    ])
    const root = liveVersion(db, { accountId: ACCOUNT, source: "slack", objectId: "m1" })
    const reply = liveVersion(db, { accountId: ACCOUNT, source: "slack", objectId: "m2" })
    decidedIn(db, reply, "the cutover is on a Friday", { subjectId: CUTOVER })
    decidedIn(db, reply, "backoff starts at 30 seconds", { subjectId: BACKOFF })
    decidedIn(db, reply, "Retries stop at 3")
    decidedIn(db, root, "The cutover is on a Friday.", { subjectId: CUTOVER })
    const [thread] = chunksOf(db, "thread:m1")

    expect(thread?.spans.map((span) => span.objectId)).toEqual(["m1", "m2"])
    expect(thread === undefined ? [] : chunkTopics(db, thread)).toEqual([CUTOVER, RETRIES, BACKOFF])
  })

  test("read the claims of each span through the index of their object, and each topic by its key", async () => {
    const db = await benchOf([message("m1", { text: THREE })])
    decidedIn(db, liveVersion(db, { accountId: ACCOUNT, source: "slack", objectId: "m1" }), THREE)
    const [chunk] = chunksOf(db, "window:C-launch:2026-10-10T09:00:00.000Z")

    const steps = planOf(db, (noting) => (chunk === undefined ? [] : chunkTopics(noting, chunk)))

    expect(steps).toContain("SEARCH c USING INDEX claim_object (account_id=? AND source=? AND object_id=?)")
    expect(steps).toContain("SEARCH e USING INDEX sqlite_autoindex_entity_1 (id=?)")
    expect(steps.replaceAll("SCAN source_account", "")).not.toMatch(/SCAN (c|e|claim|entity)\b/)
  })
})

describe("the decision claims of a database read from outside the core", () => {
  const CAP = "Decision: cap webhook retries at 3"
  const FIRST_PLAN = "# Retries\n\nRetries stop at 5.\n"
  const SECOND_PLAN = "# Retries\n\nRetries stop at 4.\n\n# Cutover\n\nThe cutover is on a Friday.\n"
  const SAVED_AGAIN = "2026-10-10T09:30:00.000Z"

  /** A bench whose log holds a message and two versions of a document, each read for a decision, beside what is not read. */
  function benchWithDecisions() {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [message("m1", { text: CAP }), document("doc-plan", { text: FIRST_PLAN })])
    append(bench, [document("doc-plan", { text: SECOND_PLAN }, { occurredAt: SAVED_AGAIN })])
    append(bench, [message("m1", { text: CAP })], { accountId: OTHER_ACCOUNT })
    for (const id of [RETRIES, CUTOVER]) foundTopic(bench.db, { id, createdAt: CREATED })
    upsertEntity(bench.db, {
      id: ISSUE,
      type: "issue",
      accountId: ACCOUNT,
      source: "linear",
      objectId: "issue:ENG-101",
      label: "ENG-101",
      createdAt: CREATED
    })
    const seqOf = (accountId: string, source: string, objectId: string, occurredAt: string): number => {
      const row = bench.db.get<{ seq: number }>(
        "SELECT seq FROM source_event WHERE account_id = ? AND source = ? AND object_id = ? AND occurred_at = ?",
        accountId,
        source,
        objectId,
        occurredAt
      )
      if (row === undefined) throw new Error(`no version of ${objectId} at ${occurredAt}`)
      return row.seq
    }
    const message1 = { accountId: ACCOUNT, source: "slack", objectId: "m1" }
    const plan = { accountId: ACCOUNT, source: "gdrive", objectId: "doc-plan" }
    const quoted = (text: string, words: string, speechAct: string) => {
      const start = text.indexOf(words)
      return { speechAct, start, end: start + words.length }
    }
    const capInChat = decided(bench.db, CAP, message1, {
      eventSeq: seqOf(ACCOUNT, "slack", "m1", at(0)),
      quote: quoted(CAP, CAP, "decides"),
      tier: 3
    })
    const fiveInFirst = decided(bench.db, "Retries stop at 5.", plan, {
      eventSeq: seqOf(ACCOUNT, "gdrive", "doc-plan", at(0)),
      quote: quoted(FIRST_PLAN, "Retries stop at 5.", "states")
    })
    const fridayInSecond = decided(bench.db, "The cutover is on a Friday.", plan, {
      subjectId: CUTOVER,
      eventSeq: seqOf(ACCOUNT, "gdrive", "doc-plan", SAVED_AGAIN),
      quote: quoted(SECOND_PLAN, "The cutover is on a Friday.", "decides")
    })
    // None of these is a decision on a topic of an account in use.
    decided(bench.db, "ines", message1, { id: "claim-owner", predicate: "owner", eventSeq: capInChat.eventSeq })
    decided(bench.db, CAP, message1, { id: "claim-issue", subjectId: ISSUE, eventSeq: capInChat.eventSeq })
    decided(
      bench.db,
      CAP,
      { ...message1, accountId: OTHER_ACCOUNT },
      { id: "claim-side", eventSeq: seqOf(OTHER_ACCOUNT, "slack", "m1", at(0)) }
    )
    setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")
    return { db: bench.db, capInChat, fiveInFirst, fridayInSecond }
  }

  /** What the reader gives of a claim stored, read from a version of the time given. */
  function asStored(claim: NewClaim, occurredAt: string) {
    if (claim.quote === null) throw new Error(`claim ${claim.id} holds no quote`)
    const { id, subjectId, source, objectId, valueText, tier, quote } = claim
    return {
      id,
      topicId: subjectId,
      source,
      objectId,
      occurredAt,
      quoteStart: quote.start,
      quoteEnd: quote.end,
      quote: valueText,
      speechAct: quote.speechAct,
      tier
    }
  }

  /** Each file of a folder by name, with a hash of its bytes. */
  function filesOf(dir: string): Record<string, string> {
    return Object.fromEntries(
      fs
        .readdirSync(dir)
        .sort()
        .map((name) => [
          name,
          createHash("sha256")
            .update(fs.readFileSync(path.join(dir, name)))
            .digest("hex")
        ])
    )
  }

  test("are every decision claim on a topic of an account in use, with its topic, object, version's time, quote, words, speech act and tier", () => {
    const { db, capInChat, fiveInFirst, fridayInSecond } = benchWithDecisions()

    const read = readDecisionClaims(db.file)

    expect(read).toEqual(
      [asStored(capInChat, at(0)), asStored(fiveInFirst, at(0)), asStored(fridayInSecond, SAVED_AGAIN)].toSorted((one, other) =>
        one.id.localeCompare(other.id)
      )
    )
  })

  test("are read through the log while a connection holds the database open, and from the file once it is closed, writing neither", () => {
    const { db, capInChat } = benchWithDecisions()
    const folder = path.dirname(db.file)
    // The log's index is shared memory, where a reader marks what it reads: what is kept is the database and its log.
    const kept = (): Record<string, string> =>
      Object.fromEntries(Object.entries(filesOf(folder)).filter(([name]) => !name.endsWith("-shm")))
    const open = kept()

    const whileOpen = readDecisionClaims(db.file)

    expect(Object.keys(open)).toContain("kuroko.db-wal")
    expect(kept()).toEqual(open)
    db.close()
    const closed = filesOf(folder)
    expect(readDecisionClaims(db.file)).toEqual(whileOpen)
    expect(filesOf(folder)).toEqual(closed)
    expect(whileOpen.map(({ id }) => id)).toContain(capInChat.id)
  })

  test("are refused where no database is, and nothing is made there", () => {
    const folder = tempDir()

    expect(() => readDecisionClaims(path.join(folder, "kuroko.db"))).toThrow(/unable to open database file/)
    expect(fs.readdirSync(folder)).toEqual([])
  })
})
