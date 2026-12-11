import { describe, expect, test } from "vitest"
import { topicRecord } from "../../src/answer/topicRecord"
import type { SourceEvent } from "../../src/connectors/contract"
import { recomputeKey } from "../../src/ledger/facts"
import { foldSingle } from "../../src/ledger/fold"
import { TIERS } from "../../src/ledger/predicates"
import { setAccountStatus } from "../../src/store/accounts"
import { readChunk, versionChunks, type ChunkRow } from "../../src/store/chunks"
import { insertClaim, keyClaims, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import { readHead, storedVersion, type ObjectRef } from "../../src/store/events"
import { writeKey, type Stretch } from "../../src/store/facts"
import { foundTopic, keepQuestions } from "../../src/store/topics"
import {
  ACCOUNT,
  append,
  connect,
  deriveQueued,
  document,
  line,
  message,
  openBench,
  OTHER_ACCOUNT,
  removal,
  type Bench
} from "../ingest/support"

/** The question a team decided, and the key of its decisions. */
const TOPIC = "topic-retry-cap"
const DECIDED: FactKey = { subjectId: TOPIC, predicate: "decision" }
const QUESTION = "What is the webhook retry cap?"
/** When the design document stated the cap, when the thread decided another, and when another channel took it up. */
const STATED = "2026-10-05T14:00:00.000Z"
const DECISION_TIME = "2026-10-28T14:30:00.000Z"
const NOTED_TIME = "2026-10-29T09:00:00.000Z"
/** When a source hides or edits what was decided, before its claims are read again. */
const AFTER = "2026-10-30T09:00:00.000Z"
/** When the facts are folded, on this installation's clock. */
const FOLDED = "2026-11-02T10:00:00.000Z"
/** The words each decision was written in. */
const FIVE = "Webhook retries are capped at 5"
const THREE = "Decision: cap webhook retries at 3"
const NOTED_THREE = "we cap webhook retries at 3"

/** A made-up world: a design document states a cap, a thread decides another, and another channel takes it up. */
const DESIGN = document("d-design", {
  title: "Billing migration design",
  createdAt: STATED,
  text: `# Goal\n\nMove payment writes to the ledger.\n\n# Webhooks\n\nHandlers are idempotent on the event id. ${FIVE}, with exponential backoff.\n`
})
const ROOT_SAYS = { containerName: "billing-migration", createdAt: "2026-10-28T14:00:00.000Z" }
const ROOT = message("m-root", {
  ...ROOT_SAYS,
  text: "Webhook retries: the design doc caps them at 5, which keeps a failed payment event alive too long."
})
const DECISION_SAYS = { containerName: "billing-migration", parentId: "m-root", createdAt: DECISION_TIME, authorName: "Jonas Reiter" }
const DECISION = message("m-decision", { ...DECISION_SAYS, text: `Agreed. ${THREE}.` })
const NOTED = message("m-noted", {
  containerId: "C-ops",
  containerName: "ops",
  createdAt: NOTED_TIME,
  text: `Noted: ${NOTED_THREE} from today.`
})

/** The object an event is a version of, under an account. */
function refOf(event: SourceEvent, accountId = ACCOUNT): ObjectRef {
  return { accountId, source: event.source, objectId: event.objectId }
}

/** A bench whose log holds the events, cut into chunks by the real chunker, with the topic founded. */
async function benchOf(events: SourceEvent[], accountId = ACCOUNT): Promise<Bench> {
  const bench = openBench()
  if (accountId !== ACCOUNT) connect(bench.db, accountId)
  append(bench, events, { accountId })
  await deriveQueued(bench)
  foundTopic(bench.db, { id: TOPIC, createdAt: STATED })
  return bench
}

/** What a test says of a decision: when it was written, the value code compares, and how strongly it is held. */
interface Decided {
  at: string
  key: string
  tier?: number
  /** The question it was read with; none keeps no question. */
  question?: string | null
}

/** A decision a model read from the live version of an object, quoted where its words stand in that version's text, about the topic. */
function decide(db: Db, object: ObjectRef, words: string, { at, key, tier = TIERS.written, question = QUESTION }: Decided): NewClaim {
  const eventSeq = readHead(db, object)?.latestSeq ?? 0
  const start = storedVersion(db, eventSeq)?.text?.indexOf(words) ?? -1
  if (start < 0) throw new Error(`the live version of ${object.objectId} does not hold "${words}"`)
  const claim: NewClaim = {
    ...object,
    ...DECIDED,
    id: `claim:${object.accountId}:${object.objectId}:${start}`,
    eventSeq,
    ordinal: start,
    op: "set",
    valueKind: "text",
    valueKey: key,
    valueText: words,
    valueCategory: null,
    effectiveFrom: at,
    effectiveBasis: tier === TIERS.spoken ? "said" : "stated",
    assertedAt: at,
    actorIdentityId: null,
    tier,
    method: "llm",
    quote: { speechAct: "decides", start, end: start + words.length },
    derivationId: `reading:${object.objectId}`
  }
  insertClaim(db, claim)
  if (question !== null) keepQuestions(db, [{ claimId: claim.id, question, names: true }])
  return claim
}

/** The topic's decisions folded into facts, and the record read of them. */
function folded(db: Db): ReturnType<typeof topicRecord> {
  recomputeKey(db, DECIDED, FOLDED)
  return topicRecord(db, TOPIC)
}

/** The chunks of a unit, whole, in their order. */
function chunksOf(db: Db, unitKey: string): ChunkRow[] {
  const stored = db.all<{ id: string }>("SELECT id FROM chunk WHERE unit_key = ? ORDER BY ordinal", unitKey)
  return stored.flatMap(({ id }) => readChunk(db, id) ?? [])
}

/** The world with the 5 the design document stated and the 3 the thread decided, which another channel took up, folded. */
async function decidedWorld(): Promise<Bench> {
  const bench = await benchOf([DESIGN, ROOT, DECISION, NOTED])
  decide(bench.db, refOf(DESIGN), FIVE, { at: STATED, key: "number:5" })
  decide(bench.db, refOf(DECISION), THREE, { at: DECISION_TIME, key: "number:3" })
  decide(bench.db, refOf(NOTED), NOTED_THREE, { at: NOTED_TIME, key: "number:3" })
  recomputeKey(bench.db, DECIDED, FOLDED)
  return bench
}

const REPLACED_LINE = "decision (gdrive), written 2026-10-05, replaced on 2026-10-28: Webhook retries are capped at 5"
const LATEST_LINE = "decision (slack), written 2026-10-28, the latest read: Decision: cap webhook retries at 3"

describe("topicRecord", () => {
  test("gives the decision the latest closed and then the latest, each in its words with its source and day, cited where the latest was stated", async () => {
    const { db } = await decidedWorld()
    const [thread, ...more] = chunksOf(db, "thread:m-root")
    const span = thread?.spans.find((each) => each.objectId === DECISION.objectId)

    expect(more).toEqual([])
    expect(thread?.text.slice(span?.start, span?.end)).toContain(THREE)
    expect(topicRecord(db, TOPIC)).toEqual({
      chunk: thread,
      lines: [
        { text: REPLACED_LINE, at: "2026-10-05", ownTime: true },
        { text: LATEST_LINE, at: "2026-10-28", ownTime: true }
      ],
      topicId: TOPIC,
      objects: [refOf(DESIGN), refOf(DECISION), refOf(NOTED)],
      visibility: "public"
    })
  })

  test("gives one line for a topic with one decision, whose objects are its claim's alone", async () => {
    const { db } = await benchOf([DESIGN, ROOT, DECISION])
    decide(db, refOf(DECISION), THREE, { at: DECISION_TIME, key: "number:3" })

    expect(folded(db)).toMatchObject({
      chunk: chunksOf(db, "thread:m-root")[0],
      lines: [{ text: LATEST_LINE, at: "2026-10-28", ownTime: true }],
      objects: [refOf(DECISION)]
    })
  })

  test("writes a decision whose words hold line breaks on one line of the record, and finds the chunk by its words as written", async () => {
    const broken = message("m-decision", { ...DECISION_SAYS, text: "Agreed.\nDecision: cap webhook\nretries at 3." })
    const { db } = await benchOf([ROOT, broken])
    decide(db, refOf(broken), "Decision: cap webhook\nretries at 3", { at: DECISION_TIME, key: "number:3" })

    const record = folded(db)

    expect(record?.chunk).toEqual(chunksOf(db, "thread:m-root")[0])
    expect(record?.lines).toEqual([{ text: LATEST_LINE, at: "2026-10-28", ownTime: true }])
  })

  test("gives none while a spoken proposal of another value is open, and one again once a written decision takes it up", async () => {
    const meeting = line(1, { createdAt: "2026-10-30T10:00:00.000Z", text: "Let us cap webhook retries at 4 instead." })
    const later = message("m-later", { containerId: "C-ops", createdAt: "2026-10-31T09:00:00.000Z", text: "We cap webhook retries at 4." })
    const bench = await decidedWorld()
    const before = topicRecord(bench.db, TOPIC)
    append(bench, [meeting, later])
    await deriveQueued(bench)
    decide(bench.db, refOf(meeting), "cap webhook retries at 4", { at: "2026-10-30T10:00:00.000Z", key: "number:4", tier: TIERS.spoken })

    const proposed = folded(bench.db)
    decide(bench.db, refOf(later), "We cap webhook retries at 4", { at: "2026-10-31T09:00:00.000Z", key: "number:4" })

    expect(before).toBeDefined()
    expect(proposed).toBeUndefined()
    expect(folded(bench.db)?.lines.map((each) => each.text)).toEqual([
      "decision (slack), written 2026-10-28, replaced on 2026-10-31: Decision: cap webhook retries at 3",
      "decision (slack), written 2026-10-31, the latest read: We cap webhook retries at 4"
    ])
  })

  test("gives none while a stretch that disputes the decision in force is open", async () => {
    const meeting = line(1, { createdAt: "2026-10-30T10:00:00.000Z", text: "The cap was never 3, it is 4." })
    const bench = await decidedWorld()
    append(bench, [meeting])
    const spoken = decide(bench.db, refOf(meeting), "it is 4", { at: "2026-10-30T10:00:00.000Z", key: "number:4", tier: TIERS.spoken })
    const asserted = foldSingle(DECIDED, keyClaims(bench.db, DECIDED), TIERS.written).filter(({ status }) => status === "asserted")
    const dispute: Stretch = {
      episodeId: "episode-disputing-the-cap",
      valueKind: "text",
      valueKey: "number:4",
      valueText: "it is 4",
      valueCategory: null,
      validFrom: "2026-10-30T10:00:00.000Z",
      validTo: null,
      closedBy: null,
      status: "disputed",
      tier: TIERS.spoken,
      claims: [{ claimId: spoken.id, role: "basis" }]
    }

    writeKey(bench.db, DECIDED, true, [...asserted, dispute], FOLDED)

    expect(asserted.map(({ valueKey, validTo }) => [valueKey, validTo])).toEqual([
      ["number:5", DECISION_TIME],
      ["number:3", null]
    ])
    expect(topicRecord(bench.db, TOPIC)).toBeUndefined()
  })

  test("gives none for a topic whose label is empty: no claim of it kept the question it was read with", async () => {
    const { db } = await benchOf([DESIGN, ROOT, DECISION])
    decide(db, refOf(DECISION), THREE, { at: DECISION_TIME, key: "number:3", question: null })

    const record = folded(db)

    expect(readEntity(db, TOPIC)?.label).toBe("")
    expect(record).toBeUndefined()
  })

  test("gives none for a topic out of sight: its only claims are of an account on its way out", async () => {
    const { db } = await benchOf([DESIGN, ROOT, DECISION], OTHER_ACCOUNT)
    decide(db, refOf(DESIGN, OTHER_ACCOUNT), FIVE, { at: STATED, key: "number:5" })
    decide(db, refOf(DECISION, OTHER_ACCOUNT), THREE, { at: DECISION_TIME, key: "number:3" })
    const before = folded(db)

    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

    expect(before?.lines.map((each) => each.text)).toEqual([REPLACED_LINE, LATEST_LINE])
    expect(readEntity(db, TOPIC)).toBeUndefined()
    expect(topicRecord(db, TOPIC)).toBeUndefined()
  })

  test("gives none once the latest decision's message was edited and cut again, before its claims are read from the edit", async () => {
    const bench = await decidedWorld()
    const edit = message(
      "m-decision",
      { ...DECISION_SAYS, text: `Agreed. ${THREE}. Backoff stays.` },
      { occurredAt: "2026-10-28T15:00:00.000Z" }
    )
    append(bench, [edit])
    await deriveQueued(bench)
    const [read] = bench.db.all<{ eventSeq: number }>("SELECT event_seq AS eventSeq FROM claim WHERE object_id = ?", DECISION.objectId)

    expect(read?.eventSeq).not.toBe(readHead(bench.db, refOf(DECISION))?.latestSeq)
    expect(versionChunks(bench.db, { ...refOf(DECISION), eventSeq: read?.eventSeq ?? 0 })).toEqual([])
    expect(chunksOf(bench.db, "thread:m-root")[0]?.text).toContain(THREE)
    expect(topicRecord(bench.db, TOPIC)).toBeUndefined()
  })

  test.each<[string, SourceEvent]>([
    ["the replaced decision's document went out of sight", removal("absent", DESIGN, AFTER)],
    [
      "the replaced decision's document was edited",
      document(
        "d-design",
        { title: "Billing migration design", createdAt: STATED, text: "# Goal\n\nThe cap is decided.\n" },
        { occurredAt: AFTER }
      )
    ],
    ["a message that took up the latest decision went out of sight", removal("absent", NOTED, AFTER)]
  ])("gives none once %s and was cut again, while its claims wait to be read again", async (_what, event) => {
    const bench = await decidedWorld()
    const before = topicRecord(bench.db, TOPIC)

    append(bench, [event])
    await deriveQueued(bench)

    expect(before?.lines.map((each) => each.text)).toEqual([REPLACED_LINE, LATEST_LINE])
    expect(bench.db.all("SELECT object_id AS objectId FROM claim WHERE subject_id = ?", TOPIC)).toContainEqual({ objectId: event.objectId })
    expect(chunksOf(bench.db, "thread:m-root")[0]?.text).toContain(THREE)
    expect(topicRecord(bench.db, TOPIC)).toBeUndefined()
  })

  test("gives none where the latest decision's words run across two chunks of its version, neither of which holds them whole", async () => {
    // Sentences of 30 characters fill the room a chunk has but for the decision's first sentence: the chunker cuts after it.
    const filler = "The ledger keeps every write. ".repeat(52)
    const words = "Retries are capped at 3. Backoff starts at 30 seconds"
    const plan = document("d-plan", { createdAt: DECISION_TIME, text: `${filler}${words}, then doubles each time.` })
    const { db } = await benchOf([plan])
    const claim = decide(db, refOf(plan), words, { at: DECISION_TIME, key: "sentence:retries-and-backoff" })
    const chunks = versionChunks(db, { ...refOf(plan), eventSeq: claim.eventSeq })

    const record = folded(db)

    expect(chunks).toHaveLength(2)
    expect(chunks.map((chunk) => chunk.text.includes(words))).toEqual([false, false])
    expect(chunks.map((chunk) => chunk.text.includes("Retries are capped at 3.") || chunk.text.includes("Backoff starts"))).toEqual([
      true,
      true
    ])
    expect(record).toBeUndefined()
  })

  test("gives none where the chunk it would be cited as holds another object whose live version is newer than the one cut", async () => {
    const bench = await decidedWorld()
    const before = topicRecord(bench.db, TOPIC)
    append(bench, [
      message(
        "m-root",
        { ...ROOT_SAYS, text: "Webhook retries: the design doc caps them at 5." },
        { occurredAt: "2026-10-28T15:00:00.000Z" }
      )
    ])
    const [thread] = chunksOf(bench.db, "thread:m-root")

    expect(before?.chunk).toEqual(thread)
    expect(thread?.spans.map((span) => span.eventSeq)).not.toContain(readHead(bench.db, refOf(ROOT))?.latestSeq)
    expect(topicRecord(bench.db, TOPIC)).toBeUndefined()
  })

  test.each([
    ["a private channel", "private"],
    ["a direct message", "dm"]
  ] as const)("is labelled as the narrowest of its objects: %s for a replaced decision read from one", async (_where, visibility) => {
    const replaced = message(
      "m-before",
      { containerId: "C-leads", containerName: "leads", createdAt: STATED, text: `${FIVE}, for now.` },
      { visibility }
    )
    const { db } = await benchOf([replaced, ROOT, DECISION])
    decide(db, refOf(replaced), FIVE, { at: STATED, key: "number:5" })
    decide(db, refOf(DECISION), THREE, { at: DECISION_TIME, key: "number:3" })

    const record = folded(db)

    expect(record?.chunk.visibility).toBe("public")
    expect(record?.lines.map((each) => each.text)).toEqual([
      "decision (slack), written 2026-10-05, replaced on 2026-10-28: Webhook retries are capped at 5",
      LATEST_LINE
    ])
    expect(record?.objects).toEqual([refOf(replaced), refOf(DECISION)])
    expect(record?.visibility).toBe(visibility)
  })
})
