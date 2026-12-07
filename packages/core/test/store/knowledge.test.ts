import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { insertAccount } from "../../src/store/accounts"
import { openDatabase, type Db } from "../../src/store/database"
import {
  erasePayloadsBefore,
  hasContentOfAnotherKind,
  insertEvent,
  keptVersions,
  liveComments,
  liveCommentVersions,
  liveMessagesCreated,
  liveName,
  liveObject,
  livePlacements,
  liveThread,
  liveTranscriptLines,
  newestVersion,
  readPlacement,
  writeHead,
  type EventOp,
  type Visibility
} from "../../src/store/events"
import { migrate, schemaVersion } from "../../src/store/migrate"
import { MIGRATIONS } from "../../src/store/migrations"
import { readSetting, writeSetting } from "../../src/store/settings"
import { MemoryLogger } from "../../src/testing/index"
import { closing, planOf, tempDir } from "./support"

const SETTINGS_ONLY = MIGRATIONS.slice(0, 1)
const WITH_KNOWLEDGE = MIGRATIONS.slice(0, 2)
const KNOWLEDGE_TABLES = ["chunk", "job", "object_head", "source_account", "source_event", "sync_failure", "sync_stream"]

/** A database as a build with only the settings table left it, holding one setting. */
function settingsOnlyDatabase(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, SETTINGS_ONLY, { logger: new MemoryLogger() })
  writeSetting(db, "answer", { model: "fast", autoAsk: true })
  return db
}

function tables(db: Db): string[] {
  return db
    .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'chunk_fts%' ORDER BY name")
    .map((row) => row.name)
}

describe("the knowledge migration", () => {
  test("is the second migration", () => {
    expect(WITH_KNOWLEDGE.map((migration) => [migration.version, migration.name])).toEqual([
      [1, "settings"],
      [2, "knowledge"]
    ])
  })

  test("takes a database at version 1 with a setting in it to version 2, and keeps the setting", () => {
    const db = settingsOnlyDatabase()
    const before = { version: schemaVersion(db), tables: tables(db) }

    expect(migrate(db, WITH_KNOWLEDGE, { logger: new MemoryLogger() })).toEqual({ from: 1, to: 2 })

    expect(before).toEqual({ version: 1, tables: ["settings"] })
    expect(schemaVersion(db)).toBe(2)
    expect(readSetting(db, "answer", z.object({ model: z.string(), autoAsk: z.boolean() }))).toEqual({ model: "fast", autoAsk: true })
    expect(db.all("SELECT key, value_json FROM settings")).toEqual([{ key: "answer", value_json: '{"model":"fast","autoAsk":true}' }])
  })

  test("adds the knowledge tables, every one of them strict, and the full-text index over the chunks", () => {
    const db = settingsOnlyDatabase()

    migrate(db, WITH_KNOWLEDGE, { logger: new MemoryLogger() })

    expect(tables(db).filter((name) => name !== "sqlite_sequence")).toEqual([...KNOWLEDGE_TABLES, "settings"].sort())
    expect(
      db
        .all<{ name: string }>("SELECT name FROM pragma_table_list WHERE strict = 1 AND schema = 'main' ORDER BY name")
        .map((row) => row.name)
    ).toEqual([...KNOWLEDGE_TABLES, "settings"].sort())
    expect(db.get("SELECT count(*) AS found FROM chunk_fts WHERE chunk_fts MATCH 'anything'")).toEqual({ found: 0 })
  })

  test("sets the full-text index to take a deleted text out of its own rows at once", () => {
    const db = settingsOnlyDatabase()

    migrate(db, WITH_KNOWLEDGE, { logger: new MemoryLogger() })

    expect(db.get("SELECT v FROM chunk_fts_config WHERE k = 'secure-delete'")).toEqual({ v: 1 })
  })

  test("leaves a database that enforces its references and passes its integrity check", () => {
    const db = settingsOnlyDatabase()

    migrate(db, WITH_KNOWLEDGE, { logger: new MemoryLogger() })

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.all("PRAGMA foreign_key_check")).toEqual([])
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    expect(() => db.run("INSERT INTO sync_stream (account_id, stream, updated_at) VALUES (?, ?, ?)", "nobody", "main", "now")).toThrow(
      /FOREIGN KEY constraint failed/
    )
  })
})

describe("the live set", () => {
  const ACCOUNT = "acct-work"
  const SOURCE = "slack"

  interface Stored {
    objectId: string
    kind: string
    op?: EventOp
    createdAt?: string
    parentId?: string | null
    containerId?: string | null
    payload?: unknown
    visibility?: Visibility
    source?: string
    accountId?: string
    sourceVersion?: string
    receivedAt?: string
    actorRef?: string
  }

  // The store's functions are today's, and write what later migrations added: they run on today's schema.
  function knowledgeDatabase(): Db {
    const db = settingsOnlyDatabase()
    migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
    insertAccount(db, {
      id: ACCOUNT,
      source: "fixture",
      label: "A made-up workspace",
      config: {},
      status: "connected",
      createdAt: minute(0)
    })
    return db
  }

  /** Stores one version of an object and makes it the object's head. */
  function put(db: Db, stored: Stored): void {
    const { objectId, kind, op = "upsert", createdAt = minute(0), parentId = null, containerId = null, payload = {} } = stored
    const events = (db.get<{ stored: number }>("SELECT count(*) AS stored FROM source_event")?.stored ?? 0) + 1
    const ref = { accountId: stored.accountId ?? ACCOUNT, source: stored.source ?? SOURCE, objectId }
    const version = { kind, op, occurredAt: createdAt, sourceVersion: stored.sourceVersion ?? `v${events}` }
    const payloadJson = op === "upsert" ? JSON.stringify(payload) : null
    const event = {
      ...ref,
      ...version,
      eventId: `event-${events}`,
      via: "poll",
      receivedAt: stored.receivedAt ?? createdAt,
      actorRef: stored.actorRef ?? null,
      contentHash: "none"
    }
    const latestSeq = insertEvent(db, { ...event, visibility: stored.visibility ?? "public", payloadJson })
    if (latestSeq === undefined) throw new Error("the log already held the event")
    writeHead(db, { ...ref, ...version, latestSeq, createdAt, parentId, containerId, key: null, stream: null })
  }

  function minute(minutes: number): string {
    return new Date(Date.UTC(2026, 9, 10, 9, minutes)).toISOString()
  }

  function ids(members: { objectId: string }[]): string[] {
    return members.map((member) => member.objectId).sort()
  }

  test("insertEvent gives a new event its place in the log, and leaves alone an event the log already holds", () => {
    const db = knowledgeDatabase()
    const event = { accountId: ACCOUNT, source: SOURCE, objectId: "m1", eventId: "event-a", kind: "message", sourceVersion: "v1" }
    const rest = { op: "upsert", via: "poll", occurredAt: minute(0), receivedAt: minute(0), actorRef: null, contentHash: "none" } as const

    expect(insertEvent(db, { ...event, ...rest, visibility: "public", payloadJson: '{"text":"first"}' })).toBe(1)
    expect(insertEvent(db, { ...event, ...rest, visibility: "dm", payloadJson: '{"text":"second"}' })).toBeUndefined()
    expect(insertEvent(db, { ...event, ...rest, eventId: "event-b", visibility: "public", payloadJson: null })).toBe(2)

    expect(db.all("SELECT seq, visibility, payload_json FROM source_event ORDER BY seq")).toEqual([
      { seq: 1, visibility: "public", payload_json: '{"text":"first"}' },
      { seq: 2, visibility: "public", payload_json: null }
    ])
  })

  test("an object is live only while its newest version is an upsert", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "m1", kind: "message", containerId: "C-launch", payload: { text: "kept" } })
    put(db, { objectId: "m2", kind: "message", op: "tombstone", containerId: "C-launch" })
    put(db, { objectId: "m3", kind: "message", op: "absent", containerId: "C-launch" })
    const ref = (objectId: string) => ({ accountId: ACCOUNT, source: SOURCE, objectId })

    expect(["m1", "m2", "m3", "m4"].map((objectId) => readPlacement(db, ref(objectId))?.objectId)).toEqual([
      "m1",
      undefined,
      undefined,
      undefined
    ])
    expect(liveObject(db, ref("m1"))).toMatchObject({
      objectId: "m1",
      eventId: "event-1",
      eventSeq: 1,
      visibility: "public",
      payloadJson: '{"text":"kept"}'
    })
    expect(liveObject(db, ref("m2"))).toBeUndefined()
    expect(readPlacement(db, { ...ref("m1"), accountId: "acct-other" })).toBeUndefined()
    expect(readPlacement(db, { ...ref("m1"), source: "linear" })).toBeUndefined()
  })

  test("newestVersion gives an object's newest version, live or not, with what it is called and who may see it", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "m1", kind: "message", createdAt: minute(1), visibility: "dm" })
    put(db, { objectId: "m2", kind: "message" })
    put(db, { objectId: "m2", kind: "message", op: "absent", createdAt: minute(3), visibility: "private" })
    put(db, { objectId: "issue-1", kind: "issue", visibility: "private" })
    put(db, { objectId: "issue-1", kind: "issue", op: "tombstone", createdAt: minute(4) })
    const ref = (objectId: string) => ({ accountId: ACCOUNT, source: SOURCE, objectId })

    expect(newestVersion(db, ref("m1"))).toEqual({
      kind: "message",
      op: "upsert",
      occurredAt: minute(1),
      sourceVersion: "v1",
      visibility: "dm"
    })
    // After a removal it is the removal's own: its time, its name, and the visibility it carries.
    expect(newestVersion(db, ref("m2"))).toEqual({
      kind: "message",
      op: "absent",
      occurredAt: minute(3),
      sourceVersion: "v3",
      visibility: "private"
    })
    expect(newestVersion(db, ref("issue-1"))).toEqual({
      kind: "issue",
      op: "tombstone",
      occurredAt: minute(4),
      sourceVersion: "v5",
      visibility: "public"
    })
  })

  test("newestVersion gives nothing for an object never seen, in this account and under this source", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "m1", kind: "message" })
    const ref = { accountId: ACCOUNT, source: SOURCE, objectId: "m1" }

    expect(newestVersion(db, ref)).toBeDefined()
    expect(newestVersion(db, { ...ref, objectId: "m2" })).toBeUndefined()
    expect(newestVersion(db, { ...ref, accountId: "acct-other" })).toBeUndefined()
    expect(newestVersion(db, { ...ref, source: "linear" })).toBeUndefined()
  })

  test("keptVersions gives the versions of an object whose content the log holds, oldest first and by name within a moment, each with what its event said, its id and its place in the log", () => {
    const db = knowledgeDatabase()
    const ref = { accountId: ACCOUNT, source: SOURCE, objectId: "issue-1" }
    const issue = { objectId: "issue-1", kind: "issue" }
    const actor = "slack:user:U01"
    // The first is received long after it happened, from somebody, and only some may see it.
    put(db, { ...issue, createdAt: minute(9), payload: { key: "OPS-7" }, receivedAt: minute(30), actorRef: actor, visibility: "private" })
    put(db, { ...issue, createdAt: minute(1), payload: { key: "ENG-1" } })
    // The two of one moment arrive in the opposite order of their names.
    put(db, { ...issue, createdAt: minute(5), sourceVersion: "edit-b", payload: { key: "ENG-3" } })
    put(db, { ...issue, createdAt: minute(5), sourceVersion: "edit-a", payload: { key: "ENG-2" } })
    put(db, { ...issue, op: "absent", createdAt: minute(7) })
    put(db, { objectId: "issue-2", kind: "issue", payload: { key: "ENG-9" } })
    const told = (): string[] => keptVersions(db, ref).map(({ sourceVersion, payloadJson }) => `${sourceVersion} ${payloadJson}`)
    const said = { kind: "issue", via: "poll" }
    // The two that are left were stored third and first: the helper names an event by its place in the log.
    const third = { ...said, eventId: "event-3", eventSeq: 3 }
    const first = { ...said, eventId: "event-1", eventSeq: 1 }

    expect(told()).toEqual(['v2 {"key":"ENG-1"}', 'edit-a {"key":"ENG-2"}', 'edit-b {"key":"ENG-3"}', 'v1 {"key":"OPS-7"}'])
    expect(erasePayloadsBefore(db, ref, { occurredAt: minute(5), sourceVersion: "edit-b" })).toBe(2)
    expect(keptVersions(db, ref)).toEqual([
      { ...third, sourceVersion: "edit-b", occurredAt: minute(5), actorRef: null, visibility: "public", payloadJson: '{"key":"ENG-3"}' },
      { ...first, sourceVersion: "v1", occurredAt: minute(9), actorRef: actor, visibility: "private", payloadJson: '{"key":"OPS-7"}' }
    ])
    expect(keptVersions(db, { ...ref, objectId: "issue-3" })).toEqual([])
    expect(keptVersions(db, { ...ref, accountId: "acct-other" })).toEqual([])
    expect(keptVersions(db, { ...ref, source: "linear" })).toEqual([])
  })

  test("keptVersions finds an object's versions through the index of an object's versions, which gives them in their order: it sorts nothing", () => {
    const db = knowledgeDatabase()

    const steps = planOf(db, (noting) => keptVersions(noting, { accountId: ACCOUNT, source: SOURCE, objectId: "issue-1" }))

    expect(steps).toContain("SEARCH source_event USING INDEX source_event_object (account_id=? AND source=? AND object_id=?)")
    expect(steps).not.toContain("TEMP B-TREE")
  })

  test("hasContentOfAnotherKind says whether the log holds a version with content of the object under a kind that is none of those given", () => {
    const db = knowledgeDatabase()
    insertAccount(db, {
      id: "acct-side",
      source: "fixture",
      label: "Another workspace",
      config: {},
      status: "connected",
      createdAt: minute(0)
    })
    const ref = (objectId: string) => ({ accountId: ACCOUNT, source: SOURCE, objectId })
    put(db, { objectId: "issue-1", kind: "issue" })
    put(db, { objectId: "issue-1", kind: "issue", createdAt: minute(2) })
    // A removal carries no content: the kind it names is no kind of its object's.
    put(db, { objectId: "issue-1", kind: "document", op: "absent", createdAt: minute(3) })
    put(db, { objectId: "gone-1", kind: "message", op: "tombstone" })
    // The same id under another source and in another account names another object.
    put(db, { objectId: "issue-2", kind: "issue" })
    put(db, { objectId: "issue-2", kind: "document", source: "linear" })
    put(db, { objectId: "issue-2", kind: "document", accountId: "acct-side" })

    expect(hasContentOfAnotherKind(db, ref("issue-1"), ["issue"])).toBe(false)
    expect(hasContentOfAnotherKind(db, ref("issue-1"), ["document"])).toBe(true)
    expect(hasContentOfAnotherKind(db, ref("gone-1"), ["issue"])).toBe(false)
    expect(hasContentOfAnotherKind(db, ref("never-seen"), ["issue"])).toBe(false)
    expect(hasContentOfAnotherKind(db, ref("issue-2"), ["issue"])).toBe(false)
  })

  test("hasContentOfAnotherKind takes each kind it is given as the object's own: an issue's content is no other kind for an item, and is one for a document", () => {
    const db = knowledgeDatabase()
    const ref = (objectId: string) => ({ accountId: ACCOUNT, source: SOURCE, objectId })
    put(db, { objectId: "item-1", kind: "issue" })
    put(db, { objectId: "item-2", kind: "issue" })
    put(db, { objectId: "item-2", kind: "pull_request", createdAt: minute(2) })
    put(db, { objectId: "page-1", kind: "document" })

    for (const item of ["item-1", "item-2"]) {
      expect(hasContentOfAnotherKind(db, ref(item), ["issue", "pull_request"]), item).toBe(false)
      expect(hasContentOfAnotherKind(db, ref(item), ["pull_request", "issue"]), item).toBe(false)
      expect(hasContentOfAnotherKind(db, ref(item), ["document"]), item).toBe(true)
    }
    // Asked with one of the two alone, the other is another kind: which kinds share an id is the caller's to say.
    expect(hasContentOfAnotherKind(db, ref("item-2"), ["pull_request"])).toBe(true)
    expect(hasContentOfAnotherKind(db, ref("page-1"), ["issue", "pull_request"])).toBe(true)
    expect(hasContentOfAnotherKind(db, ref("page-1"), ["document"])).toBe(false)
  })

  test("hasContentOfAnotherKind counts a version whose content a deletion erased: its row still says its kind", () => {
    const db = knowledgeDatabase()
    const ref = { accountId: ACCOUNT, source: SOURCE, objectId: "issue-1" }
    put(db, { objectId: "issue-1", kind: "issue" })
    put(db, { objectId: "issue-1", kind: "issue", op: "tombstone", createdAt: minute(3) })

    expect(erasePayloadsBefore(db, ref, { occurredAt: minute(3), sourceVersion: "v2" })).toBe(1)

    expect(keptVersions(db, ref)).toEqual([])
    expect(hasContentOfAnotherKind(db, ref, ["document"])).toBe(true)
    expect(hasContentOfAnotherKind(db, ref, ["issue"])).toBe(false)
  })

  test.each([[["document"]], [["issue", "pull_request"]]])(
    "hasContentOfAnotherKind finds an object's versions through the index of an object's versions, and walks no log: given %j",
    (kinds) => {
      const db = knowledgeDatabase()

      const steps = planOf(db, (noting) =>
        hasContentOfAnotherKind(noting, { accountId: ACCOUNT, source: SOURCE, objectId: "issue-1" }, kinds)
      )

      expect(steps).toBe("SEARCH source_event USING INDEX source_event_object (account_id=? AND source=? AND object_id=?)")
    }
  )

  test("a message has replies while a live message names it as its parent", () => {
    const db = knowledgeDatabase()
    const hasReplies = (objectId: string) => readPlacement(db, { accountId: ACCOUNT, source: SOURCE, objectId })?.hasReplies
    put(db, { objectId: "m1", kind: "message", containerId: "C-launch" })
    put(db, { objectId: "m2", kind: "message", containerId: "C-launch" })
    put(db, { objectId: "c1", kind: "comment", parentId: "m2" })
    const before = [hasReplies("m1"), hasReplies("m2")]

    put(db, { objectId: "m3", kind: "message", parentId: "m1", containerId: "C-launch" })
    const withReply = [hasReplies("m1"), hasReplies("m2"), hasReplies("m3")]
    put(db, { objectId: "m3", kind: "message", op: "tombstone", parentId: "m1", containerId: "C-launch" })

    expect(before).toEqual([false, false])
    expect(withReply).toEqual([true, false, false])
    expect(hasReplies("m1")).toBe(false)
  })

  test("liveThread gives a message and the live objects that name it as their parent", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "m1", kind: "message", containerId: "C-launch" })
    put(db, { objectId: "m2", kind: "message", parentId: "m1", containerId: "C-launch" })
    put(db, { objectId: "m3", kind: "message", parentId: "m1", containerId: "C-launch", op: "absent" })
    put(db, { objectId: "m4", kind: "message", parentId: "m9", containerId: "C-launch" })
    put(db, { objectId: "m5", kind: "message", parentId: "m5", containerId: "C-launch" })

    expect(ids(liveThread(db, { accountId: ACCOUNT, source: SOURCE, objectId: "m1" }))).toEqual(["m1", "m2"])
    expect(ids(liveThread(db, { accountId: ACCOUNT, source: SOURCE, objectId: "m9" }))).toEqual(["m4"])
    // A root that names itself as its parent, as one source's own data does, is in its thread once.
    expect(ids(liveThread(db, { accountId: ACCOUNT, source: SOURCE, objectId: "m5" }))).toEqual(["m5"])
  })

  test("liveMessagesCreated gives a container's messages from a time up to, not including, another, and no reply", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "early", kind: "message", containerId: "C-launch", createdAt: minute(14) })
    put(db, { objectId: "first", kind: "message", containerId: "C-launch", createdAt: minute(15) })
    put(db, { objectId: "last", kind: "message", containerId: "C-launch", createdAt: minute(29) })
    put(db, { objectId: "late", kind: "message", containerId: "C-launch", createdAt: minute(30) })
    put(db, { objectId: "reply", kind: "message", containerId: "C-launch", createdAt: minute(20), parentId: "first" })
    put(db, { objectId: "elsewhere", kind: "message", containerId: "C-random", createdAt: minute(20) })
    put(db, { objectId: "issue", kind: "issue", containerId: "C-launch", createdAt: minute(20) })
    put(db, { objectId: "gone", kind: "message", containerId: "C-launch", createdAt: minute(20), op: "tombstone" })

    const range = { accountId: ACCOUNT, source: SOURCE, containerId: "C-launch", from: minute(15), before: minute(30) }
    expect(ids(liveMessagesCreated(db, range))).toEqual(["first", "last"])
  })

  test("liveTranscriptLines gives a meeting's lines whose numbers lie in a range, each with its number", () => {
    const db = knowledgeDatabase()
    for (const seq of [7, 8, 9, 15, 16])
      put(db, { objectId: `line-${seq}`, kind: "transcript_segment", containerId: "meeting-1", payload: { seq } })
    put(db, { objectId: "other-meeting", kind: "transcript_segment", containerId: "meeting-2", payload: { seq: 9 } })
    put(db, { objectId: "a-message", kind: "message", containerId: "meeting-1", payload: { seq: 9 } })

    const lines = liveTranscriptLines(db, { accountId: ACCOUNT, source: SOURCE, meetingId: "meeting-1", fromSeq: 8, beforeSeq: 16 })

    expect(lines.map((line) => [line.objectId, line.seq]).sort()).toEqual([
      ["line-15", 15],
      ["line-8", 8],
      ["line-9", 9]
    ])
    expect(readPlacement(db, { accountId: ACCOUNT, source: SOURCE, objectId: "a-message" })).toMatchObject({ seq: null })
  })

  test("livePlacements gives an account's live objects with their sources, a page at a time in the order of source and id", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "m2", kind: "message", containerId: "C-launch", createdAt: minute(2) })
    put(db, { objectId: "m1", kind: "message", containerId: "C-launch" })
    put(db, { objectId: "m3", kind: "message", parentId: "m1", containerId: "C-launch" })
    put(db, { objectId: "gone", kind: "message", op: "tombstone", containerId: "C-launch" })
    put(db, { objectId: "lost", kind: "message", op: "absent", containerId: "C-launch" })
    put(db, { objectId: "line", kind: "transcript_segment", containerId: "meeting-1", payload: { seq: 9 } })
    // An id this account has under another source too is another object; the same id in another account is not this account's.
    put(db, { objectId: "m2", kind: "issue", source: "linear" })
    insertAccount(db, { id: "acct-side", source: "fixture", label: "Another one", config: {}, status: "connected", createdAt: minute(0) })
    put(db, { objectId: "m0", kind: "message", containerId: "C-launch", accountId: "acct-side" })
    const page = (after?: { source: string; objectId: string }, limit = 2) => livePlacements(db, { accountId: ACCOUNT, after, limit })
    const names = (rows: { source: string; objectId: string }[]): string[] => rows.map(({ source, objectId }) => `${source} ${objectId}`)

    const first = page()
    const second = page(first.at(-1))
    const third = page(second.at(-1))

    expect([names(first), names(second), names(third)]).toEqual([["linear m2", "slack line"], ["slack m1", "slack m2"], ["slack m3"]])
    expect(page(third.at(-1))).toEqual([])
    expect(page(undefined, 50)).toEqual([...first, ...second, ...third])
    expect(second[0]).toEqual({
      source: "slack",
      kind: "message",
      objectId: "m1",
      parentId: null,
      containerId: "C-launch",
      createdAt: minute(0),
      hasReplies: true,
      seq: null
    })
    expect(first[1]).toMatchObject({ kind: "transcript_segment", containerId: "meeting-1", seq: 9 })
    expect(livePlacements(db, { accountId: "acct-nobody", limit: 50 })).toEqual([])
  })

  test("liveComments and liveName tell a commented object's comments and what their titles call it", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "issue-1", kind: "issue", payload: { title: "Rotate the signing keys" } })
    db.run("UPDATE object_head SET key = ? WHERE object_id = ?", "ENG-142", "issue-1")
    put(db, { objectId: "doc-1", kind: "document", payload: { title: "Launch plan" } })
    put(db, { objectId: "m1", kind: "message", payload: { title: "not a title anybody reads" } })
    put(db, { objectId: "c1", kind: "comment", parentId: "issue-1" })
    put(db, { objectId: "c2", kind: "comment", parentId: "issue-1", op: "tombstone" })
    put(db, { objectId: "m2", kind: "message", parentId: "issue-1" })
    const name = (objectId: string) => liveName(db, { accountId: ACCOUNT, source: SOURCE, objectId })

    expect(ids(liveComments(db, { accountId: ACCOUNT, source: SOURCE, objectId: "issue-1" }))).toEqual(["c1"])
    expect([name("issue-1"), name("doc-1"), name("m1"), name("c2")]).toEqual([
      { eventId: "event-1", key: "ENG-142", title: "Rotate the signing keys" },
      { eventId: "event-2", key: null, title: "Launch plan" },
      { eventId: "event-3", key: null, title: null },
      undefined
    ])
  })

  test("liveCommentVersions gives the newest version of each live comment on an object, in the order of their ids, and none that is out of sight, deleted or on another object", () => {
    const db = knowledgeDatabase()
    put(db, { objectId: "issue-1", kind: "issue" })
    for (const objectId of ["c2", "c10", "c1"]) put(db, { objectId, kind: "comment", parentId: "issue-1" })
    put(db, { objectId: "c1", kind: "comment", parentId: "issue-1", createdAt: minute(4), visibility: "private" })
    put(db, { objectId: "c3", kind: "comment", parentId: "issue-1", op: "absent" })
    put(db, { objectId: "c4", kind: "comment", parentId: "issue-1", op: "tombstone" })
    put(db, { objectId: "c5", kind: "comment", parentId: "issue-2" })
    const version = { kind: "comment", op: "upsert", occurredAt: minute(0), visibility: "public" }

    expect(liveCommentVersions(db, { accountId: ACCOUNT, source: SOURCE, objectId: "issue-1" })).toEqual([
      { ...version, objectId: "c1", occurredAt: minute(4), sourceVersion: "v5", visibility: "private" },
      { ...version, objectId: "c10", sourceVersion: "v3" },
      { ...version, objectId: "c2", sourceVersion: "v2" }
    ])
  })
})
