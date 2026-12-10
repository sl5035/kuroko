import { describe, expect, test } from "vitest"
import { eraseTimelineOf } from "../../src/ledger/erasure"
import { ensureEntity, recomputeKey, replaceObjectClaims, type ObjectClaim } from "../../src/ledger/facts"
import { episodeIdOf } from "../../src/ledger/ids"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import type { AliasTarget } from "../../src/store/aliases"
import { insertClaim, type FactKey } from "../../src/store/claims"
import type { Db, SqlValue } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { insert } from "../store/migrations/support"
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
  test("reaches the keys the object speaks of now: of a key it spoke of before it was last read, the versions believed no longer stay", () => {
    const db = withTopic()
    const stated = "2026-11-02T05:00:00.000Z"
    replaceObjectClaims(db, message("A"), [read(decided("5", "2026-10-05T14:00:00.000Z", message("A")))], RECORDED)
    replaceObjectClaims(db, message("B"), [read(decided("3", stated, message("B")))], "2026-11-02T05:01:00.000Z")
    // The second message is read again and decides nothing any more: it was edited, or it went out of sight.
    replaceObjectClaims(db, message("B"), [], "2026-11-03T00:00:00.000Z")

    expect(eraseTimelineOf(db, message("B"), AFTER)).toEqual([])

    expect(believedOf(db, DECISION)).toBe("5[10-05T14:00,open)")
    // The second holds the value the deleted message gave, and the third the time it stated. Whoever first reads a statement
    // about another subject from an object has to let a deletion find these two again.
    expect(
      db.all("SELECT value_key AS value, valid_to AS until, retract_reason AS reason FROM fact WHERE retracted_at IS NOT NULL ORDER BY id")
    ).toEqual([
      { value: "5", until: null, reason: "closed" },
      { value: "3", until: null, reason: "gone" },
      { value: "5", until: stated, reason: "rebounded" }
    ])
  })
})
