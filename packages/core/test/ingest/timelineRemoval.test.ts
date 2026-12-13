import fs from "node:fs"
import { describe, expect, test } from "vitest"
import { DISCONNECT_JOB, disconnectAccount, disconnectHandlers, REMOVAL_STEPS } from "../../src/ingest/disconnect"
import { drain, enqueue, runDue } from "../../src/ingest/jobs"
import { TRUNCATE_LOG_JOB, TRUNCATE_QUIET_MS, truncationHandlers } from "../../src/ingest/truncate"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { TIMELINE_STEP } from "../../src/ledger/removal"
import { readAccount } from "../../src/store/accounts"
import type { AliasTarget } from "../../src/store/aliases"
import { insertClaim, type FactKey } from "../../src/store/claims"
import { openDatabase, type Db, type SqlValue } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { factsAsOf, subjectFacts, type Fact } from "../../src/store/facts"
import { appendIdentityDecision, type IdentityDecision } from "../../src/store/identityDecisions"
import { MemoryLogger } from "../../src/testing/index"
import { said, type Said } from "../ledger/support"
import { insert, rowsOf, TIMELINE_TABLES } from "../store/migrations/support"
import { closing } from "../store/support"
import { believedOf } from "../store/timelineTables/support"
import { ACCOUNT, append, at, connect, deriveQueued, document, MINUTE, openBench, OTHER_ACCOUNT, SECOND, type Bench } from "./support"

/** A question that came up in the chat: a subject of no account. */
const TOPIC = "topic-retries"
const DECISION: FactKey = { subjectId: TOPIC, predicate: "decision" }
/** A moment after everything the tests say happened, on either clock. */
const TODAY = "2026-12-06T00:00:00.000Z"
// The word that marks everything the account brought, as it is written and as a name is folded, and three letters of
// it as the index of name parts keeps them. Nothing of the other account holds any of the three.
const TRACES = ["Wombat", "wombat", "wom"]
// The index's own check of itself against the table of names: it throws when the two disagree.
const CHECK_INDEX = "INSERT INTO alias_tri(alias_tri, rank) VALUES ('integrity-check', 1)"
/** What is read of an issue whose account is on its way out: no entity, and of its owner nothing. */
const UNREAD = { entity: undefined, owner: threeTimes() }

/** A bench whose first account is the one to remove, with the ids of the entities the tests read. */
interface Filled extends Bench {
  /** The entities of the account's three issues, in the order of the issues' ids. */
  issues: string[]
  /** The entity of the other account's issue. */
  kept: string
}

/** An object of one of the two accounts. */
function object(accountId: string, source: string, objectId: string): ObjectRef {
  return { accountId, source, objectId }
}

/** Who owns an issue: the one key each issue has. */
function ownerOf(subjectId: string): FactKey {
  return { subjectId, predicate: "owner" }
}

/** What written text decided about the topic. */
function decided(value: string, at: string, object: ObjectRef): Said {
  return { value, at, tier: 2, kind: "text", key: DECISION, object }
}

/** Stores a name of a target: one of the kind `given` is the user's own, and code read every other. */
function name(db: Db, target: AliasTarget, id: string, alias: string, kind: "title" | "name" | "given"): void {
  insert(db, "alias", {
    target_kind: target,
    target_id: id,
    alias,
    alias_norm: alias.toLowerCase(),
    kind,
    origin: kind === "given" ? "user" : "code"
  })
}

/** Stores a person as an account's tracker knows them, with the name it has for them as a name of that identity. */
function known(db: Db, accountId: string, principalId: string, displayName: string): void {
  const id = `${principalId}-of-${accountId}`
  insert(db, "identity", {
    id,
    account_id: accountId,
    source: "linear",
    external_id: `user:${principalId}`,
    display_name: displayName,
    kind: "person",
    principal_id: principalId,
    link_method: "alone",
    first_seen_at: at(0),
    last_seen_at: at(0)
  })
  name(db, "identity", id, displayName, "name")
}

/**
 * An account with three issues that each have an owner and a title as a name, two messages that spoke of the other account's
 * issue and of a topic, and two people; the other account has its issue, a comment that decided the topic first, and one of the two.
 */
function filled(): Filled {
  const bench = openBench()
  const { db } = bench
  connect(db, OTHER_ACCOUNT)
  // The topic's label is not the account's word.
  insert(db, "entity", { id: TOPIC, type: "topic", label: "What is the retry cap?", created_at: at(0) })
  const issues = [1, 2, 3].map((n) => {
    const issue = object(ACCOUNT, "linear", `issue-${n}`)
    const id = ensureEntity(db, { ...issue, type: "issue", label: `ENG-${n}` }, at(0))
    name(db, "entity", id, `Wombat rollout ${n}`, "title")
    insertClaim(db, said({ key: ownerOf(id), value: "wren", text: "Wren Wombat", at: at(1), object: issue }))
    recomputeKey(db, ownerOf(id), at(2))
    return id
  })
  const keptIssue = object(OTHER_ACCOUNT, "linear", "issue-1")
  const kept = ensureEntity(db, { ...keptIssue, type: "issue", label: "OPS-1" }, at(0))
  // The other account's own word: who owns its issue, and what a comment on its tracker decided about the topic.
  insertClaim(db, said({ key: ownerOf(kept), value: "theo", text: "Theo Brandt", at: at(1), object: keptIssue }))
  insertClaim(db, said(decided("3", at(1), object(OTHER_ACCOUNT, "linear", "comment-1"))))
  // Two messages of the account speak later of what is not its own: that issue, and the topic.
  const [first, second] = [object(ACCOUNT, "slack", "m1"), object(ACCOUNT, "slack", "m2")]
  insertClaim(db, said({ key: ownerOf(kept), value: "wren", text: "Wren Wombat", at: at(3), tier: 2, object: first }))
  insertClaim(db, said({ ...decided("wombat", at(3), second), text: "The wombat cap is 5" }))
  recomputeKey(db, ownerOf(kept), at(4))
  recomputeKey(db, DECISION, at(4))
  // The account alone knows Wren, whom the user gave a name of their own, and both accounts know Theo.
  insert(db, "principal", { id: "wren", display_name: "Wren Wombat", created_at: at(0) })
  insert(db, "principal", { id: "theo", display_name: "Theo Brandt", created_at: at(0) })
  known(db, ACCOUNT, "wren", "Wren Wombat")
  known(db, ACCOUNT, "theo", "Theo Brandt")
  known(db, OTHER_ACCOUNT, "theo", "Theo Brandt")
  name(db, "principal", "wren", "The Wombat", "given")
  return { ...bench, issues, kept }
}

/** How many rows a table holds, or as many of them as the condition written after its name picks. */
function count({ db }: Bench, rows: string, ...params: SqlValue[]): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`, ...params)?.total ?? -1
}

/** How many rows of the account four tables of the timeline hold, and then its chunks and its events. */
function held(bench: Bench): number[] {
  return ["entity", "claim", "identity", "extraction_run", "chunk", "source_event"].map((table) =>
    count(bench, `${table} WHERE account_id = ?`, ACCOUNT)
  )
}

/** Every row of what the user decided about who is who, oldest first, as the table holds it whatever became of the identity. */
function decisions({ db }: Bench): IdentityDecision[] {
  return db.all<IdentityDecision>(
    `SELECT seq, at, identity_id AS identityId, from_principal AS fromPrincipal, to_principal AS toPrincipal, action
     FROM identity_decision ORDER BY seq`
  )
}

/** The kinds of the jobs in the queue, in the order of the kinds. */
function jobs({ db }: Bench): string[] {
  return db.all<{ kind: string }>("SELECT kind FROM job ORDER BY kind").map((job) => job.kind)
}

/** What the three reads give of a key when each gives the same: nothing, when no value is named. */
function threeTimes(...values: string[]): string[][] {
  return [values, values, values]
}

/**
 * The values each read gives of one key: the subject's every stretch of that key, what held today, and the same as it was
 * believed today.
 */
function everyRead(db: Db, key: FactKey): string[][] {
  const values = (facts: readonly Fact[]): string[] => facts.map((fact) => fact.valueKey)
  return [
    values(subjectFacts(db, key.subjectId).filter((fact) => fact.predicate === key.predicate)),
    values(factsAsOf(db, key, { at: TODAY })),
    values(factsAsOf(db, key, { at: TODAY, believedAt: TODAY }))
  ]
}

/** What is read of each of the account's issues, of the other account's issue and of the topic. */
function read({ db, issues, kept }: Filled) {
  return {
    own: issues.map((id) => ({ entity: readEntity(db, id)?.label, owner: everyRead(db, ownerOf(id)) })),
    otherIssue: everyRead(db, ownerOf(kept)),
    topic: everyRead(db, DECISION)
  }
}

/** Which of the traces the database file holds as it is now, whatever its log holds. */
function tracesInFile({ db }: Bench): string[] {
  const bytes = fs.readFileSync(db.file)
  return TRACES.filter((trace) => bytes.includes(trace))
}

describe("the removal of an account, and the timeline", () => {
  test("from the moment it is asked for, and before any step has run, no fact of the account is read, nor a key it has spoken of", () => {
    const bench = filled()
    const before = read(bench)

    disconnectAccount(bench, ACCOUNT)

    expect(before).toEqual({
      own: [1, 2, 3].map((n) => ({ entity: `ENG-${n}`, owner: threeTimes("wren") })),
      // The account's messages proposed its own person for the other account's issue, and decided the topic last.
      otherIssue: [["wren", "theo"], ["theo"], ["theo"]],
      topic: [["wombat", "3"], ["wombat"], ["wombat"]]
    })
    expect(read(bench)).toEqual({ own: [UNREAD, UNREAD, UNREAD], otherIssue: threeTimes(), topic: threeTimes() })
    // Nothing went yet: the rows are all there, and only not read.
    expect([count(bench, "fact"), count(bench, "claim"), count(bench, "entity")]).toEqual([7, 7, 5])
    expect(jobs(bench)).toEqual([DISCONNECT_JOB])
  })

  test("takes the timeline's part first, one kind to a run, then the tables, and the last run the account", async () => {
    const bench = filled()
    // A stored document with its chunk, and the note of an extraction: the account's rows outside the timeline, and the
    // last kind of its rows in it.
    append(bench, [document("doc-1")])
    await deriveQueued(bench)
    insert(bench.db, "extraction_run", {
      derivation_id: "derivation-2",
      account_id: ACCOUNT,
      source: "slack",
      unit_key: "thread:m1",
      model: "made-up-model",
      prompt_version: "made-up-prompt-1",
      proposed: 2,
      kept: 1,
      at: at(4)
    })
    const handlers = disconnectHandlers(bench)
    disconnectAccount(bench, ACCOUNT)
    const left = [held(bench)]
    const queued: string[][] = []

    // Six runs: five of the timeline, of which the three entities take two, and the first of the tables.
    for (let run = 1; run <= 6; run += 1) {
      await runDue(bench, handlers, { limit: 1 })
      left.push(held(bench))
      queued.push(jobs(bench))
    }
    const marked = readAccount(bench.db, ACCOUNT)?.status
    const rest = await drain(bench, handlers)

    expect([TIMELINE_STEP.entities, TIMELINE_STEP.readings, TIMELINE_STEP.objects, TIMELINE_STEP.identities]).toEqual([2, 4, 2, 4])
    expect(left).toEqual([
      [3, 5, 2, 1, 1, 1],
      [1, 3, 2, 1, 1, 1],
      [0, 2, 2, 1, 1, 1],
      [0, 0, 2, 1, 1, 1],
      [0, 0, 0, 1, 1, 1],
      [0, 0, 0, 0, 1, 1],
      [0, 0, 0, 0, 0, 1]
    ])
    expect(REMOVAL_STEPS.map((step) => step.table)).toEqual([
      "chunk",
      "document_line",
      "document_line_seen",
      "answer_object",
      "object_head",
      "source_event",
      "sync_failure",
      "sync_stream",
      "sync_limit",
      "sweep_item",
      "sweep"
    ])
    // The account's own row, which would have taken its entities and its claims with it, is still there when they are gone.
    expect(marked).toBe("disconnected")
    expect(rest).toMatchObject({ failed: 0 })
    expect(held(bench)).toEqual([0, 0, 0, 0, 0, 0])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    // No step of the timeline asks for the log to be emptied: the run that takes the account does, as it did.
    expect(queued).toEqual(queued.map(() => [DISCONNECT_JOB]))
    expect(jobs(bench)).toEqual([TRUNCATE_LOG_JOB])
  })

  test("between two steps nothing of the account is read, and what the other account said is read again once its keys are folded", async () => {
    const bench = filled()
    const handlers = disconnectHandlers(bench)
    disconnectAccount(bench, ACCOUNT)
    const seen: ReturnType<typeof read>[] = []

    // Five runs: two take the account's issues, one what its two messages said, one its people, and the last the account.
    for (let run = 1; run <= 5; run += 1) {
      await runDue(bench, handlers, { limit: 1 })
      seen.push(read(bench))
    }

    expect(seen.map((reads) => reads.own)).toEqual(seen.map(() => [UNREAD, UNREAD, UNREAD]))
    // The two runs that take entities leave the other account's keys waiting; the run that erases the two messages folds them again.
    const waiting = { otherIssue: threeTimes(), topic: threeTimes() }
    const folded = { otherIssue: threeTimes("theo"), topic: threeTimes("3") }
    expect(seen.map(({ otherIssue, topic }) => ({ otherIssue, topic }))).toEqual([waiting, waiting, folded, folded, folded])
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
  })

  test("tells of the subjects whose facts a step changed once the step is stored, step by step, and never of none", async () => {
    const bench = filled()
    // A second connection reads only what is committed.
    const other = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: new MemoryLogger() }))
    const stored = (table: string): number =>
      other.get<{ total: number }>(`SELECT count(*) AS total FROM ${table} WHERE account_id = ?`, ACCOUNT)?.total ?? -1
    const told: { subjectIds: string[]; entities: number; claims: number }[] = []
    const onFactsChanged = (subjectIds: string[]): void =>
      void told.push({ subjectIds, entities: stored("entity"), claims: stored("claim") })
    disconnectAccount(bench, ACCOUNT)

    const ran = await drain(bench, disconnectHandlers({ ...bench, onFactsChanged }))

    // Five runs, and three of them changed a subject's facts: the two that took the people and the account told of none.
    expect(ran).toEqual({ done: 5, failed: 0 })
    expect(told.map((step) => step.subjectIds.length)).toEqual([2, 1, 2])
    expect(
      told
        .slice(0, 2)
        .flatMap((step) => step.subjectIds)
        .toSorted()
    ).toEqual(bench.issues.toSorted())
    // An entity's id is a hash, of digits and of letters up to f: it comes before the topic's.
    expect(told[2]?.subjectIds).toEqual([bench.kept, TOPIC])
    expect(told.map(({ entities, claims }) => [entities, claims])).toEqual([
      [1, 3],
      [0, 2],
      [0, 0]
    ])
  })

  test("afterwards no name of it remains in a table of the timeline or is found by its parts, and each is overwritten in its row, in its entries in the tables' indexes and in the index of name parts, once the log is emptied into the database file", async () => {
    // No promise for a whole file: a page the engine rearranged can keep a copy of a deleted row or entry in its unused part,
    // in a small store too, and the index of name parts a few letters that a page of its own began with.
    const bench = filled()
    // What the timeline holds reaches the file itself, so that the removal has the file to overwrite and not only the log.
    bench.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const before = { inFile: tracesInFile(bench), found: count(bench, "alias_tri WHERE alias_tri MATCH ?", '"wombat"') }
    bench.clock.advance(9 * MINUTE)
    disconnectAccount(bench, ACCOUNT)

    const ran = await drain(bench, disconnectHandlers(bench))
    const asked = jobs(bench)
    // Every step is in the log, and the file is as it was until the log is copied into it.
    const untilEmptied = tracesInFile(bench)
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const emptied = await drain(bench, truncationHandlers(bench))

    expect(before).toEqual({ inFile: TRACES, found: 5 })
    expect(ran).toMatchObject({ failed: 0 })
    expect(asked).toEqual([TRUNCATE_LOG_JOB])
    expect(untilEmptied).toEqual(TRACES)
    expect(emptied).toEqual({ done: 1, failed: 0 })
    const rows = JSON.stringify(rowsOf(bench.db, TIMELINE_TABLES))
    expect(rows.toLowerCase()).not.toContain("wombat")
    expect(rows).not.toContain(ACCOUNT)
    expect(count(bench, "alias_tri WHERE alias_tri MATCH ?", '"wombat"')).toBe(0)
    expect(() => bench.db.exec(CHECK_INDEX)).not.toThrow()
    expect(tracesInFile(bench)).toEqual([])
    // What is left is the other account's own word, folded again at this installation's time by the step that erased
    // what the account had said of the two keys.
    expect(believedOf(bench.db, ownerOf(bench.kept))).toBe("theo[10-10T09:01,open)")
    expect(believedOf(bench.db, DECISION)).toBe("3[10-10T09:01,open)")
    expect(bench.db.all("SELECT DISTINCT recorded_at AS recordedAt FROM fact")).toEqual([{ recordedAt: at(9) }])
    expect(bench.db.all("SELECT id, display_name AS name FROM principal")).toEqual([{ id: "theo", name: "Theo Brandt" }])
    expect(bench.db.all("SELECT target_id AS target, alias FROM alias")).toEqual([
      { target: `theo-of-${OTHER_ACCOUNT}`, alias: "Theo Brandt" }
    ])
  })

  test("afterwards no decision of the user's names an identity it had, and those about the other account's identities stay", async () => {
    const bench = filled()
    // The user joined Theo, whom both accounts know, to Wren, whom the account alone knows, and parted them again: a merge
    // and an undo of each of his identities.
    const theo = [`theo-of-${ACCOUNT}`, `theo-of-${OTHER_ACCOUNT}`]
    for (const identityId of theo) {
      appendIdentityDecision(bench.db, { at: at(5), identityId, fromPrincipal: "theo", toPrincipal: "wren", action: "merge" })
    }
    for (const identityId of theo) {
      appendIdentityDecision(bench.db, { at: at(6), identityId, fromPrincipal: "wren", toPrincipal: "theo", action: "undo" })
    }
    const itsIdentities = bench.db.all<{ id: string }>("SELECT id FROM identity WHERE account_id = ?", ACCOUNT).map((row) => row.id)
    const namesIts = (row: IdentityDecision): boolean => itsIdentities.includes(row.identityId)
    const before = decisions(bench)
    disconnectAccount(bench, ACCOUNT)

    const ran = await drain(bench, disconnectHandlers(bench))

    expect(itsIdentities.toSorted()).toEqual([`theo-of-${ACCOUNT}`, `wren-of-${ACCOUNT}`])
    expect(before.filter(namesIts).map((row) => row.seq)).toEqual([1, 3])
    expect(ran).toMatchObject({ failed: 0 })
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(decisions(bench).filter(namesIts)).toEqual([])
    // The other account's identity is in use, so what the user decided of it stays, Wren's id and all.
    expect(decisions(bench)).toEqual(before.filter((row) => !namesIts(row)))
  })

  test("a step of the timeline that fails takes nothing, and is tried again", async () => {
    const bench = filled()
    const handlers = disconnectHandlers(bench)
    disconnectAccount(bench, ACCOUNT)
    const before = [count(bench, "entity WHERE account_id = ?", ACCOUNT), count(bench, "alias")]
    // The table lets one name go and refuses the next, when the first of the step's two issues is already taken with it. No
    // row refers to a name, so the account's own row could go all the same: the run fails only because its step does.
    bench.db.exec(
      `CREATE TRIGGER refuse_deletes BEFORE DELETE ON alias WHEN (SELECT count(*) FROM alias) = 6
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    const failed = await runDue(bench, handlers, { limit: 1 })
    const left = [count(bench, "entity WHERE account_id = ?", ACCOUNT), count(bench, "alias")]
    const request = bench.db.all("SELECT status, attempts, run_at AS runAt, last_error AS lastError FROM job WHERE kind = 'disconnect'")
    bench.db.exec("DROP TRIGGER refuse_deletes")
    const tooEarly = await drain(bench, handlers)
    bench.clock.advance(30 * SECOND)
    const ran = await drain(bench, handlers)

    expect(failed).toEqual({ done: 0, failed: 1 })
    expect(before).toEqual([3, 7])
    expect(left).toEqual(before)
    expect(request).toEqual([{ status: "pending", attempts: 1, runAt: at(0, 30), lastError: "ERR_SQLITE_ERROR" }])
    expect(tooEarly).toEqual({ done: 0, failed: 0 })
    expect(ran).toEqual({ done: 5, failed: 0 })
    expect(readAccount(bench.db, ACCOUNT)).toBeUndefined()
    expect(count(bench, "alias")).toBe(1)
  })

  test("a run that cannot store the mark takes nothing of the timeline: no part of an account goes while the account is read", async () => {
    const bench = filled()
    // The request alone, as an earlier build left it when it was cut short: nothing says yet that the account is on its way out.
    enqueue(bench, { kind: DISCONNECT_JOB, key: ACCOUNT, payload: { accountId: ACCOUNT } })
    bench.db.exec("CREATE TRIGGER refuse_the_mark BEFORE UPDATE ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = read(bench)

    const failed = await runDue(bench, disconnectHandlers(bench), { limit: 1 })

    expect(failed).toEqual({ done: 0, failed: 1 })
    expect(readAccount(bench.db, ACCOUNT)?.status).toBe("connected")
    expect(read(bench)).toEqual(before)
    expect([count(bench, "fact"), count(bench, "claim"), count(bench, "entity"), count(bench, "alias")]).toEqual([7, 7, 5, 7])
  })
})
