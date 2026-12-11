import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { extractUnit, type ExtractSeams } from "../../src/ingest/extract"
import type { ExtractedStatement } from "../../src/ingest/extractPrompt"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { VERDICT_ROLE } from "../../src/ingest/verdictPrompt"
import { eraseReadings, eraseTimelineOf } from "../../src/ledger/erasure"
import { ensureEntity, recomputeKey, replaceObjectClaims, replaceReadingClaims, type ObjectClaim } from "../../src/ledger/facts"
import { episodeIdOf, topicIdOf } from "../../src/ledger/ids"
import { servingModel } from "../../src/models/config"
import { seededRandom } from "../../src/platform/random"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { resolveName, type AliasTarget } from "../../src/store/aliases"
import { readBackupState } from "../../src/store/backupState"
import { insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db, SqlValue } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import { readHead, type ObjectRef } from "../../src/store/events"
import { deleteExtractionRuns, insertExtractionRun } from "../../src/store/extractionRuns"
import { FakeClock } from "../../src/testing/index"
import { append, at, connect, message as messageEvent, removal, START, type Bench } from "../ingest/support"
import { CATALOG, openModelBench, type ModelBench } from "../models/support"
import { insert, rowsOf } from "../store/migrations/support"
import { ACCOUNT, believedOf, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT, OWNER, said, type Said } from "./support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** A question that came up in the chat: a subject of no account. */
const TOPIC = "topic-retries"
const DECISION: FactKey = { subjectId: TOPIC, predicate: "decision" }
/** When a deletion is received, after everything a test stored before it. */
const AFTER = "2026-12-01T00:00:00.000Z"
/** A document of the chat's account: an object that is itself something facts are about. */
const DOCUMENT: ObjectRef = { accountId: CHAT, source: "gdrive", objectId: "document:7" }
/** Another issue of the tracker, which a line of the chat can speak of. */
const OTHER_ISSUE = "entity-eng-102"
const OTHER_ISSUE_OBJECT: ObjectRef = { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }
const OTHER_OWNER: FactKey = { subjectId: OTHER_ISSUE, predicate: "owner" }
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"

/** A message of the chat: an object of its own, which a model reads claims from. */
function message(id: string): ObjectRef {
  return { accountId: CHAT, source: "slack", objectId: `message:${id}` }
}

/** What written text decided, about the topic unless another key is given. */
function decided(value: string, at: string, object: ObjectRef, key = DECISION): Said {
  return { value, at, tier: 2, kind: "text", key, object }
}

/** A claim as whoever read it from an object hands it on: what `said` makes of it, without the object. */
function read(claim: Said): ObjectClaim {
  const { accountId: _accountId, source: _source, objectId: _objectId, ...rest } = said(claim)
  return rest
}

/** Stores a topic, which is of no account. */
function topic(db: Db, id: string, label: string): void {
  insert(db, "entity", { id, type: "topic", label, created_at: CREATED })
}

/** The database with the chat's account beside the tracker's, and a topic that belongs to neither. */
function withTopic(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  topic(db, TOPIC, "What is the cap on retries?")
  return db
}

/** Stores a name of a target, which a model read from a claim when the claim's id is given. */
function name(db: Db, target: AliasTarget, id: string, alias: string, claimId: string | null = null): void {
  insert(db, "alias", {
    target_kind: target,
    target_id: id,
    alias,
    alias_norm: alias.toLowerCase(),
    kind: "phrase",
    origin: claimId === null ? "code" : "llm",
    claim_id: claimId
  })
}

/** Every stored name, in the order of the names. */
function names(db: Db): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)
}

/** How many rows a table holds, or as many of them as the condition written after its name picks. */
function count(db: Db, rows: string, ...params: SqlValue[]): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`, ...params)?.total ?? -1
}

/** How many names hold these letters in a row, as the index of name parts finds them. */
function found(db: Db, letters: string): number {
  return count(db, "alias_tri WHERE alias_tri MATCH ?", `"${letters}"`)
}

/** How many rows the timeline holds of each kind: facts, claims, the links between them, and names. */
function held(db: Db): number[] {
  return ["fact", "claim", "fact_claim", "alias"].map((table) => count(db, table))
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** The database of `withTopic` with the second issue in it. */
function withOtherIssue(): Db {
  const db = withTopic()
  insert(db, "entity", {
    id: OTHER_ISSUE,
    type: "issue",
    account_id: ACCOUNT,
    source: "linear",
    object_id: OTHER_ISSUE_OBJECT.objectId,
    label: "ENG-102",
    created_at: CREATED
  })
  return db
}

/** Stores the note of one reading of a thread of the chat by a model, with every object the model was sent. */
function reading(db: Db, derivationId: string, sent: readonly ObjectRef[], thread = "thread:A"): void {
  insertExtractionRun(
    db,
    {
      derivationId,
      accountId: CHAT,
      source: "slack",
      unitKey: thread,
      model: "made-up-model",
      promptVersion: "made-up-1",
      proposed: 1,
      kept: 1,
      at: RECORDED
    },
    sent
  )
}

/** A claim one reading gave. */
function readIn(derivationId: string, claim: Said): NewClaim {
  return { ...said(claim), derivationId }
}

/** Every reading whose note is stored, with each object it was sent, as "derivation object", in that order. */
function readings(db: Db): string[] {
  return db
    .all<{ row: string }>(
      `SELECT r.derivation_id || ' ' || o.object_id AS row FROM extraction_run r JOIN extraction_object o USING (derivation_id)
       ORDER BY r.derivation_id, o.object_id`
    )
    .map(({ row }) => row)
}

/** Every key an object is named as having spoken of, as "subject predicate". */
function keysNamed(db: Db, { accountId, source, objectId }: ObjectRef): string[] {
  return db
    .all<{ key: string }>(
      `SELECT subject_id || ' ' || predicate AS key FROM object_key WHERE account_id = ? AND source = ? AND object_id = ?
       ORDER BY subject_id, predicate`,
      accountId,
      source,
      objectId
    )
    .map(({ key }) => key)
}

describe("eraseTimelineOf", () => {
  test("after a deletion the earlier value stands open again, no row holds the deleted value or the moment it was said, and no link is left", () => {
    const db = timelineDatabase()
    // The issue's own record says Maya had it from the start, and a comment on the tracker that Theo took it over.
    const comment: ObjectRef = { ...ISSUE_OBJECT, objectId: "comment:c-7" }
    const takeover = said({ value: "theo", at: CHANGED, object: comment })
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, takeover)
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")

    expect(eraseTimelineOf(db, comment, "2026-10-11T00:00:00.000Z")).toEqual([ISSUE])

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open)")
    expect(count(db, "fact WHERE value_key = 'theo'")).toBe(0)
    expect(count(db, "fact WHERE valid_to = ?", CHANGED)).toBe(0)
    expect(count(db, "fact_claim WHERE claim_id = ?", takeover.id)).toBe(0)
    expect(count(db, "claim WHERE value_key = 'theo'")).toBe(0)
  })

  test("the same where a later change had closed the deleted value's stretch: no version holds it or its moment, believed or not, and the issue's other key is as it was", () => {
    const db = timelineDatabase()
    const comment: ObjectRef = { ...ISSUE_OBJECT, objectId: "comment:c-7" }
    const takeover = said({ value: "theo", at: CHANGED, object: comment })
    const status: FactKey = { subjectId: ISSUE, predicate: "status" }
    insertClaim(db, said({ value: "maya", at: CREATED }))
    recomputeKey(db, OWNER, "2026-10-01T09:31:00.000Z")
    insertClaim(db, takeover)
    recomputeKey(db, OWNER, RECORDED)
    // Sam takes over ten days later. Folded as each change came in, the key holds a version of Theo's stretch that is believed no longer.
    insertClaim(db, said({ value: "sam", at: "2026-10-20T08:00:00.000Z", ordinal: 1 }))
    recomputeKey(db, OWNER, "2026-10-20T08:01:00.000Z")
    insertClaim(db, said({ value: "state-2", at: CREATED, key: status, kind: "category", text: "In Review", category: "started" }))
    recomputeKey(db, status, RECORDED)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-20T08:00) sam[10-20T08:00,open)")
    expect(count(db, "fact WHERE retracted_at IS NOT NULL AND value_key = 'theo'")).toBe(1)
    const statusBefore = db.all("SELECT * FROM fact WHERE predicate = 'status'")

    expect(eraseTimelineOf(db, comment, AFTER)).toEqual([ISSUE])

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-20T08:00) sam[10-20T08:00,open)")
    expect(count(db, "fact WHERE value_key = 'theo' OR value_text = 'theo'")).toBe(0)
    expect(count(db, "fact WHERE valid_from = ?1 OR valid_to = ?1", CHANGED)).toBe(0)
    expect(count(db, "fact_claim WHERE claim_id = ?", takeover.id)).toBe(0)
    expect(count(db, "claim WHERE id = ?", takeover.id)).toBe(0)
    // Every version of the key was written again from the claims that are left, and none of them is retracted.
    expect(db.all("SELECT DISTINCT recorded_at AS recorded, retracted_at AS retracted FROM fact WHERE predicate = 'owner'")).toEqual([
      { recorded: AFTER, retracted: null }
    ])
    expect(statusBefore).toHaveLength(1)
    expect(db.all("SELECT * FROM fact WHERE predicate = 'status'")).toEqual(statusBefore)
  })

  test("two values at one instant, the one that stood erased: no row holds it, nor the hash that names its stretch", () => {
    const db = withTopic()
    const instant = "2026-11-02T05:00:00.000Z"
    insertClaim(db, said(decided("5", "2026-10-05T14:00:00.000Z", message("A"))))
    insertClaim(db, said(decided("3", instant, message("B"))))
    insertClaim(db, said(decided("4", instant, message("C"))))
    recomputeKey(db, DECISION, "2026-11-02T10:00:00.000Z")
    // Of two words as strong as each other at one instant, the fold lets the one whose claim has the later id stand.
    const stood =
      db.get<{ value: string }>("SELECT value_key AS value FROM fact WHERE retracted_at IS NULL AND valid_to IS NULL")?.value ?? ""
    expect(["3", "4"]).toContain(stood)
    const other = stood === "3" ? "4" : "3"
    const hash = episodeIdOf(DECISION, stood, instant)
    // The five's stretch names the one that ended it by that hash, and rests on no claim of the message that is to go.
    expect(count(db, "fact WHERE closed_by = ?", hash)).toBe(1)

    expect(eraseTimelineOf(db, message(stood === "3" ? "B" : "C"), AFTER)).toEqual([TOPIC])

    expect(count(db, "fact WHERE closed_by = ?1 OR episode_id = ?1 OR value_key = ?2 OR value_text = ?2", hash, stood)).toBe(0)
    expect(believedOf(db, DECISION)).toBe(`5[10-05T14:00,11-02T05:00) ${other}[11-02T05:00,open)`)
  })

  test("a later written decision erased: no row holds its value or the time it gave, the spoken one's disputed stretch among them", () => {
    const db = withTopic()
    const stated = "2026-12-01T05:00:00.000Z"
    // Between the two written decisions somebody says four in a meeting: speech disputes the five until the three begins.
    const line: ObjectRef = { accountId: "meetings", source: "meeting", objectId: "transcript_segment:meeting-1/4" }
    insertAccount(db, { id: "meetings", source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: CREATED })
    insertClaim(db, said(decided("5", "2026-10-05T14:00:00.000Z", message("A"))))
    insertClaim(db, said(decided("3", stated, message("B"))))
    insertClaim(db, said({ value: "4", at: "2026-11-04T15:00:00.000Z", tier: 3, kind: "text", key: DECISION, object: line }))
    recomputeKey(db, DECISION, "2026-11-20T00:00:00.000Z")
    expect(believedOf(db, DECISION)).toBe("5[10-05T14:00,12-01T05:00) 4[11-04T15:00,12-01T05:00):disputed 3[12-01T05:00,open)")

    expect(eraseTimelineOf(db, message("B"), "2026-11-21T00:00:00.000Z")).toEqual([TOPIC])

    expect(count(db, "fact WHERE valid_from = ?1 OR valid_to = ?1 OR value_key = '3'", stated)).toBe(0)
    expect(believedOf(db, DECISION)).toBe("5[10-05T14:00,open) 4[11-04T15:00,open):proposed")
  })

  test("a deleted document: no fact, claim, entity, name or link is left and no part of its title is found, also of what another object said of it", () => {
    const db = withTopic()
    const id = ensureEntity(db, { ...DOCUMENT, type: "document", label: "Webhook retry policy (draft)" }, CREATED)
    const status: FactKey = { subjectId: id, predicate: "status" }
    name(db, "entity", id, "Webhook retry policy (draft)")
    insertClaim(db, said({ value: "draft", at: "2026-10-05T14:00:00.000Z", kind: "category", key: status, object: DOCUMENT }))
    // A message says the document is done, and a model read a name of the topic from that sentence.
    const told = said({ value: "done", at: "2026-10-06T14:00:00.000Z", tier: 2, kind: "category", key: status, object: message("9") })
    insertClaim(db, told)
    name(db, "entity", TOPIC, "the retry draft", told.id)
    recomputeKey(db, status, "2026-10-06T14:01:00.000Z")
    expect(held(db)).toEqual([2, 2, 2, 2])
    expect([found(db, "webhook"), found(db, "retry draft")]).toEqual([1, 1])

    expect(eraseTimelineOf(db, DOCUMENT, AFTER)).toEqual([id])

    expect(held(db)).toEqual([0, 0, 0, 0])
    expect([found(db, "webhook"), found(db, "retry draft")]).toEqual([0, 0])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
    // The issue and the topic, which the document never spoke of, are as they were.
    expect(db.all("SELECT id FROM entity ORDER BY id")).toEqual([{ id: ISSUE }, { id: TOPIC }])
  })

  test("what the object said of another subject is folded again, and what it said of itself goes with its entity unfolded", () => {
    const db = withTopic()
    const id = ensureEntity(db, { ...DOCUMENT, type: "document", label: "Retry policy" }, CREATED)
    const status: FactKey = { subjectId: id, predicate: "status" }
    insertClaim(db, said({ value: "draft", at: CREATED, kind: "category", key: status, object: DOCUMENT }))
    insertClaim(db, said(decided("5", "2026-10-05T14:00:00.000Z", DOCUMENT)))
    insertClaim(db, said(decided("3", "2026-11-02T05:00:00.000Z", message("B"))))
    recomputeKey(db, status, RECORDED)
    recomputeKey(db, DECISION, RECORDED)
    expect(believedOf(db, DECISION)).toBe("5[10-05T14:00,11-02T05:00) 3[11-02T05:00,open)")

    // A hash is written in digits and in letters up to f, so the document's id comes before the topic's.
    expect(eraseTimelineOf(db, DOCUMENT, AFTER)).toEqual([id, TOPIC])

    expect(believedOf(db, DECISION)).toBe("3[11-02T05:00,open)")
    expect(count(db, "fact WHERE subject_id = ?", id)).toBe(0)
    expect(count(db, "fact WHERE value_key = '5'")).toBe(0)
  })

  test("a topic that nothing speaks of any more goes with its names, and one that another message still speaks of stays", () => {
    const db = withTopic()
    const reviewer: FactKey = { subjectId: "topic-other", predicate: "decision" }
    topic(db, "topic-other", "Who reviews?")
    name(db, "entity", TOPIC, "retry cap")
    name(db, "entity", "topic-other", "review duty")
    // The first message decides both questions, and a second one the second question again.
    insertClaim(db, said(decided("5", CREATED, message("A"))))
    insertClaim(db, said(decided("maya", CREATED, message("A"), reviewer)))
    insertClaim(db, said(decided("theo", CHANGED, message("B"), reviewer)))
    recomputeKey(db, DECISION, RECORDED)
    recomputeKey(db, reviewer, RECORDED)

    expect(eraseTimelineOf(db, message("A"), AFTER)).toEqual(["topic-other", TOPIC])

    expect(db.all("SELECT id FROM entity WHERE type = 'topic'")).toEqual([{ id: "topic-other" }])
    expect(believedOf(db, reviewer)).toBe("theo[10-10T10:05,open)")
    expect(names(db)).toEqual(["review duty"])
    expect(found(db, "retry cap")).toBe(0)
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("a topic goes with its names too when the object that was the last to speak of it is itself an entity", () => {
    const db = withTopic()
    name(db, "entity", TOPIC, "retry cap")
    // Only the issue decided the question: once its claims are gone, nothing speaks of the topic.
    insertClaim(db, said(decided("5", CREATED, ISSUE_OBJECT)))
    recomputeKey(db, DECISION, RECORDED)
    expect([count(db, "entity"), count(db, "alias"), found(db, "retry cap")]).toEqual([2, 1, 1])

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE, TOPIC])

    expect([count(db, "entity"), count(db, "alias"), found(db, "retry cap")]).toEqual([0, 0, 0])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("takes the names a model proposed from the object's claims, and leaves a name read from another object's", () => {
    const db = withTopic()
    const first = said(decided("5", CREATED, message("A")))
    const second = said(decided("3", CHANGED, message("B")))
    insertClaim(db, first)
    insertClaim(db, second)
    name(db, "entity", ISSUE, "the billing move", first.id)
    name(db, "entity", ISSUE, "the ledger work", second.id)
    recomputeKey(db, DECISION, RECORDED)

    eraseTimelineOf(db, message("A"), AFTER)

    expect(names(db)).toEqual(["the ledger work"])
    expect(count(db, "alias WHERE claim_id = ?", first.id)).toBe(0)
  })

  test("leaves an object of the same id under another source or in another account whole: its claims, its entity and the names read from it", () => {
    const db = withTopic()
    insertAccount(db, {
      id: "acct-side",
      source: "slack",
      label: "Another made-up chat",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    // Two messages called as the deleted one is, in a second chat and under another source: each decides the topic, has
    // given it a name, and is something facts can be about.
    const namesakes: [object: ObjectRef, value: string, at: string][] = [
      [{ ...message("A"), accountId: "acct-side" }, "3", CHANGED],
      [{ ...message("A"), source: "teams" }, "4", "2026-11-02T05:00:00.000Z"]
    ]
    insertClaim(db, said(decided("5", CREATED, message("A"))))
    for (const [object, value, at] of namesakes) {
      const claim = said(decided(value, at, object))
      insertClaim(db, claim)
      name(db, "entity", TOPIC, `read where it says ${value}`, claim.id)
      ensureEntity(db, { ...object, type: "document", label: `The one that says ${value}` }, CREATED)
    }
    recomputeKey(db, DECISION, RECORDED)
    expect(believedOf(db, DECISION)).toBe("5[10-01T09:30,10-10T10:05) 3[10-10T10:05,11-02T05:00) 4[11-02T05:00,open)")

    expect(eraseTimelineOf(db, message("A"), AFTER)).toEqual([TOPIC])

    expect(believedOf(db, DECISION)).toBe("3[10-10T10:05,11-02T05:00) 4[11-02T05:00,open)")
    expect(count(db, "claim")).toBe(2)
    expect(names(db)).toEqual(["read where it says 3", "read where it says 4"])
    expect(db.all("SELECT label FROM entity WHERE type = 'document' ORDER BY label")).toEqual([
      { label: "The one that says 3" },
      { label: "The one that says 4" }
    ])
  })

  test("an entity of a source's object stays when nothing speaks of it any more: only a topic is made of what was said of it", () => {
    const db = withTopic()
    insertClaim(db, said({ value: "ines", at: CHANGED, tier: 2, object: message("9") }))
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("ines[10-10T10:05,open):proposed")

    expect(eraseTimelineOf(db, message("9"), AFTER)).toEqual([ISSUE])

    expect(db.all("SELECT id FROM entity ORDER BY id")).toEqual([{ id: ISSUE }, { id: TOPIC }])
    expect(count(db, "fact")).toBe(0)
  })

  test("names the subjects in the order of their ids, the object's own entity among them, each once", () => {
    const db = withTopic()
    // The issue says nothing of itself here, and two things of the topic, whose id comes after its own.
    insertClaim(db, said(decided("5", CREATED, ISSUE_OBJECT)))
    insertClaim(db, said({ value: "maya", at: CHANGED, key: { subjectId: TOPIC, predicate: "owner" }, ordinal: 1 }))
    recomputeKey(db, DECISION, RECORDED)

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE, TOPIC])
  })

  test("writes no version of what the object said of itself only to delete it with its entity", () => {
    const db = withTopic()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "ines", at: CHANGED, tier: 2, object: message("9") }))
    recomputeKey(db, OWNER, RECORDED)
    // From here on the table refuses every new version: folded again, the owner's key would store what the message proposed.
    db.exec("CREATE TRIGGER refuse_new_facts BEFORE INSERT ON fact BEGIN SELECT RAISE(ABORT, 'no version may be written'); END")

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE])

    expect(count(db, "fact")).toBe(0)
  })

  test("gives nothing and writes nothing for an object the timeline holds nothing of", () => {
    const db = withTopic()
    insertClaim(db, said(decided("5", CREATED, message("A"))))
    recomputeKey(db, DECISION, RECORDED)
    const written = changes(db)

    expect(eraseTimelineOf(db, message("never read"), AFTER)).toEqual([])

    expect(changes(db) - written).toBe(0)
  })

  test("an entity with no claim and no fact yet goes with its names all the same", () => {
    const db = timelineDatabase()
    name(db, "entity", ISSUE, "ENG-101")
    expect(found(db, "eng")).toBe(1)

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE])

    expect([count(db, "entity"), count(db, "alias"), found(db, "eng")]).toEqual([0, 0, 0])
  })

  test("the deleted issue takes what a message in another account said of it, and the names read from that", () => {
    const db = withTopic()
    const proposal = said({ value: "ines", at: CHANGED, tier: 2, object: message("9") })
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, proposal)
    name(db, "entity", TOPIC, "ines takes it", proposal.id)
    recomputeKey(db, OWNER, RECORDED)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open) ines[10-10T10:05,open):proposed")

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE])

    expect(held(db)).toEqual([0, 0, 0, 0])
  })

  test("the key of a subject whose account is on its way out is emptied and not folded again", () => {
    const db = withTopic()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "ines", at: CHANGED, tier: 2, object: message("9") }))
    recomputeKey(db, OWNER, RECORDED)
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(eraseTimelineOf(db, message("9"), AFTER)).toEqual([ISSUE])

    expect(count(db, "fact")).toBe(0)
    // The tracker's own claim waits for the step of the removal that takes the issue.
    expect(db.all("SELECT object_id FROM claim")).toEqual([{ object_id: "issue:ENG-101" }])
  })

  test("deletes every version of a key under a name the table no longer has and folds it no more, and folds the object's other keys again", () => {
    const db = withTopic()
    const reviewer: FactKey = { subjectId: TOPIC, predicate: "reviewer" }
    insertClaim(db, said(decided("5", CREATED, message("A"))))
    insertClaim(db, said(decided("3", CHANGED, message("B"))))
    insertClaim(db, said(decided("maya", CREATED, message("B"), reviewer)))
    insertClaim(db, said(decided("theo", CHANGED, message("C"), reviewer)))
    recomputeKey(db, DECISION, RECORDED)
    // A version the key was given while its name was in the table.
    insert(db, "fact", {
      episode_id: "reviewer-maya",
      subject_id: TOPIC,
      predicate: "reviewer",
      single: 1,
      value_kind: "text",
      value_key: "maya",
      value_text: "maya",
      valid_from: CREATED,
      status: "asserted",
      tier: 2,
      recorded_at: CREATED
    })
    expect(believedOf(db, DECISION)).toBe("5[10-01T09:30,10-10T10:05) 3[10-10T10:05,open)")

    expect(eraseTimelineOf(db, message("B"), AFTER)).toEqual([TOPIC])

    expect(count(db, "claim WHERE object_id = ?", message("B").objectId)).toBe(0)
    expect(count(db, "fact WHERE predicate = 'reviewer'")).toBe(0)
    expect(believedOf(db, DECISION)).toBe("5[10-01T09:30,open)")
    expect(db.all("SELECT DISTINCT recorded_at AS recorded FROM fact")).toEqual([{ recorded: AFTER }])
    // Another message's claim under that name is no word of the deleted one: it waits for the migration that takes the name.
    expect(db.all("SELECT object_id AS objectId FROM claim WHERE predicate = 'reviewer'")).toEqual([{ objectId: message("C").objectId }])
  })

  test("stores nothing of what it did when a statement of it fails", () => {
    const db = withTopic()
    const decision = said(decided("5", CREATED, message("A")))
    insertClaim(db, decision)
    name(db, "entity", TOPIC, "the cap", decision.id)
    insertClaim(db, said(decided("x", CREATED, message("A"), { subjectId: TOPIC, predicate: "reviewer" })))
    recomputeKey(db, DECISION, RECORDED)
    // The table refuses to give up a version, which it is asked to once the names and the claims of the message are gone.
    db.exec("CREATE TRIGGER refuse_fact BEFORE DELETE ON fact BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(() => eraseTimelineOf(db, message("A"), AFTER)).toThrow("refused by the test")

    expect(count(db, "claim")).toBe(2)
    expect(names(db)).toEqual(["the cap"])
    expect(believedOf(db, DECISION)).toBe("5[10-01T09:30,open)")
    db.exec("DROP TRIGGER refuse_fact")
  })
})

describe("eraseTimelineOf, for an object that was read again since", () => {
  test("reaches every key the object ever spoke of: no version, believed or not, holds what it said before it was last read, and no key of it stays named", () => {
    const db = withTopic()
    const stated = "2026-11-02T05:00:00.000Z"
    replaceObjectClaims(db, message("A"), [read(decided("5", "2026-10-05T14:00:00.000Z", message("A")))], RECORDED)
    replaceObjectClaims(db, message("B"), [read(decided("3", stated, message("B")))], "2026-11-02T05:01:00.000Z")
    // The second message is read again and decides nothing any more: it was edited, or it went out of sight.
    replaceObjectClaims(db, message("B"), [], "2026-11-03T00:00:00.000Z")
    // The second holds the value the message gave, and the third the time it stated.
    const retracted = db.all(
      "SELECT value_key AS value, valid_to AS until, retract_reason AS reason FROM fact WHERE retracted_at IS NOT NULL ORDER BY id"
    )

    expect(eraseTimelineOf(db, message("B"), AFTER)).toEqual([TOPIC])

    expect(retracted).toEqual([
      { value: "5", until: null, reason: "closed" },
      { value: "3", until: null, reason: "gone" },
      { value: "5", until: stated, reason: "rebounded" }
    ])
    expect(believedOf(db, DECISION)).toBe("5[10-05T14:00,open)")
    expect(count(db, "fact WHERE value_key = '3' OR value_text = '3' OR valid_from = ?1 OR valid_to = ?1", stated)).toBe(0)
    expect(db.all("SELECT DISTINCT recorded_at AS recorded, retracted_at AS retracted FROM fact")).toEqual([
      { recorded: AFTER, retracted: null }
    ])
    expect(keysNamed(db, message("B"))).toEqual([])
    expect(keysNamed(db, message("A"))).toEqual([`${TOPIC} decision`])
  })
})

describe("eraseTimelineOf, for an object a reading was sent", () => {
  test("a deleted line of a thread takes what the thread's reading gave from its other lines, and the reading's note, and leaves another thread's reading", () => {
    const db = withTopic()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, readIn("reading-1", { value: "ines", at: CHANGED, tier: 2, object: message("A") }))
    insertClaim(db, readIn("reading-1", decided("3", "2026-11-02T05:00:00.000Z", message("B"))))
    insertClaim(db, readIn("reading-2", decided("5", "2026-10-05T14:00:00.000Z", message("C"))))
    reading(db, "reading-1", [message("A"), message("B"), ISSUE_OBJECT])
    reading(db, "reading-2", [message("C")], "thread:C")
    recomputeKey(db, OWNER, RECORDED)
    recomputeKey(db, DECISION, RECORDED)
    const before = [believedOf(db, OWNER), believedOf(db, DECISION)]

    expect(eraseTimelineOf(db, message("B"), AFTER)).toEqual([ISSUE, TOPIC])

    expect(before).toEqual(["maya[10-01T09:30,open) ines[10-10T10:05,open):proposed", "5[10-05T14:00,11-02T05:00) 3[11-02T05:00,open)"])
    expect([believedOf(db, OWNER), believedOf(db, DECISION)]).toEqual(["maya[10-01T09:30,open)", "5[10-05T14:00,open)"])
    expect(count(db, "fact WHERE value_key IN ('ines', '3')")).toBe(0)
    expect(db.all("SELECT object_id AS objectId FROM claim WHERE derivation_id = 'reading-1'")).toEqual([])
    expect(readings(db)).toEqual(["reading-2 message:C"])
    // The line that is left keeps the keys it spoke of named: a deletion of it later has to find them again.
    expect([keysNamed(db, message("A")), keysNamed(db, message("B"))]).toEqual([[`${ISSUE} owner`], []])
  })

  test("a deleted known item takes the claims of a thread that was told of it about another item, with every version of that key, and the reading's note", () => {
    const db = withOtherIssue()
    insertClaim(db, said({ value: "maya", at: CREATED, key: OTHER_OWNER, object: OTHER_ISSUE_OBJECT }))
    // The thread was told of ENG-101, and a line of it says who has ENG-102.
    insertClaim(db, readIn("reading-1", { value: "ines", at: CHANGED, tier: 2, key: OTHER_OWNER, object: message("A") }))
    reading(db, "reading-1", [message("A"), ISSUE_OBJECT])
    recomputeKey(db, OTHER_OWNER, RECORDED)
    // The tracker hands ENG-102 to Sam later, and the version of the proposal that was believed then is believed no longer.
    insertClaim(db, said({ value: "sam", at: "2026-10-20T08:00:00.000Z", key: OTHER_OWNER, object: OTHER_ISSUE_OBJECT, ordinal: 1 }))
    recomputeKey(db, OTHER_OWNER, "2026-10-20T08:01:00.000Z")
    const retracted = count(db, "fact WHERE value_key = 'ines' AND retracted_at IS NOT NULL")

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE, OTHER_ISSUE])

    expect(retracted).toBe(1)
    expect(believedOf(db, OTHER_OWNER)).toBe("maya[10-01T09:30,10-20T08:00) sam[10-20T08:00,open)")
    expect(count(db, "fact WHERE value_key = 'ines' OR valid_from = ?1 OR valid_to = ?1", CHANGED)).toBe(0)
    expect(db.all("SELECT DISTINCT recorded_at AS recorded, retracted_at AS retracted FROM fact")).toEqual([
      { recorded: AFTER, retracted: null }
    ])
    expect([count(db, "claim WHERE derivation_id = 'reading-1'"), count(db, "extraction_run"), count(db, "extraction_object")]).toEqual([
      0, 0, 0
    ])
  })

  test("deleting an item a reading was sent takes a name read from another line's claim of that reading, and leaves one read from another reading's", () => {
    const db = withTopic()
    const fromA = readIn("reading-1", decided("5", CREATED, message("A")))
    const fromC = readIn("reading-2", decided("3", CHANGED, message("C")))
    insertClaim(db, fromA)
    insertClaim(db, fromC)
    name(db, "entity", TOPIC, "the retry cap", fromA.id)
    name(db, "entity", TOPIC, "the retry limit", fromC.id)
    reading(db, "reading-1", [message("A"), ISSUE_OBJECT])
    reading(db, "reading-2", [message("C")], "thread:C")
    recomputeKey(db, DECISION, RECORDED)
    const before = resolveName(db, "the retry cap")

    expect(eraseTimelineOf(db, ISSUE_OBJECT, AFTER)).toEqual([ISSUE, TOPIC])

    expect(before).toEqual([{ kind: "entity", entityId: TOPIC, type: "topic" }])
    expect(resolveName(db, "the retry cap")).toEqual([])
    expect(resolveName(db, "the retry limit")).toEqual([{ kind: "entity", entityId: TOPIC, type: "topic" }])
    expect(names(db)).toEqual(["the retry limit"])
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("a topic only a deleted reading spoke of goes with its names, and one that another line still speaks of stays", () => {
    const db = withTopic()
    const reviewer: FactKey = { subjectId: "topic-other", predicate: "decision" }
    topic(db, "topic-other", "Who reviews?")
    name(db, "entity", "topic-other", "review duty")
    name(db, "entity", TOPIC, "retry cap")
    insertClaim(db, readIn("reading-1", decided("maya", CREATED, message("A"), reviewer)))
    insertClaim(db, readIn("reading-1", decided("5", CREATED, message("A"))))
    insertClaim(db, said(decided("3", CHANGED, message("C"))))
    reading(db, "reading-1", [message("A"), message("B")])
    recomputeKey(db, reviewer, RECORDED)
    recomputeKey(db, DECISION, RECORDED)

    expect(eraseTimelineOf(db, message("B"), AFTER)).toEqual(["topic-other", TOPIC])

    expect(db.all("SELECT id FROM entity WHERE type = 'topic'")).toEqual([{ id: TOPIC }])
    expect([names(db), found(db, "review duty"), count(db, "fact WHERE subject_id = 'topic-other'")]).toEqual([["retry cap"], 0, 0])
    expect(believedOf(db, DECISION)).toBe("3[10-10T10:05,open)")
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
  })

  test("after a re-read that dropped a line's claim, deleting another line the replaced reading was sent leaves that claim's retracted versions, which hold only words of the claim's own line", () => {
    const db = withTopic()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    replaceReadingClaims(db, [], [readIn("reading-1", { value: "ines", at: CHANGED, tier: 2, object: message("A") })], RECORDED)
    reading(db, "reading-1", [message("A"), message("B")])
    // A is edited and the thread read again: the new reading states nothing, and takes the first one's place.
    replaceReadingClaims(db, ["reading-1"], [], "2026-10-11T00:00:00.000Z")
    deleteExtractionRuns(db, ["reading-1"])
    reading(db, "reading-2", [message("A"), message("B")])
    const kept = count(db, "fact WHERE value_key = 'ines' AND retracted_at IS NOT NULL")

    const ofTheLine = eraseTimelineOf(db, message("B"), AFTER)
    const left = count(db, "fact WHERE value_key = 'ines' AND retracted_at IS NOT NULL")
    const ofTheSpeaker = eraseTimelineOf(db, message("A"), AFTER)

    // What the replaced reading kept is reached through the keys its claim's own line spoke of, and no other.
    expect([kept, ofTheLine, left, readings(db)]).toEqual([1, [], 1, []])
    expect(ofTheSpeaker).toEqual([ISSUE])
    expect(count(db, "fact WHERE value_key = 'ines'")).toBe(0)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open)")
  })

  test("names the subjects it reached by the object's own claims, by its readings and by the keys their lines spoke of once each, in the order of their ids", () => {
    const db = withOtherIssue()
    // The deleted line decides the question; a line beside it in the reading decides it too and says who has ENG-101; and that
    // line said who has ENG-102 before the thread was last read. Another thread decides the question as well.
    insertClaim(db, readIn("reading-0", { value: "ines", at: CHANGED, tier: 2, key: OTHER_OWNER, object: message("A") }))
    recomputeKey(db, OTHER_OWNER, RECORDED)
    replaceReadingClaims(db, ["reading-0"], [], "2026-10-11T00:00:00.000Z")
    insertClaim(db, readIn("reading-1", decided("5", CREATED, message("B"))))
    insertClaim(db, readIn("reading-1", decided("3", CHANGED, message("A"))))
    insertClaim(db, readIn("reading-1", { value: "ines", at: CHANGED, tier: 2, object: message("A") }))
    insertClaim(db, said(decided("4", "2026-11-02T05:00:00.000Z", message("C"))))
    reading(db, "reading-1", [message("A"), message("B")])
    recomputeKey(db, DECISION, RECORDED)
    recomputeKey(db, OWNER, RECORDED)

    expect(eraseTimelineOf(db, message("B"), AFTER)).toEqual([ISSUE, OTHER_ISSUE, TOPIC])

    expect([keysNamed(db, message("A")), keysNamed(db, message("B"))]).toEqual([
      [`${ISSUE} owner`, `${OTHER_ISSUE} owner`, `${TOPIC} decision`],
      []
    ])
  })

  test("gives nothing and writes nothing for an object no reading was sent and that spoke of no key, beside a reading of others", () => {
    const db = withTopic()
    insertClaim(db, readIn("reading-1", decided("5", CREATED, message("A"))))
    reading(db, "reading-1", [message("A"), ISSUE_OBJECT])
    recomputeKey(db, DECISION, RECORDED)
    const written = changes(db)

    expect(eraseTimelineOf(db, message("never read"), AFTER)).toEqual([])

    expect(changes(db) - written).toBe(0)
  })

  test("stores nothing of what it did when the reading's note cannot go", () => {
    const db = withTopic()
    const fromA = readIn("reading-1", decided("5", CREATED, message("A")))
    insertClaim(db, fromA)
    name(db, "entity", TOPIC, "the cap", fromA.id)
    reading(db, "reading-1", [message("A"), message("B")])
    recomputeKey(db, DECISION, RECORDED)
    // The note goes after the names and the claims of the reading, and before any key is folded again.
    db.exec("CREATE TRIGGER refuse_reading BEFORE DELETE ON extraction_run BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(() => eraseTimelineOf(db, message("B"), AFTER)).toThrow("refused by the test")

    expect([count(db, "claim"), names(db), readings(db)]).toEqual([1, ["the cap"], ["reading-1 message:A", "reading-1 message:B"]])
    expect(believedOf(db, DECISION)).toBe("5[10-01T09:30,open)")
    db.exec("DROP TRIGGER refuse_reading")
  })
})

describe("eraseReadings", () => {
  test("erases the readings named whole: every claim they gave with the names read from it, every version of each key those claims or their lines ever spoke of, folded again, and their notes", () => {
    const db = withTopic()
    topic(db, "topic-other", "Who reviews?")
    const reviewer: FactKey = { subjectId: "topic-other", predicate: "decision" }
    // Line A decided who reviews in a reading the thread's last one replaced, which leaves that decision as history alone.
    insertClaim(db, readIn("reading-0", decided("maya", CREATED, message("A"), reviewer)))
    recomputeKey(db, reviewer, RECORDED)
    replaceReadingClaims(db, ["reading-0"], [], "2026-10-11T00:00:00.000Z")
    insertClaim(db, said({ value: "maya", at: CREATED }))
    const fromA = readIn("reading-1", decided("3", CHANGED, message("A")))
    const fromB = readIn("reading-1", { value: "ines", at: CHANGED, tier: 2, object: message("B") })
    const fromC = readIn("reading-2", decided("5", "2026-10-05T14:00:00.000Z", message("C")))
    for (const claim of [fromA, fromB, fromC]) insertClaim(db, claim)
    name(db, "entity", ISSUE, "ines takes it", fromB.id)
    name(db, "entity", TOPIC, "the retry limit", fromC.id)
    reading(db, "reading-1", [message("A"), message("B"), ISSUE_OBJECT])
    reading(db, "reading-2", [message("C")], "thread:C")
    recomputeKey(db, OWNER, RECORDED)
    recomputeKey(db, DECISION, RECORDED)
    const history = count(db, "fact WHERE subject_id = 'topic-other'")

    expect(eraseReadings(db, ["reading-1"], AFTER)).toEqual([ISSUE, "topic-other", TOPIC])

    expect(history).toBe(1)
    expect([believedOf(db, OWNER), believedOf(db, DECISION)]).toEqual(["maya[10-01T09:30,open)", "5[10-05T14:00,open)"])
    expect(count(db, "fact WHERE value_key IN ('ines', '3') OR subject_id = 'topic-other'")).toBe(0)
    expect(db.all("SELECT id FROM entity WHERE type = 'topic'")).toEqual([{ id: TOPIC }])
    expect(db.all("SELECT derivation_id AS derivationId FROM claim ORDER BY derivation_id")).toEqual([
      { derivationId: "derivation-1" },
      { derivationId: "reading-2" }
    ])
    expect(names(db)).toEqual(["the retry limit"])
    expect(readings(db)).toEqual(["reading-2 message:C"])
    // No object was deleted: each line keeps the keys it spoke of named.
    expect([keysNamed(db, message("A")), keysNamed(db, message("B"))]).toEqual([[`${TOPIC} decision`], [`${ISSUE} owner`]])
  })

  test("gives nothing and writes nothing for no reading, or for one whose note is not stored", () => {
    const db = withTopic()
    insertClaim(db, readIn("reading-1", decided("5", CREATED, message("A"))))
    reading(db, "reading-1", [message("A")])
    recomputeKey(db, DECISION, RECORDED)
    const written = changes(db)

    expect([eraseReadings(db, [], AFTER), eraseReadings(db, ["reading-never"], AFTER)]).toEqual([[], []])

    expect(changes(db) - written).toBe(0)
  })
})

// Two messages of the chat's launch channel an hour apart, each alone in its stretch of the channel, that decide the cap on retries.
const FIVE_TEXT = "Decision: cap webhook retries at 5."
const FIVE = "cap webhook retries at 5"
const SAYS_FIVE = messageEvent("m-five", { createdAt: at(30), text: FIVE_TEXT })
const THREE_TEXT = "Decision: cap webhook retries at 3."
const THREE = "cap webhook retries at 3"
const SAYS_THREE = messageEvent("m-three", { createdAt: at(90), text: THREE_TEXT })
// Two questions a model can read those decisions with, which share no word.
const CEILING = "Which ceiling bounds redelivery attempts?"
const TRIES = "How many times is a webhook retried?"

/** A model runner over scripted providers on a database of the test's own that holds the chat's account, and a reading's seams over it. */
interface ReadingBench extends Bench {
  models: ModelBench
  seams: ExtractSeams
}

function openReadingBench(): ReadingBench {
  const models = openModelBench({ clock: new FakeClock(START) })
  connect(models.db, CHAT)
  const bench: Bench = { db: models.db, clock: models.clock, random: seededRandom(1), logger: models.logger }
  const extractionModel = (): string | null => servingModel("extract", models.settings, models.secrets, CATALOG)?.model ?? null
  const verdictModel = (): string | null => servingModel(VERDICT_ROLE, models.settings, models.secrets, CATALOG)?.model ?? null
  return { ...bench, models, seams: { ...bench, models: models.runner, extractionModel, verdictModel } }
}

/**
 * Reads the stretch of the launch channel that opens so many minutes in, the model listing the decision its message writes, on the
 * question given; `again` reads a stretch read before in the state it is in, as a reading someone asked for does.
 */
async function readDecision(bench: ReadingBench, minutes: number, quote: string, question: string, again = false): Promise<void> {
  const statement: ExtractedStatement = {
    line: 1,
    quote,
    basis: "The message settles the cap.",
    speech_act: "decides",
    subject: "new",
    new_topic: question,
    predicate: "decision",
    value: quote,
    person: "",
    date_phrase: "",
    date_iso: "",
    since_phrase: "",
    since_iso: "",
    replaces: ""
  }
  bench.models.openai.extractReply([JSON.stringify({ claims: [statement] })])
  const unit = { accountId: CHAT, source: "slack", unitKey: `window:C-launch:${at(minutes)}` }
  expect(await extractUnit(bench.seams, unit, { budget: "unprompted", again })).toMatchObject({ outcome: "read", stored: 1 })
}

/** The topic a message's decision founds: made of where its quote stands in the message's newest stored version. */
function topicFoundedBy({ db }: Bench, event: SourceEvent, text: string, quote: string): string {
  const object: ObjectRef = { accountId: CHAT, source: event.source, objectId: event.objectId }
  const quoteStart = text.indexOf(quote)
  return topicIdOf({ ...object, eventSeq: readHead(db, object)?.latestSeq ?? -1, quoteStart, quoteEnd: quoteStart + quote.length })
}

/** The ids of what a name finds. */
function namedBy(db: Db, name: string): string[] {
  return resolveName(db, name).map((match) => (match.kind === "entity" ? match.entityId : match.principalId))
}

/** The words of a text, in lower case. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/\p{L}+/gu) ?? []
}

/** Where a word stands among what can hold a topic's names and label: each table whose rows hold it, and the index of name parts. */
function holding(db: Db, word: string): string[] {
  const tables = Object.entries(rowsOf(db, ["entity", "alias", "decision_question"]))
    .filter(([, rows]) => JSON.stringify(rows).toLowerCase().includes(word))
    .map(([table]) => table)
  return found(db, word) > 0 ? [...tables, "alias_tri"] : tables
}

describe("a deletion of a decision's message, and the topic it was filed on", () => {
  test("leaves the topic the question of the decision that is left as its label and name, and no word of the deleted one's question it lacks", async () => {
    const bench = openReadingBench()
    const { db } = bench
    append(bench, [SAYS_FIVE, SAYS_THREE], { accountId: CHAT })
    await readDecision(bench, 30, FIVE, CEILING)
    await readDecision(bench, 90, THREE, CEILING)
    // Read again, the later decision keeps its place on the topic, and goes by the question it is read with now.
    await readDecision(bench, 90, THREE, TRIES, true)
    const topic = topicFoundedBy(bench, SAYS_FIVE, FIVE_TEXT, FIVE)
    const words = wordsOf(CEILING).filter((word) => !wordsOf(TRIES).includes(word))
    const held = words.flatMap((word) => holding(db, word))
    const named = { label: readEntity(db, topic)?.label, ceiling: namedBy(db, CEILING), tries: namedBy(db, TRIES) }
    const erasures = readBackupState(db)?.erasures ?? 0
    const truncations = count(db, "job WHERE kind = ?", TRUNCATE_LOG_JOB)

    const deleted = append(bench, [removal("tombstone", SAYS_FIVE, at(120))], { accountId: CHAT })

    expect(words).toEqual(["which", "ceiling", "bounds", "redelivery", "attempts"])
    expect(held).toEqual(words.map(() => "decision_question"))
    // Until then the topic is labelled by the question of its earliest decision, and found by both.
    expect(named).toEqual({ label: CEILING, ceiling: [topic], tries: [topic] })
    expect(deleted.changedSubjects).toEqual([topic])
    expect(readEntity(db, topic)).toMatchObject({ type: "topic", label: TRIES })
    expect([namedBy(db, CEILING), namedBy(db, TRIES)]).toEqual([[], [topic]])
    expect(words.flatMap((word) => holding(db, word))).toEqual([])
    expect(believedOf(db, { subjectId: topic, predicate: "decision" })).toBe("number:3[10-10T10:30,open)")
    expect(() => db.exec(CHECK_INDEX)).not.toThrow()
    // The deletion asked for the database's log file to be emptied, and marked the erasure for the backups.
    expect([truncations, count(db, "job WHERE kind = ?", TRUNCATE_LOG_JOB)]).toEqual([0, 1])
    expect(readBackupState(db)?.erasures).toBe(erasures + 1)
  })

  test("keeps the name and label a question gave where the decision left was read with it too, and takes the topic and its questions with the last", async () => {
    const bench = openReadingBench()
    const { db } = bench
    append(bench, [SAYS_FIVE, SAYS_THREE], { accountId: CHAT })
    await readDecision(bench, 30, FIVE, CEILING)
    await readDecision(bench, 90, THREE, CEILING)
    const topic = topicFoundedBy(bench, SAYS_FIVE, FIVE_TEXT, FIVE)
    const topics = db.all("SELECT id FROM entity WHERE type = 'topic'")

    const first = append(bench, [removal("tombstone", SAYS_FIVE, at(120))], { accountId: CHAT })
    const left = { label: readEntity(db, topic)?.label, named: namedBy(db, CEILING), questions: count(db, "decision_question") }
    const last = append(bench, [removal("tombstone", SAYS_THREE, at(120))], { accountId: CHAT })

    expect(topics).toEqual([{ id: topic }])
    expect(left).toEqual({ label: CEILING, named: [topic], questions: 1 })
    expect([first.changedSubjects, last.changedSubjects]).toEqual([[topic], [topic]])
    expect(readEntity(db, topic)).toBeUndefined()
    expect([count(db, "entity WHERE type = 'topic'"), count(db, "decision_question"), namedBy(db, CEILING)]).toEqual([0, 0, []])
    expect(wordsOf(CEILING).flatMap((word) => holding(db, word))).toEqual([])
  })
})
