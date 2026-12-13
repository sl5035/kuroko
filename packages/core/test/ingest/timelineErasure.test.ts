import fs from "node:fs"
import { describe, expect, test } from "vitest"
import { type GoneItem, type Reading } from "../../src/connectors/contract"
import { appendReading, type AppendResult } from "../../src/ingest/append"
import { FACTS_JOB } from "../../src/ingest/facts"
import { drain } from "../../src/ingest/jobs"
import { syncStream } from "../../src/ingest/sync"
import { TRUNCATE_LOG_JOB, TRUNCATE_QUIET_MS, truncationHandlers } from "../../src/ingest/truncate"
import { ensureEntity, recomputeKey, replaceObjectClaims } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { insertClaim, type FactKey } from "../../src/store/claims"
import { openDatabase, type SqlValue } from "../../src/store/database"
import type { ObjectRef } from "../../src/store/events"
import { MemoryLogger } from "../../src/testing/index"
import { said } from "../ledger/support"
import { insert } from "../store/migrations/support"
import { closing } from "../store/support"
import { believedOf } from "../store/timelineTables/support"
import {
  ACCOUNT,
  append,
  at,
  connect,
  document,
  issue,
  message,
  MINUTE,
  NEVER,
  openBench,
  OTHER_ACCOUNT,
  pagedConnector,
  refuseObject,
  removal,
  STREAM,
  type Bench
} from "./support"

// The issue's owner, as a sentence of its own: the issue's name holds the first of its made-up words too.
const SECRET = "The keys are xylophonequartzzebra's until plumbobwidgetquokka says otherwise."
// Stretches of the sentence, and three letters of the name as the index of name parts keeps them.
const TRACES = ["xylophonequartzzebra", "plumbobwidgetquokka", "keys are", "xyl"]

/** An object of the bench's account. */
function object(source: string, objectId: string): ObjectRef {
  return { accountId: ACCOUNT, source, objectId }
}

/** The tracker's issue with its owner and its name; `issueId` is the id of the issue's entity, and `owner` the key of its owner. */
function withFacts(): Bench & { issueId: string; owner: FactKey } {
  const bench = openBench()
  const { db } = bench
  // The claims are written by hand, as a job that reads objects would: the log holds an object only where a test appends it.
  const issueId = ensureEntity(db, { ...object("linear", "issue-1"), type: "issue", label: "ENG-142" }, at(0))
  insert(db, "alias", {
    target_kind: "entity",
    target_id: issueId,
    alias: "Rotate the xylophonequartzzebra keys",
    alias_norm: "rotate the xylophonequartzzebra keys",
    kind: "title",
    origin: "code"
  })
  const owner = { subjectId: issueId, predicate: "owner" }
  insertClaim(db, said({ key: owner, value: "theo", text: SECRET, at: at(1), object: object("linear", "issue-1") }))
  recomputeKey(db, owner, at(3))
  return { ...bench, issueId, owner }
}

/** The kinds of the jobs in the queue, in the order of the kinds. */
function jobs({ db }: Bench): string[] {
  return db.all<{ kind: string }>("SELECT kind FROM job ORDER BY kind").map((job) => job.kind)
}

/** How many rows a table holds, or as many of them as the condition written after its name picks. */
function count({ db }: Bench, rows: string, ...params: SqlValue[]): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`, ...params)?.total ?? -1
}

/** How many issues are entities, how many names are stored and how many claims were read from the tracker: what a deleted issue takes. */
function leftOfTheIssue(bench: Bench): number[] {
  return [count(bench, "entity WHERE type = 'issue'"), count(bench, "alias"), count(bench, "claim WHERE source = 'linear'")]
}

/** Which of the traces the database file holds as it is now, whatever its log holds. */
function tracesInFile({ db }: Bench): string[] {
  const bytes = fs.readFileSync(db.file)
  return TRACES.filter((trace) => bytes.includes(trace))
}

/** Makes the database refuse to give up a claim, so a test can make the erasure of the timeline's part of an object fail. */
function refuseClaims({ db }: Bench): void {
  db.exec("CREATE TRIGGER refuse_claim BEFORE DELETE ON claim BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
}

describe("a deletion and the timeline", () => {
  test("a deleted issue takes its entity, its names and every fact about it, and is named as changed", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1")])
    const before = leftOfTheIssue(bench)

    const deleted = append(bench, [removal("tombstone", issue("issue-1"), at(5))])

    // Two names: the one written by hand, and the key, which the issue's own event gives it once it is stored.
    expect(before).toEqual([1, 2, 1])
    expect(deleted.changedSubjects).toEqual([bench.issueId])
    expect(leftOfTheIssue(bench)).toEqual([0, 0, 0])
    expect(count(bench, "fact WHERE subject_id = ?", bench.issueId)).toBe(0)
  })

  test("asks for the log to be emptied when the timeline alone held something of the object, two seconds on", async () => {
    const bench = withFacts()

    // The log never held the issue: the deletion erases the content of no version, and no answer.
    const deleted = append(bench, [removal("tombstone", issue("issue-1"), at(5))])
    const asked = jobs(bench)
    const atOnce = await drain(bench, truncationHandlers(bench))
    bench.clock.advance(1_999)
    const early = await drain(bench, truncationHandlers(bench))
    bench.clock.advance(1)
    const emptied = await drain(bench, truncationHandlers(bench))

    expect(deleted).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [bench.issueId] })
    expect(asked).toEqual([FACTS_JOB, TRUNCATE_LOG_JOB])
    expect([atOnce, early]).toEqual([
      { done: 0, failed: 0 },
      { done: 0, failed: 0 }
    ])
    expect(emptied).toEqual({ done: 1, failed: 0 })
  })

  test("asks for nothing of the timeline when neither the log nor the timeline held anything of the object", () => {
    const bench = withFacts()

    const deleted = append(bench, [removal("tombstone", message("m-never-seen"), at(5))])

    expect(deleted).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
    // The log is emptied after every deletion: the cursor stored with it may drop what its connector kept of the object.
    expect(jobs(bench)).toEqual([TRUNCATE_LOG_JOB])
  })

  test("a deleted issue's owner and name are overwritten in their rows, in their entries in the table's indexes and in the index of name parts, once the log is emptied into the database file", async () => {
    // No promise for a whole file: a page the engine rearranged can keep a copy of a deleted row or entry in its unused part,
    // in a small store too, and the index of name parts a few letters that a page of its own began with.
    const bench = withFacts()
    // What the timeline holds reaches the file itself, so that the erasure has the file to overwrite and not only the log.
    bench.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const before = tracesInFile(bench)

    append(bench, [removal("tombstone", issue("issue-1"), at(5))])
    // The erasure is in the log, and the file is as it was until the log is copied into it.
    const untilEmptied = tracesInFile(bench)
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const emptied = await drain(bench, truncationHandlers(bench))

    expect(before).toEqual(TRACES)
    expect(untilEmptied).toEqual(TRACES)
    expect(emptied).toEqual({ done: 1, failed: 0 })
    expect(tracesInFile(bench)).toEqual([])
  })

  test("an object that only went out of sight keeps what the timeline holds of it", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1")])

    const hidden = append(bench, [removal("absent", issue("issue-1"), at(5))])

    expect(hidden.changedSubjects).toEqual([])
    expect(believedOf(bench.db, bench.owner)).toBe("theo[10-10T09:01,open)")
    expect(leftOfTheIssue(bench)).toEqual([1, 2, 1])
  })

  test("a deletion that is older than the object's newest version erases what the timeline holds of it all the same", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1", {}, { occurredAt: at(9) })])

    const deleted = append(bench, [removal("tombstone", issue("issue-1"), at(5))])

    expect(bench.db.get("SELECT op FROM object_head WHERE object_id = 'issue-1'")).toEqual({ op: "upsert" })
    expect(deleted.changedSubjects).toEqual([bench.issueId])
    expect([count(bench, "claim"), count(bench, "fact")]).toEqual([0, 0])
  })

  test("a deletion the log already holds erases nothing a second time: what was read from the object since stays", () => {
    const bench = withFacts()
    const gone = removal("tombstone", issue("issue-1"), at(5))
    append(bench, [gone])
    ensureEntity(bench.db, { ...object("linear", "issue-1"), type: "issue", label: "ENG-142" }, at(6))
    insertClaim(bench.db, said({ key: bench.owner, value: "maya", at: at(6), object: object("linear", "issue-1") }))
    recomputeKey(bench.db, bench.owner, at(7))

    const again = append(bench, [gone])

    expect(again).toEqual({ inserted: 0, duplicates: 1, failures: 0, erasedAnswers: [], changedSubjects: [] })
    expect(believedOf(bench.db, bench.owner)).toBe("maya[10-10T09:06,open)")
  })

  test("a batch that throws after its deletion leaves the timeline as it was", () => {
    const bench = withFacts()
    refuseObject(bench.db, "doc-refused")

    expect(() => append(bench, [removal("tombstone", issue("issue-1"), at(5)), document("doc-refused")])).toThrow("refused by the test")

    expect(believedOf(bench.db, bench.owner)).toBe("theo[10-10T09:01,open)")
    expect(count(bench, "claim")).toBe(1)
    expect(jobs(bench)).toEqual([])
  })

  test("a deletion whose erasure of the timeline's part throws is not stored, and erases when it arrives again", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1")])
    const gone = removal("tombstone", issue("issue-1"), at(5))
    const queued = jobs(bench)
    refuseClaims(bench)

    expect(() => append(bench, [gone])).toThrow("refused by the test")

    // Stored without its erasure, the deletion would be a duplicate when it arrives again, and a duplicate erases nothing.
    expect(count(bench, "source_event WHERE op = 'tombstone'")).toBe(0)
    expect(count(bench, "source_event WHERE payload_json IS NOT NULL")).toBe(1)
    expect(believedOf(bench.db, bench.owner)).toBe("theo[10-10T09:01,open)")
    expect(jobs(bench)).toEqual(queued)
    bench.db.exec("DROP TRIGGER refuse_claim")
    expect(append(bench, [gone])).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [bench.issueId] })
    expect(leftOfTheIssue(bench)).toEqual([0, 0, 0])
  })

  test("is stored also when the object said something under a name the table no longer has, and takes that too", () => {
    const bench = withFacts()
    const reviewer: FactKey = { subjectId: bench.issueId, predicate: "reviewer" }
    insertClaim(bench.db, said({ key: reviewer, kind: "text", value: "theo", at: at(2), object: object("linear", "issue-1") }))

    const deleted = append(bench, [removal("tombstone", issue("issue-1"), at(5))])

    expect(deleted).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [bench.issueId] })
    expect(count(bench, "claim")).toBe(0)
  })

  test("leaves the timeline's part of an object of the same id in another account alone", () => {
    const bench = withFacts()
    connect(bench.db, OTHER_ACCOUNT)
    const namesake: ObjectRef = { accountId: OTHER_ACCOUNT, source: "linear", objectId: "issue-1" }
    const namesakeId = ensureEntity(bench.db, { ...namesake, type: "issue", label: "ENG-9" }, at(0))
    const namesakeOwner: FactKey = { subjectId: namesakeId, predicate: "owner" }
    insertClaim(bench.db, said({ key: namesakeOwner, value: "maya", at: at(4), object: namesake }))
    recomputeKey(bench.db, namesakeOwner, at(4))

    const deleted = append(bench, [removal("tombstone", issue("issue-1"), at(5))], { accountId: OTHER_ACCOUNT })

    expect(deleted.changedSubjects).toEqual([namesakeId])
    expect(believedOf(bench.db, bench.owner)).toBe("theo[10-10T09:01,open)")
    expect([count(bench, "claim WHERE account_id = ?", ACCOUNT), count(bench, "claim WHERE account_id = ?", OTHER_ACCOUNT)]).toEqual([1, 0])
  })
})

describe("appendReading and the timeline", () => {
  /** Stores a reading of the tracker that says of the issue that it is gone, and nothing else. */
  function readGone(bench: Bench, how: GoneItem["how"], readAt: string): AppendResult {
    const reading: Reading = { events: [], gone: [{ objectId: "issue-1", kind: "issue", how }], failures: [], at: readAt }
    return appendReading(bench, { accountId: ACCOUNT, stream: STREAM, source: "linear", reading })
  }

  test("a deletion that a reading reports erases the timeline's part as a batch's does, names the subjects and asks for the log to be emptied", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1")])
    bench.clock.advance(7 * MINUTE)

    const stored = readGone(bench, "deleted", at(7))

    expect(stored).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [bench.issueId] })
    expect(leftOfTheIssue(bench)).toEqual([0, 0, 0])
    expect(jobs(bench)).toContain(TRUNCATE_LOG_JOB)
  })

  test("an issue that went out of sight and was read again with no claim loses, once it is reported deleted, its entity and the history kept of it", () => {
    const bench = withFacts()
    // The issue's entity, the facts about it, those of them that are retracted as gone, and its name.
    const kept = (): number[] => [
      count(bench, "entity WHERE type = 'issue'"),
      count(bench, "fact WHERE subject_id = ?", bench.issueId),
      count(bench, "fact WHERE subject_id = ? AND retract_reason = 'gone'", bench.issueId),
      count(bench, "alias")
    ]
    append(bench, [issue("issue-1")])
    bench.clock.advance(5 * MINUTE)
    const hidden = readGone(bench, "hidden", at(5))
    // What the job that reads an object does for one it can no longer see: its facts are believed no longer, and stay.
    replaceObjectClaims(bench.db, object("linear", "issue-1"), [], at(5))
    const between = kept()
    bench.clock.advance(2 * MINUTE)

    const stored = readGone(bench, "deleted", at(7))

    expect(hidden.changedSubjects).toEqual([])
    // Two names: the one written by hand, and the key, which the issue's own event gives it once it is stored.
    expect(between).toEqual([1, 1, 1, 2])
    expect(stored.changedSubjects).toEqual([bench.issueId])
    expect(kept()).toEqual([0, 0, 0, 0])
  })

  test("a deletion that a reading reports is stored also when the object said something under a name the table no longer has", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1")])
    const reviewer: FactKey = { subjectId: bench.issueId, predicate: "reviewer" }
    insertClaim(bench.db, said({ key: reviewer, kind: "text", value: "theo", at: at(1), object: object("linear", "issue-1") }))
    bench.clock.advance(7 * MINUTE)

    const stored = readGone(bench, "deleted", at(7))

    expect(stored).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [bench.issueId] })
    expect(leftOfTheIssue(bench)).toEqual([0, 0, 0])
    expect(count(bench, "claim WHERE predicate = 'reviewer'")).toBe(0)
  })

  test("a deletion that a reading reports is not stored either when its erasure of the timeline's part throws, and erases when it is read again", () => {
    const bench = withFacts()
    append(bench, [issue("issue-1")])
    bench.clock.advance(7 * MINUTE)
    refuseClaims(bench)

    expect(() => readGone(bench, "deleted", at(7))).toThrow("refused by the test")

    expect(count(bench, "source_event WHERE op = 'tombstone'")).toBe(0)
    // Both names are there still: the one written by hand, and the key the issue's own event gave it.
    expect(leftOfTheIssue(bench)).toEqual([1, 2, 1])
    bench.db.exec("DROP TRIGGER refuse_claim")
    const again = readGone(bench, "deleted", at(7))
    expect(again).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [bench.issueId] })
    expect(leftOfTheIssue(bench)).toEqual([0, 0, 0])
  })
})

describe("syncStream and the timeline", () => {
  test("tells of the subjects a batch's deletions changed once that batch is stored, batch by batch, and never of none", async () => {
    const bench = withFacts()
    const secondId = entityIdOf(object("linear", "issue-2"))
    const pages = [
      [message("m1", { createdAt: at(1) })],
      [removal("tombstone", issue("issue-1"), at(5))],
      [removal("tombstone", message("m1"), at(5)), issue("issue-2", { key: "ENG-143" })],
      [removal("tombstone", issue("issue-2", { key: "ENG-143" }), at(6))]
    ]
    // A second connection reads only what is committed.
    const other = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: new MemoryLogger() }))
    const stored = (rows: string): number => other.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`)?.total ?? -1
    const told: { subjectIds: string[]; owners: number; issues: number }[] = []
    const onFactsChanged = (subjectIds: string[]): void =>
      void told.push({ subjectIds, owners: stored("fact WHERE predicate = 'owner'"), issues: stored("entity WHERE type = 'issue'") })

    const result = await syncStream(
      { ...bench, onFactsChanged },
      { account: { id: ACCOUNT }, connector: pagedConnector(pages).connector, stream: STREAM, signal: NEVER }
    )

    expect(result).toEqual({ batches: 4, inserted: 5, duplicates: 0, failures: 0 })
    expect(told).toEqual([
      { subjectIds: [bench.issueId], owners: 0, issues: 0 },
      { subjectIds: [secondId], owners: 0, issues: 0 }
    ])
  })
})
