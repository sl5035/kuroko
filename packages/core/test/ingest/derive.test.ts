import { createHash } from "node:crypto"
import { describe, expect, test } from "vitest"
import { eventIdOf } from "../../src/ingest/append"
import { CHUNKER_VERSION } from "../../src/ingest/chunker"
import { DERIVE_JOB, derivationHandlers, deriveUnit, type DeriveSeams } from "../../src/ingest/derive"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { drain, enqueue } from "../../src/ingest/jobs"
import type { UnitKind } from "../../src/ingest/units"
import { KurokoError } from "../../src/platform/errors"
import {
  ACCOUNT,
  append,
  assertIndexInStep,
  at,
  comment,
  connect,
  deriveQueued,
  document,
  issue,
  line,
  message,
  openBench,
  OTHER_ACCOUNT,
  person,
  removal,
  rows,
  search,
  SECOND,
  storedChunks,
  storedEvents,
  type Bench
} from "./support"

const ISSUE_UNIT = { accountId: ACCOUNT, source: "linear", unitKey: "object:issue-1" }
const DOCUMENT_UNIT = { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:doc-1" }
const THREAD_UNIT = { accountId: ACCOUNT, source: "slack", unitKey: "thread:m1" }
const WINDOW_KEY = `window:C-launch:${at(0)}`
const ISSUE_TEXT = "Rotate the signing keys\nThe keys expire at the end of the quarter.\nStatus: In Progress · Assignee: Theo Brandt"
const THREE_SECTIONS = "# Goals\n\nWe launch in two steps.\n\n# Steps\n\nRotate the keys, then tell everyone.\n\n# Risks\n\nNone yet.\n"

// Each is a later version of the same document, at the same moment unless it says otherwise, that leaves the title and the text as they were.
const METADATA_CHANGES: [what: string, payload: Parameters<typeof document>[1], envelope: Parameters<typeof document>[2]][] = [
  ["its link", { url: "https://docs.example.test/moved/doc-1" }, {}],
  ["its visibility", {}, { visibility: "private" }],
  ["its time", {}, { occurredAt: at(30) }]
]

interface Written {
  rowid: number
  id: string
  ordinal: number
  textHash: string
  metaHash: string
  derivationId: string
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** What tells whether a chunk's row was written: where it is, and what it says it holds. */
function written(bench: Bench): Written[] {
  return bench.db.all<Written>(
    `SELECT rowid, id, ordinal, text_hash AS textHash, meta_hash AS metaHash, derivation_id AS derivationId
     FROM chunk ORDER BY unit_key, ordinal`
  )
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(bench: Bench): number {
  return bench.db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

function texts(bench: Bench, unitKey: string): string[] {
  return storedChunks(bench.db)
    .filter((chunk) => chunk.unitKey === unitKey)
    .map((chunk) => chunk.text)
}

type OfChunk = [ordinal: number, objectId: string]

/** What a cut told of: the unit's key and its kind. */
type Told = [unitKey: string, kind: UnitKind | undefined]

/** A cut's seams that keep, in `told`, what each cut tells of. */
function telling(bench: Bench, told: Told[]): DeriveSeams {
  return { ...bench, onCut: ({ unitKey }, kind) => void told.push([unitKey, kind]) }
}

/** Cuts every unit that is queued, as `deriveQueued` does, and returns what the cuts told of in the order of the units' keys. */
async function cutTelling(bench: Bench): Promise<Told[]> {
  const told: Told[] = []
  await drain(bench, derivationHandlers(telling(bench, told)), { ignoreDelays: true })
  return told.toSorted(([first], [second]) => (first < second ? -1 : 1))
}

/** The objects the spans of a unit's chunks name, each beside the place of its chunk in the unit. */
function cutFrom(bench: Bench, unitKey: string): OfChunk[] {
  return bench.db
    .all<{ ordinal: number; objectId: string }>(
      `SELECT DISTINCT c.ordinal, span.value ->> 'objectId' AS objectId FROM chunk c, json_each(c.spans_json) AS span
       WHERE c.unit_key = ? ORDER BY c.ordinal, objectId`,
      unitKey
    )
    .map(({ ordinal, objectId }) => [ordinal, objectId])
}

/** The objects the store says a unit's chunks name, each beside the place of its chunk in the unit. */
function named(bench: Bench, unitKey: string): OfChunk[] {
  return bench.db
    .all<{ ordinal: number; objectId: string }>(
      `SELECT c.ordinal, o.object_id AS objectId FROM chunk c JOIN chunk_object o ON o.chunk_rowid = c.rowid
       WHERE c.unit_key = ? ORDER BY c.ordinal, o.object_id`,
      unitKey
    )
    .map(({ ordinal, objectId }) => [ordinal, objectId])
}

describe("deriveUnit", () => {
  test("cuts a unit's live members into chunks, each with its identity, its hashes, its spans and where it came from", () => {
    const bench = openBench()
    const event = issue("issue-1")
    append(bench, [event])

    expect(deriveUnit(bench, ISSUE_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 0 })

    const title = "ENG-142 Rotate the signing keys"
    const url = "https://tracker.example.test/issue/issue-1"
    expect(rows(bench.db, "chunk")).toEqual([
      {
        rowid: 1,
        id: sha256(JSON.stringify([ACCOUNT, "linear", "object:issue-1", 0])),
        account_id: ACCOUNT,
        source: "linear",
        unit_key: "object:issue-1",
        ordinal: 0,
        unit_kind: "issue",
        title,
        text: ISSUE_TEXT,
        spans_json: JSON.stringify([{ objectId: "issue-1", eventSeq: 1, start: 0, end: ISSUE_TEXT.length }]),
        text_hash: sha256(`${title}\n${ISSUE_TEXT}`),
        meta_hash: sha256(JSON.stringify([title, url, at(0), "public"])),
        url,
        ts: at(0),
        visibility: "public",
        derivation_id: sha256(JSON.stringify([CHUNKER_VERSION, eventIdOf(ACCOUNT, event)])),
        title_object_id: null
      }
    ])
  })

  test("deriving a second time writes nothing: every row stays where it is, as it is", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday. ".repeat(140) }),
      message("m3", { parentId: "m1", createdAt: at(2), text: "Tuesday works better. ".repeat(90) }),
      issue("issue-1"),
      document("doc-1", { text: THREE_SECTIONS }),
      line(0),
      line(1)
    ])
    await deriveQueued(bench)
    const before = written(bench)
    const changesBefore = changes(bench)

    const again = [THREAD_UNIT, ISSUE_UNIT, DOCUMENT_UNIT, { accountId: ACCOUNT, source: "meeting", unitKey: "meeting:meeting-1:0" }].map(
      (unit) => deriveUnit(bench, unit)
    )

    expect(before.length).toBeGreaterThan(6)
    // The thread is four chunks: its root, its first reply, and its second reply in two pieces.
    expect(again).toEqual([
      { written: 0, deleted: 0, unchanged: 4 },
      { written: 0, deleted: 0, unchanged: 1 },
      { written: 0, deleted: 0, unchanged: 3 },
      { written: 0, deleted: 0, unchanged: 1 }
    ])
    expect(written(bench)).toEqual(before)
    expect(changes(bench)).toBe(changesBefore)
  })

  test("an edit rewrites its chunk in the row the chunk already had", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), document("doc-1")])
    // The issue's chunk is written first, so a row put in its place afterwards could not get the same number by chance.
    deriveUnit(bench, ISSUE_UNIT)
    deriveUnit(bench, DOCUMENT_UNIT)
    const before = written(bench)

    append(bench, [issue("issue-1", { text: "The keys expire on Friday." }, { occurredAt: at(30) })])
    expect(deriveUnit(bench, ISSUE_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 0 })

    const [documentChunk, issueChunk] = written(bench)
    expect(before.map((chunk) => chunk.rowid)).toEqual([2, 1])
    expect(documentChunk).toEqual(before[0])
    expect(issueChunk).toMatchObject({ rowid: 1, id: before[1]?.id })
    expect(issueChunk?.textHash).not.toBe(before[1]?.textHash)
    expect(texts(bench, "object:issue-1")).toEqual([ISSUE_TEXT.replace("at the end of the quarter", "on Friday")])
  })

  test("a change that leaves the title and the text alone changes the metadata hash only", async () => {
    const bench = openBench()
    append(bench, [document("doc-1")])
    await deriveQueued(bench)
    const [before] = written(bench)

    append(bench, [document("doc-1", {}, { occurredAt: at(30), visibility: "private" })])
    expect(deriveUnit(bench, DOCUMENT_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 0 })

    const [after] = written(bench)
    expect(after).toMatchObject({ rowid: before?.rowid, id: before?.id, textHash: before?.textHash })
    expect(after?.metaHash).not.toBe(before?.metaHash)
    expect(bench.db.get("SELECT ts, visibility FROM chunk")).toEqual({ ts: at(30), visibility: "private" })
  })

  test("a change of the title alone changes the text hash too: the hash is of what a chunk is embedded as, its title and its text", async () => {
    const bench = openBench()
    append(bench, [document("doc-1")])
    await deriveQueued(bench)
    const [before] = written(bench)
    const text = texts(bench, "doc:doc-1")[0] ?? ""

    append(bench, [document("doc-1", { title: "Launch plan, second draft" }, { occurredAt: at(30) })])
    expect(deriveUnit(bench, DOCUMENT_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 0 })

    const [after] = written(bench)
    expect(after).toMatchObject({ rowid: before?.rowid, id: before?.id, textHash: sha256(`Launch plan, second draft\n${text}`) })
    expect(after?.textHash).not.toBe(before?.textHash)
    expect(texts(bench, "doc:doc-1")).toEqual([text])
    expect(bench.db.get("SELECT title FROM chunk")).toEqual({ title: "Launch plan, second draft" })
  })

  test.each(METADATA_CHANGES)("a chunk is written again when only %s changed, and keeps its text hash", (_what, payload, envelope) => {
    const bench = openBench()
    append(bench, [document("doc-1", {}, { sourceVersion: "v1" })])
    deriveUnit(bench, DOCUMENT_UNIT)
    const [before] = written(bench)

    append(bench, [document("doc-1", payload, { sourceVersion: "v2", ...envelope })])
    expect(deriveUnit(bench, DOCUMENT_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 0 })

    const [after] = written(bench)
    expect(after).toMatchObject({ rowid: before?.rowid, id: before?.id, textHash: before?.textHash })
    expect(after?.metaHash).not.toBe(before?.metaHash)
  })

  test("a chunk whose text and metadata stay the same is not written, though another chunk of its unit is", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday. ".repeat(140) }),
      message("m4", { parentId: "m1", createdAt: at(9), text: "Agreed." })
    ])
    await deriveQueued(bench)
    const before = written(bench)

    // It was written before the newest reply, so the thread's time stays what it was.
    append(bench, [message("m3", { parentId: "m1", createdAt: at(5), text: "Tuesday works better." })])
    expect(deriveUnit(bench, THREAD_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 2 })

    const after = written(bench)
    expect(before).toHaveLength(3)
    expect(after.slice(0, 2)).toEqual(before.slice(0, 2))
    expect(after[2]).toMatchObject({ rowid: before[2]?.rowid, id: before[2]?.id, metaHash: before[2]?.metaHash })
    expect(after[2]?.derivationId).not.toBe(before[2]?.derivationId)
    expect(texts(bench, "thread:m1")[2]).toBe(
      "Maya Okafor (2026-10-10 09:05): Tuesday works better.\nMaya Okafor (2026-10-10 09:09): Agreed."
    )
  })

  test("asked to rewrite, writes every chunk again in the row it has, also one whose hashes say it is what it was", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), document("doc-1", { text: THREE_SECTIONS })])
    await deriveQueued(bench)
    const before = rows(bench.db, "chunk")
    // The row now says something else than its hashes do, which a derivation that goes by the hashes cannot see.
    bench.db.run("UPDATE chunk SET title = 'Okapi notes', text = 'Nothing of the plan.' WHERE unit_key = 'doc:doc-1' AND ordinal = 1")

    const trusting = deriveUnit(bench, DOCUMENT_UNIT)
    const stillFound = search(bench.db, "okapi")
    const rewriting = deriveUnit(bench, DOCUMENT_UNIT, { rewrite: true })

    expect([trusting, stillFound]).toEqual([{ written: 0, deleted: 0, unchanged: 3 }, ["Nothing of the plan."]])
    expect(rewriting).toEqual({ written: 3, deleted: 0, unchanged: 0 })
    expect(before).toHaveLength(4)
    expect(rows(bench.db, "chunk")).toEqual(before)
    expect([search(bench.db, "okapi"), search(bench.db, "everyone")]).toEqual([[], [texts(bench, "doc:doc-1")[1]]])
    expect(texts(bench, "doc:doc-1")[1]).toContain("Rotate the keys, then tell everyone.")
    assertIndexInStep(bench.db)
  })

  test("a newer version that says the same renews which version its chunk was cut from, and nothing else of the chunk", async () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { createdAt: at(5), text: "Is staging ready?" })])
    await deriveQueued(bench)
    const before = { row: bench.db.get("SELECT * FROM chunk"), index: bench.db.all("SELECT * FROM chunk_fts_data") }

    // The same wording under a later version, older than the window's newest message: the window's time stays what it was.
    const again = message("m1", {}, { occurredAt: at(3) })
    append(bench, [again])
    expect(deriveUnit(bench, { accountId: ACCOUNT, source: "slack", unitKey: WINDOW_KEY })).toEqual({
      written: 0,
      deleted: 0,
      unchanged: 1
    })

    const eventIds = [eventIdOf(ACCOUNT, again), eventIdOf(ACCOUNT, message("m2", { createdAt: at(5) }))].sort()
    const [first, second] = [
      "Maya Okafor (2026-10-10 09:00): The rollout starts on Monday.",
      "Maya Okafor (2026-10-10 09:05): Is staging ready?"
    ]
    expect(bench.db.get("SELECT * FROM chunk")).toEqual({
      ...before.row,
      spans_json: JSON.stringify([
        { objectId: "m1", eventSeq: 3, start: 0, end: first.length },
        { objectId: "m2", eventSeq: 2, start: first.length + 1, end: first.length + 1 + second.length }
      ]),
      derivation_id: sha256(JSON.stringify([CHUNKER_VERSION, ...eventIds]))
    })
    expect(bench.db.all("SELECT * FROM chunk_fts_data")).toEqual(before.index)
    assertIndexInStep(bench.db)
  })

  test("a unit that got shorter loses the chunks past its new end", async () => {
    const bench = openBench()
    append(bench, [document("doc-1", { text: THREE_SECTIONS })])
    await deriveQueued(bench)
    const before = storedChunks(bench.db)

    append(bench, [document("doc-1", { text: "# Goals\n\nWe launch in one step.\n" }, { occurredAt: at(30) })])
    expect(deriveUnit(bench, DOCUMENT_UNIT)).toEqual({ written: 1, deleted: 2, unchanged: 0 })

    expect(before.map((chunk) => chunk.title)).toEqual(["Launch plan › Goals", "Launch plan › Steps", "Launch plan › Risks"])
    expect(storedChunks(bench.db)).toEqual([
      {
        rowid: before[0]?.rowid,
        unitKey: "doc:doc-1",
        ordinal: 0,
        title: "Launch plan › Goals",
        text: "# Goals\n\nWe launch in one step.\n"
      }
    ])
  })

  test("chunks written by one derivation carry its id: the events it was built from and the chunker's version", () => {
    const bench = openBench()
    const root = message("m1", { text: "When does the rollout start?" })
    const reply = message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday. ".repeat(200) })
    append(bench, [reply, root])

    deriveUnit(bench, THREAD_UNIT)

    const ids = written(bench).map((chunk) => chunk.derivationId)
    const eventIds = [eventIdOf(ACCOUNT, root), eventIdOf(ACCOUNT, reply)].sort()
    expect(ids).toHaveLength(3)
    expect(new Set(ids)).toEqual(new Set([sha256(JSON.stringify([CHUNKER_VERSION, ...eventIds]))]))
  })

  test("keeps accounts and sources apart, though their objects share an id", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [issue("issue-1", { title: "Rotate the signing keys" })])
    append(bench, [issue("issue-1", { title: "Order the new badges" })], { accountId: OTHER_ACCOUNT })
    append(bench, [issue("issue-1", { title: "Fix the flaky test" }, { source: "github" })])

    deriveUnit(bench, ISSUE_UNIT)
    deriveUnit(bench, { ...ISSUE_UNIT, accountId: OTHER_ACCOUNT })
    deriveUnit(bench, { ...ISSUE_UNIT, source: "github" })

    expect(bench.db.all("SELECT account_id AS accountId, source, title FROM chunk ORDER BY rowid")).toEqual([
      { accountId: ACCOUNT, source: "linear", title: "ENG-142 Rotate the signing keys" },
      { accountId: OTHER_ACCOUNT, source: "linear", title: "ENG-142 Order the new badges" },
      { accountId: ACCOUNT, source: "github", title: "ENG-142 Fix the flaky test" }
    ])
    expect(new Set(written(bench).map((chunk) => chunk.id)).size).toBe(3)
  })

  test("cuts nothing for an account that is being removed, asked to rewrite or not, and leaves the chunks its units still have", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), document("doc-1", { text: THREE_SECTIONS })])
    await deriveQueued(bench)
    append(bench, [issue("issue-1", { text: "The keys were rotated." }, { occurredAt: at(5) })])
    disconnectAccount(bench, ACCOUNT)
    const before = rows(bench.db, "chunk")
    const writes = changes(bench)

    const derived = [
      deriveUnit(bench, ISSUE_UNIT),
      deriveUnit(bench, DOCUMENT_UNIT, { rewrite: true }),
      deriveUnit(bench, { ...ISSUE_UNIT, unitKey: "object:never-written" })
    ]

    expect(derived).toEqual([
      { written: 0, deleted: 0, unchanged: 0 },
      { written: 0, deleted: 0, unchanged: 0 },
      { written: 0, deleted: 0, unchanged: 0 }
    ])
    expect(before).toHaveLength(4)
    expect(rows(bench.db, "chunk")).toEqual(before)
    expect(changes(bench)).toBe(writes)
  })

  test("refuses a unit key of no known form, without repeating it", () => {
    const bench = openBench()

    expect(() => deriveUnit(bench, { ...ISSUE_UNIT, unitKey: "note:/Users/someone/Private plan.md" })).toThrow(KurokoError)
    expect(() => deriveUnit(bench, { ...ISSUE_UNIT, unitKey: "note:/Users/someone/Private plan.md" })).toThrow(
      "a unit key has none of the known forms"
    )
  })
})

describe("the objects a unit's chunks name", () => {
  test("every chunk of a thread names its first message, the ones that hold none of its text through their title", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday. ".repeat(140) }),
      message("m3", { parentId: "m1", createdAt: at(2), text: "Tuesday works better. ".repeat(70) })
    ])

    await deriveQueued(bench)

    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual(
      Array.from({ length: 3 }, () => "#launch: When does the rollout start?")
    )
    expect(cutFrom(bench, "thread:m1")).toEqual([
      [0, "m1"],
      [1, "m2"],
      [2, "m3"]
    ])
    expect(named(bench, "thread:m1")).toEqual([
      [0, "m1"],
      [1, "m1"],
      [1, "m2"],
      [2, "m1"],
      [2, "m3"]
    ])
  })

  test("a comment's chunk names what it was made on while its title does, and under the bare title the comment alone", async () => {
    const bench = openBench()
    append(bench, [comment("c1", { parentId: "issue-1" })])
    await deriveQueued(bench)
    const alone = { titles: storedChunks(bench.db).map((chunk) => chunk.title), named: named(bench, "object:c1") }

    append(bench, [issue("issue-1")])
    await deriveQueued(bench)

    expect(alone).toEqual({ titles: ["Comment"], named: [[0, "c1"]] })
    expect(cutFrom(bench, "object:c1")).toEqual([[0, "c1"]])
    expect(named(bench, "object:c1")).toEqual([
      [0, "c1"],
      [0, "issue-1"]
    ])
    expect(named(bench, "object:issue-1")).toEqual([[0, "issue-1"]])
  })

  test("a comment moved to another item and cut again names the second, and the first no longer", async () => {
    const bench = openBench()
    append(bench, [
      issue("issue-1"),
      issue("issue-2", { key: "ENG-143", title: "Order the new badges" }),
      comment("c1", { parentId: "issue-1" })
    ])
    await deriveQueued(bench)
    const before = named(bench, "object:c1")

    append(bench, [comment("c1", { parentId: "issue-2" }, { occurredAt: at(30) })])
    await deriveQueued(bench)

    expect(before).toEqual([
      [0, "c1"],
      [0, "issue-1"]
    ])
    expect(named(bench, "object:c1")).toEqual([
      [0, "c1"],
      [0, "issue-2"]
    ])
  })

  test("a thread's first message that arrives after a reply said the same words is named by the chunks that stay as they are, too", async () => {
    const bench = openBench()
    const words = "When does the rollout start?"
    append(bench, [
      message("m2", { parentId: "m1", createdAt: at(1), text: words }),
      message("m3", { parentId: "m1", createdAt: at(2), text: "Tuesday works better. ".repeat(90) })
    ])
    await deriveQueued(bench)
    const before = { rows: written(bench), named: named(bench, "thread:m1") }

    // It is older than the replies and has no link: the thread keeps its title, its time and its link, and so the two later chunks.
    append(bench, [message("m1", { url: null, text: words })])
    expect(deriveUnit(bench, THREAD_UNIT)).toEqual({ written: 1, deleted: 0, unchanged: 2 })

    const after = written(bench)
    expect(before.named).toEqual([
      [0, "m2"],
      [1, "m2"],
      [1, "m3"],
      [2, "m2"],
      [2, "m3"]
    ])
    expect(after.slice(1)).toMatchObject(
      before.rows.slice(1).map(({ rowid, id, textHash, metaHash }) => ({ rowid, id, textHash, metaHash }))
    )
    expect(cutFrom(bench, "thread:m1")).toEqual([
      [0, "m1"],
      [0, "m2"],
      [1, "m3"],
      [2, "m3"]
    ])
    expect(named(bench, "thread:m1")).toEqual([
      [0, "m1"],
      [0, "m2"],
      [1, "m1"],
      [1, "m3"],
      [2, "m1"],
      [2, "m3"]
    ])
  })
})

describe("deriving what was removed", () => {
  test("a tombstone has taken the object's chunks before its unit is derived, which writes none, and the log keeps its rows without their content", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), document("doc-1")])
    await deriveQueued(bench)
    const before = storedChunks(bench.db).map((chunk) => chunk.unitKey)

    append(bench, [removal("tombstone", issue("issue-1"), at(30))])
    const beforeDerivation = storedChunks(bench.db).map((chunk) => chunk.unitKey)
    const derived = await deriveQueued(bench)

    expect(before).toEqual(["doc:doc-1", "object:issue-1"])
    expect(beforeDerivation).toEqual(["doc:doc-1"])
    expect(derived).toEqual({ done: 1, failed: 0 })
    expect(storedChunks(bench.db).map((chunk) => chunk.unitKey)).toEqual(["doc:doc-1"])
    expect(storedEvents(bench.db)).toMatchObject([
      { seq: 1, objectId: "issue-1", op: "upsert", payload: null },
      { seq: 2, objectId: "doc-1", op: "upsert", payload: { title: "Launch plan" } },
      { seq: 3, objectId: "issue-1", op: "tombstone", payload: null }
    ])
    expect(search(bench.db, "signing")).toEqual([])
  })

  test("a deleted message leaves its thread, and the rest of the thread stays", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "On Monday." }),
      message("m3", { parentId: "m1", createdAt: at(2), text: "The password is hunter2." })
    ])
    await deriveQueued(bench)

    append(bench, [removal("tombstone", message("m3"), at(3))])
    await deriveQueued(bench)

    expect(texts(bench, "thread:m1")).toEqual([
      "Maya Okafor (2026-10-10 09:00): When does the rollout start?\nMaya Okafor (2026-10-10 09:01): On Monday."
    ])
    expect(search(bench.db, "hunter2")).toEqual([])
  })

  test("a deleted root leaves its thread's title too: the oldest reply stands in for it", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "The password is hunter2." }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "Please delete that." })
    ])
    await deriveQueued(bench)
    const before = storedChunks(bench.db).map((chunk) => chunk.title)

    append(bench, [removal("tombstone", message("m1"), at(3))])
    await deriveQueued(bench)

    expect(before).toEqual(["#launch: The password is hunter2."])
    expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.title, chunk.text])).toEqual([
      ["thread:m1", "#launch: Please delete that.", "Maya Okafor (2026-10-10 09:01): Please delete that."]
    ])
    expect(search(bench.db, "hunter2")).toEqual([])
  })

  test("a deleted issue takes its comments out of the index with it, and a later version of a comment is cut under no name of it", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), comment("c1", { parentId: "issue-1" })])
    await deriveQueued(bench)
    const before = search(bench.db, "signing").length

    append(bench, [removal("tombstone", issue("issue-1"), at(30))])
    const straightAfter = storedChunks(bench.db)
    await deriveQueued(bench)
    const afterTheCut = storedChunks(bench.db)
    append(bench, [comment("c1", { parentId: "issue-1", text: "The staging keys are done and checked." }, { occurredAt: at(31) })])
    await deriveQueued(bench)

    expect(before).toBe(2)
    expect([straightAfter, afterTheCut]).toEqual([[], []])
    expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.title])).toEqual([["object:c1", "Comment"]])
    expect(search(bench.db, "signing")).toEqual([])
  })

  test("a deleted issue takes its comments out of sight with it also where the deletion names a kind that has no comments", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), comment("c1", { parentId: "issue-1" })])
    await deriveQueued(bench)
    const before = search(bench.db, "signing").length

    append(bench, [removal("tombstone", message("issue-1", {}, { source: "linear" }), at(30))])
    await deriveQueued(bench)

    expect(before).toBe(2)
    // A removal says nothing of what its object is: the issue's head does, and an issue's live comments go out of sight with it.
    expect(storedChunks(bench.db)).toEqual([])
    expect(search(bench.db, "signing")).toEqual([])
  })

  test("an absent object loses its chunks and keeps its content, and a later version brings the chunks back", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    await deriveQueued(bench)

    append(bench, [removal("absent", issue("issue-1"), at(30))])
    await deriveQueued(bench)
    const whileAbsent = { chunks: storedChunks(bench.db), firstPayload: storedEvents(bench.db)[0]?.payload }
    append(bench, [issue("issue-1", {}, { occurredAt: at(60) })])
    await deriveQueued(bench)

    expect(whileAbsent).toMatchObject({ chunks: [], firstPayload: { title: "Rotate the signing keys" } })
    expect(texts(bench, "object:issue-1")).toEqual([ISSUE_TEXT])
  })
})

describe("deriving messages", () => {
  test("waits until a unit of messages has been quiet for ten seconds", async () => {
    const bench = openBench()
    const handlers = derivationHandlers(bench)
    append(bench, [message("m1")])
    bench.clock.advance(6 * SECOND)
    append(bench, [message("m2", { createdAt: at(0, 6), text: "Is staging ready?" })])

    bench.clock.advance(10 * SECOND - 1)
    const early = await drain(bench, handlers)
    bench.clock.advance(1)
    const onTime = await drain(bench, handlers)

    expect([early, onTime]).toEqual([
      { done: 0, failed: 0 },
      { done: 1, failed: 0 }
    ])
    expect(storedChunks(bench.db)).toMatchObject([
      {
        unitKey: WINDOW_KEY,
        title: "#launch, 2026-10-10 09:00",
        text: "Maya Okafor (2026-10-10 09:00): The rollout starts on Monday.\nMaya Okafor (2026-10-10 09:00): Is staging ready?"
      }
    ])
  })

  test("a deleted reply cannot be found once its deletion is stored and the queue is run, however busy its thread stays", async () => {
    const bench = openBench()
    const handlers = derivationHandlers(bench)
    append(bench, [message("m1"), message("m2", { parentId: "m1", createdAt: at(1), text: "The password is hunterzebraquark2." })])
    await deriveQueued(bench)
    const found: number[] = [search(bench.db, "hunterzebraquark2").length]

    append(bench, [removal("tombstone", message("m2"), at(2))])
    // New replies keep the thread from ever being quiet for ten seconds.
    for (let reply = 0; reply < 20; reply++) {
      await drain(bench, handlers)
      found.push(search(bench.db, "hunterzebraquark2").length)
      bench.clock.advance(9 * SECOND)
      append(bench, [message(`m-later-${reply}`, { parentId: "m1", createdAt: at(3, reply * 9) })])
    }

    expect(found).toEqual([1, ...Array.from({ length: 20 }, () => 0)])
  })

  test("a thread that never goes quiet is derived all the same: no reply stays unfound for much more than a minute", async () => {
    const bench = openBench()
    const handlers = derivationHandlers(bench)
    const unfoundFor: number[] = []

    for (let reply = 0; reply < 40; reply++) {
      append(bench, [
        message(`m-reply-${reply}`, { parentId: "m1", createdAt: at(0, reply * 9), text: `The heron count is heron${reply}.` })
      ])
      await drain(bench, handlers)
      const oldestUnfound = Array.from({ length: reply + 1 }, (_, earlier) => earlier).find(
        (earlier) => search(bench.db, `heron${earlier}`).length === 0
      )
      unfoundFor.push(oldestUnfound === undefined ? 0 : (reply - oldestUnfound) * 9)
      bench.clock.advance(9 * SECOND)
    }

    // A reply waits for the next derivation, which comes a minute after the first reply it has not seen: 54 seconds here.
    expect(Math.max(...unfoundFor)).toBe(54)
    expect(unfoundFor.filter((seconds) => seconds === 0).length).toBeGreaterThan(4)
  })

  test("a message moves from its window to its own thread when a reply arrives, and both units are derived again", async () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "When does the rollout start?" }), message("m0", { createdAt: at(2), text: "Lunch is here." })])
    await deriveQueued(bench)
    const before = storedChunks(bench.db)

    append(bench, [message("m2", { parentId: "m1", createdAt: at(20), text: "On Monday." })])
    expect(await deriveQueued(bench)).toEqual({ done: 2, failed: 0 })

    expect(before.map((chunk) => [chunk.unitKey, chunk.text])).toEqual([
      [WINDOW_KEY, "Maya Okafor (2026-10-10 09:00): When does the rollout start?\nMaya Okafor (2026-10-10 09:02): Lunch is here."]
    ])
    expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.title, chunk.text])).toEqual([
      [
        "thread:m1",
        "#launch: When does the rollout start?",
        "Maya Okafor (2026-10-10 09:00): When does the rollout start?\nMaya Okafor (2026-10-10 09:20): On Monday."
      ],
      [WINDOW_KEY, "#launch, 2026-10-10 09:00", "Maya Okafor (2026-10-10 09:02): Lunch is here."]
    ])
  })

  test("a message goes back to its window when its only reply is deleted, and the thread is gone", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      message("m2", { parentId: "m1", createdAt: at(20), text: "On Monday." })
    ])
    await deriveQueued(bench)

    append(bench, [removal("tombstone", message("m2"), at(21))])
    await deriveQueued(bench)

    expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.text])).toEqual([
      [WINDOW_KEY, "Maya Okafor (2026-10-10 09:00): When does the rollout start?"]
    ])
  })

  test("a unit whose key holds no real time fails alone, and the units beside it are derived", async () => {
    const bench = openBench()
    append(bench, [message("m1"), message("m2", { createdAt: "2026-13-45T25:61:61.000Z" })])

    expect(await deriveQueued(bench)).toEqual({ done: 1, failed: 5 })

    expect(storedChunks(bench.db).map((chunk) => chunk.unitKey)).toEqual([WINDOW_KEY])
    expect(bench.db.all("SELECT status, attempts, last_error AS lastError FROM job")).toEqual([
      { status: "failed", attempts: 5, lastError: "KurokoError" }
    ])
  })

  test("a window holds the messages of its fifteen minutes and its channel, and no reply", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { createdAt: at(14, 59), text: "Last of the first window." }),
      message("m2", { createdAt: at(15), text: "First of the second window." }),
      message("m3", { createdAt: at(16), text: "In another channel.", containerId: "C-random", containerName: "random" }),
      message("m4", { createdAt: at(17), text: "A reply.", parentId: "m2" })
    ])
    await deriveQueued(bench)

    expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.text])).toEqual([
      ["thread:m2", "Maya Okafor (2026-10-10 09:15): First of the second window.\nMaya Okafor (2026-10-10 09:17): A reply."],
      [`window:C-launch:${at(0)}`, "Maya Okafor (2026-10-10 09:14): Last of the first window."],
      [`window:C-random:${at(15)}`, "Maya Okafor (2026-10-10 09:16): In another channel."]
    ])
  })
})

describe("deriving the other kinds", () => {
  test("a comment's chunk names what it was made on, also when that arrives later or is renamed", async () => {
    const bench = openBench()
    const titles = () => bench.db.all<{ title: string }>("SELECT title FROM chunk WHERE unit_kind = 'comment'").map((chunk) => chunk.title)

    append(bench, [comment("c1", { parentId: "issue-1" })])
    await deriveQueued(bench)
    const alone = titles()
    append(bench, [issue("issue-1")])
    await deriveQueued(bench)
    const withParent = titles()
    append(bench, [issue("issue-1", { title: "Rotate every signing key" }, { occurredAt: at(30) })])
    await deriveQueued(bench)

    expect([alone, withParent, titles()]).toEqual([
      ["Comment"],
      ["Comment on ENG-142 Rotate the signing keys"],
      ["Comment on ENG-142 Rotate every signing key"]
    ])
    expect(texts(bench, "object:c1")).toEqual(["Priya Raman (2026-10-10 09:00): The staging keys are done."])
  })

  test("a comment's derivation names the version of its parent it took the title from", async () => {
    const bench = openBench()
    const remark = comment("c1", { parentId: "issue-1" })
    const parent = issue("issue-1")
    append(bench, [remark, parent])
    await deriveQueued(bench)

    const eventIds = [eventIdOf(ACCOUNT, remark), eventIdOf(ACCOUNT, parent)].sort()
    expect(bench.db.get("SELECT derivation_id AS derivationId FROM chunk WHERE unit_kind = 'comment'")).toEqual({
      derivationId: sha256(JSON.stringify([CHUNKER_VERSION, ...eventIds]))
    })
  })

  test("a document's chunks follow its headings", async () => {
    const bench = openBench()
    append(bench, [document("doc-1", { text: THREE_SECTIONS })])
    await deriveQueued(bench)

    expect(storedChunks(bench.db).map((chunk) => [chunk.ordinal, chunk.title, chunk.text])).toEqual([
      [0, "Launch plan › Goals", "# Goals\n\nWe launch in two steps.\n\n"],
      [1, "Launch plan › Steps", "# Steps\n\nRotate the keys, then tell everyone.\n\n"],
      [2, "Launch plan › Risks", "# Risks\n\nNone yet.\n"]
    ])
  })

  test("a document with a title and no text keeps one chunk and is found by its title, as one holding only a line break is", async () => {
    const bench = openBench()
    append(bench, [
      document("doc-1", { title: "Quarterly pineapple plan", text: "" }),
      document("doc-2", { title: "Quarterly papaya plan", text: "\n" })
    ])
    await deriveQueued(bench)
    const found = [search(bench.db, "pineapple"), search(bench.db, "papaya")]

    append(bench, [document("doc-2", { title: "Quarterly papaya plan", text: "" }, { occurredAt: at(30) })])
    await deriveQueued(bench)

    expect(found).toEqual([[""], ["\n"]])
    expect(search(bench.db, "papaya")).toEqual([""])
    expect(storedChunks(bench.db).map((chunk) => [chunk.unitKey, chunk.ordinal, chunk.title, chunk.text])).toEqual([
      ["doc:doc-1", 0, "Quarterly pineapple plan", ""],
      ["doc:doc-2", 0, "Quarterly papaya plan", ""]
    ])
    assertIndexInStep(bench.db)
  })

  test("a meeting's lines are grouped eight at a time, in the order they were spoken", async () => {
    const bench = openBench()
    append(
      bench,
      [17, 3, 16, 9, 8, 0, 1, 2, 4, 5, 6, 7, 10, 11, 12, 13, 14, 15].map((seq) => line(seq))
    )
    await deriveQueued(bench)

    const chunks = storedChunks(bench.db)
    expect(chunks.map((chunk) => [chunk.unitKey, chunk.title, chunk.text.split("\n").length])).toEqual([
      ["meeting:meeting-1:0", "Launch review, 2026-10-10", 8],
      ["meeting:meeting-1:1", "Launch review, 2026-10-10", 8],
      ["meeting:meeting-1:2", "Launch review, 2026-10-10", 2]
    ])
    expect(chunks[1]?.text.split("\n").slice(0, 3)).toEqual([
      "You (0:40): This is line 8.",
      "Them (0:45): This is line 9.",
      "You (0:50): This is line 10."
    ])
    expect(chunks[2]?.text).toBe("You (1:20): This is line 16.\nThem (1:25): This is line 17.")
  })

  test("a meeting's window is found among the lines of other meetings and other windows", () => {
    const bench = openBench()
    append(bench, [
      line(8),
      line(9, { text: "Corrected: this is line 9." }, { occurredAt: at(5) }),
      line(9),
      line(8, { meetingId: "meeting-2" }),
      line(3)
    ])

    deriveUnit(bench, { accountId: ACCOUNT, source: "meeting", unitKey: "meeting:meeting-1:1" })

    expect(storedChunks(bench.db).map((chunk) => chunk.text)).toEqual([
      "You (0:40): This is line 8.\nThem (0:45): Corrected: this is line 9."
    ])
  })

  test("a person is cut into no chunk: deriving a unit named after one writes nothing, deletes nothing and does not throw", async () => {
    const bench = openBench()
    append(bench, [person("u-maya"), issue("issue-1")])
    const namedAfter = (form: string) => ({ accountId: ACCOUNT, source: "linear", unitKey: `${form}:linear:user:u-maya` })

    const derived = ["object", "doc", "thread"].map((form) => deriveUnit(bench, namedAfter(form)))
    await deriveQueued(bench)

    expect(derived).toEqual([
      { written: 0, deleted: 0, unchanged: 0 },
      { written: 0, deleted: 0, unchanged: 0 },
      { written: 0, deleted: 0, unchanged: 0 }
    ])
    expect(storedChunks(bench.db).map((chunk) => chunk.unitKey)).toEqual(["object:issue-1"])
  })
})

describe("what a cut tells of", () => {
  test("tells of a unit once for a cut that wrote chunks of it, with its kind, and never for a cut that changed nothing of it", async () => {
    const bench = openBench()
    append(bench, [document("doc-1", { text: THREE_SECTIONS }), issue("issue-1")])

    const first = await cutTelling(bench)
    const again: Told[] = []
    for (const unit of [DOCUMENT_UNIT, ISSUE_UNIT]) deriveUnit(telling(bench, again), unit)
    // The same words under a later version: the chunk only says anew which version it was cut from.
    append(bench, [issue("issue-1", {}, { sourceVersion: "v2" })])
    const sameWords = await cutTelling(bench)

    expect(first).toEqual([
      ["doc:doc-1", "document"],
      ["object:issue-1", "issue"]
    ])
    expect([again, sameWords]).toEqual([[], []])
  })

  test("tells of a unit whose cut only deleted chunks of it, with its kind", async () => {
    const bench = openBench()
    append(bench, [document("doc-1", { text: THREE_SECTIONS })])
    await deriveQueued(bench)
    // Its first section as it was, at the same time: that chunk stays as it is, and the two after it go.
    append(bench, [document("doc-1", { text: "# Goals\n\nWe launch in two steps.\n\n" }, { sourceVersion: "v2" })])
    const told: Told[] = []

    const cut = deriveUnit(telling(bench, told), DOCUMENT_UNIT)

    expect(cut).toEqual({ written: 0, deleted: 2, unchanged: 1 })
    expect(told).toEqual([["doc:doc-1", "document"]])
  })

  test("tells of a unit it finds with no live member with no kind, whatever it deleted: a deletion, an absence and a message gone to its thread", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), message("m1"), comment("c1", { parentId: "doc-9" })])
    await deriveQueued(bench)
    append(bench, [
      removal("tombstone", issue("issue-1"), at(30)),
      removal("absent", comment("c1"), at(30)),
      message("m2", { parentId: "m1", createdAt: at(20), text: "On Monday." })
    ])
    const beforeTheCut = storedChunks(bench.db).map((chunk) => chunk.unitKey)

    const told = await cutTelling(bench)

    // The deletion and the absence took their objects' chunks in their own transactions: their cuts delete nothing.
    expect(beforeTheCut).toEqual([WINDOW_KEY])
    expect(told).toEqual([
      ["object:c1", undefined],
      ["object:issue-1", undefined],
      ["thread:m1", "thread"],
      [WINDOW_KEY, undefined]
    ])
  })

  test("tells inside the cut's transaction: what fails there leaves the unit's chunks as they were", () => {
    const bench = openBench()
    append(bench, [issue("issue-1")])
    const refusing: DeriveSeams = {
      ...bench,
      onCut: () => {
        throw new KurokoError("refused by the test")
      }
    }

    expect(() => deriveUnit(refusing, ISSUE_UNIT)).toThrow("refused by the test")

    expect(storedChunks(bench.db)).toEqual([])
  })
})

describe("the full-text index", () => {
  test("stays in step with the chunks through inserts, edits and deletes", async () => {
    const bench = openBench()
    append(bench, [
      message("m1", { text: "When does the rollout start?" }),
      issue("issue-1"),
      document("doc-1", { text: THREE_SECTIONS }),
      line(0),
      line(1)
    ])
    await deriveQueued(bench)
    assertIndexInStep(bench.db)
    const inserted = storedChunks(bench.db).length

    append(bench, [
      issue("issue-1", { title: "Rotate every signing key", text: "The keys expire on Friday." }, { occurredAt: at(30) }),
      document("doc-1", { text: "# Goals\n\nWe launch in one step.\n" }, { occurredAt: at(30) }),
      message("m2", { parentId: "m1", createdAt: at(20), text: "On Monday." })
    ])
    await deriveQueued(bench)
    assertIndexInStep(bench.db)
    const edited = storedChunks(bench.db).length

    append(bench, [
      removal("tombstone", issue("issue-1"), at(40)),
      removal("absent", document("doc-1"), at(40)),
      removal("tombstone", line(1), at(40))
    ])
    await deriveQueued(bench)
    assertIndexInStep(bench.db)

    expect([inserted, edited, storedChunks(bench.db).length]).toEqual([6, 4, 2])
  })

  test("finds a chunk by the words it holds now, in its text or its title, and no longer by the words it lost", async () => {
    const bench = openBench()
    append(bench, [issue("issue-1"), document("doc-1", { text: THREE_SECTIONS })])
    await deriveQueued(bench)
    const before = { quarter: search(bench.db, "quarter"), key: search(bench.db, "title:signing"), risks: search(bench.db, "risks") }

    append(bench, [issue("issue-1", { title: "Order the new badges", text: "The badges arrive on Friday." }, { occurredAt: at(30) })])
    await deriveQueued(bench)

    expect(before).toEqual({ quarter: [ISSUE_TEXT], key: [ISSUE_TEXT], risks: ["# Risks\n\nNone yet.\n"] })
    expect(search(bench.db, "quarter")).toEqual([])
    expect(search(bench.db, "title:signing")).toEqual([])
    expect(search(bench.db, "friday")).toEqual([
      "Order the new badges\nThe badges arrive on Friday.\nStatus: In Progress · Assignee: Theo Brandt"
    ])
  })
})

describe("derivationHandlers", () => {
  test("derives the unit a queued job names", async () => {
    const bench = openBench()
    enqueue(bench, { kind: DERIVE_JOB, key: "by-hand", payload: ISSUE_UNIT })
    append(bench, [issue("issue-1")])
    bench.db.run("DELETE FROM job WHERE key <> ?", "by-hand")

    expect(await drain(bench, derivationHandlers(bench))).toEqual({ done: 1, failed: 0 })

    expect(texts(bench, "object:issue-1")).toEqual([ISSUE_TEXT])
  })

  test("a job whose payload does not name a unit fails, and is kept for another try", async () => {
    const bench = openBench()
    enqueue(bench, { kind: DERIVE_JOB, key: "by-hand", payload: { ...ISSUE_UNIT, unitKey: 7 } })

    expect(await drain(bench, derivationHandlers(bench))).toEqual({ done: 0, failed: 1 })

    expect(bench.db.get("SELECT status, attempts, last_error AS lastError FROM job")).toEqual({
      status: "pending",
      attempts: 1,
      lastError: "ZodError"
    })
  })
})
