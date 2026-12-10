import { describe, expect, test } from "vitest"
import { personRef, type PayloadOf, type Reading, type SourceEvent } from "../../src/connectors/contract"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { appendReading } from "../../src/ingest/append"
import { disconnectAccount, disconnectHandlers } from "../../src/ingest/disconnect"
import { drain } from "../../src/ingest/jobs"
import { syncStream } from "../../src/ingest/sync"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { entityIdOf, identityIdOf, principalIdOf } from "../../src/ledger/ids"
import { subjectTimeline } from "../../src/ledger/timeline"
import { peopleNamedSince, readEntity, readHead, readIdentity, readPrincipal, resolveName, type Db, type Identity } from "../../src/store"
import { createTestPlatform } from "../../src/testing/index"
import { clockAfter, SMALL_WORKSPACE } from "../server/support"
import { insert } from "../store/migrations/support"
import { planOf } from "../store/support"
import {
  ACCOUNT,
  append,
  at,
  connect,
  document,
  issue,
  line,
  message,
  MINUTE,
  NEVER,
  NUMBER_FOURTEEN,
  numberFourteen,
  openBench,
  OTHER_ACCOUNT,
  person,
  refuseObject,
  removal,
  STREAM,
  type Bench
} from "./support"

/** Five people of the made-up tracker, each by the id its events name them by, and the first of them as the chat names her. */
const MAYA = personRef("linear", "u-maya")
const THEO = personRef("linear", "u-theo")
const SAM = personRef("linear", "u-sam")
const INES = personRef("linear", "u-ines")
const JONAS = personRef("linear", "u-jonas")
const MAYA_CHAT = personRef("slack", "U01")
// The tables that keep people, names and things, as the engine's steps name them.
const NAMING_TABLES = /identity|principal|alias|entity/
// The steps of the one statement that asks whether an identity is there: the identity by its key, and its account by its key.
const IDENTITY_READ =
  "SEARCH i USING INDEX sqlite_autoindex_identity_1 (id=?) | SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)"

type Change = PayloadOf<"issue">["changes"][number]

/** A change the tracker recorded at minute 5. What `rest` leaves out names nobody. */
function change(field: string, rest: Partial<Change> = {}): Change {
  return { field, from: null, to: null, at: at(5), actorRef: null, ...rest }
}

/** A pull request of the made-up code host, in the repository `tallybrook/ledger-service`, with the fields `more` adds to its status. */
function pullRequest(objectId: string, actorRef: string | null = null, more: PayloadOf<"pull_request">["fields"] = {}): SourceEvent {
  return {
    source: "github",
    objectId,
    sourceVersion: at(0),
    via: "poll",
    occurredAt: at(0),
    actorRef,
    visibility: "public",
    kind: "pull_request",
    op: "upsert",
    payload: {
      url: `https://code.example.test/tallybrook/ledger-service/pull/${objectId}`,
      createdAt: at(0),
      authorName: "Theo Brandt",
      key: "#214",
      title: "Move the writes to the ledger",
      text: "The old path stays readable until the cutover.",
      containerId: "tallybrook/ledger-service",
      fields: { status: "Open", ...more },
      changes: []
    }
  }
}

/** Every identity: the id its source names it by, its kind, and the hour and minute it was first and last seen at. */
function identities(db: Db): string[] {
  return db
    .all<{ row: string }>(
      `SELECT external_id || ' ' || kind || ' ' || substr(first_seen_at, 12, 5) || '-' || substr(last_seen_at, 12, 5) AS row
       FROM identity ORDER BY 1`
    )
    .map(({ row }) => row)
}

/** Every name the store holds, in the order they were stored. */
function names(db: Db): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY rowid").map((row) => row.alias)
}

/** The identity an id names, as the store reads it: of the tracker in the bench's account unless told otherwise. */
function identityOf(db: Db, ref: string, source = "linear", accountId = ACCOUNT): Identity | undefined {
  return readIdentity(db, identityIdOf(accountId, source, ref))
}

/** The names one identity goes by, in the order they were stored. */
function namesOf(db: Db, ref: string, source = "linear", accountId = ACCOUNT): string[] {
  const id = identityIdOf(accountId, source, ref)
  return db
    .all<{ alias: string }>("SELECT alias FROM alias WHERE target_kind = 'identity' AND target_id = ? ORDER BY rowid", id)
    .map((row) => row.alias)
}

/** What a lookup gives for a name that names one person and nothing else. */
function onlyPerson(principalId: string | undefined) {
  return [{ kind: "person", principalId }]
}

/** The id under which the timeline holds an object of the bench's account: of the tracker unless told otherwise. */
function thing(objectId: string, source = "linear"): string {
  return entityIdOf({ accountId: ACCOUNT, source, objectId })
}

/** What a lookup gives for a name that names one thing and nothing else. */
function onlyThing(type: string, entityId: string) {
  return [{ kind: "entity", entityId, type }]
}

/** Every thing the timeline holds, with what it is called and when it was made, in the order of the types. */
function things(db: Db) {
  return db.all<{ id: string; type: string; label: string; createdAt: string }>(
    "SELECT id, type, label, created_at AS createdAt FROM entity ORDER BY type"
  )
}

/** How many rows each of the tables holds that keep people, names and things. */
function held(db: Db): Record<string, number> {
  const count = (table: string): number => db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table}`)?.rows ?? -1
  return { identity: count("identity"), principal: count("principal"), alias: count("alias"), entity: count("entity") }
}

/** Every person, with the copy of their name the table holds. */
function people(db: Db) {
  return db.all("SELECT id, display_name AS name FROM principal ORDER BY id")
}

/** How many requests to empty the database's log file are queued. */
function truncations(db: Db): number {
  return db.get<{ jobs: number }>("SELECT count(*) AS jobs FROM job WHERE kind = ?", TRUNCATE_LOG_JOB)?.jobs ?? -1
}

/** How many rows the connection has written since it was opened. */
function written(db: Db): number {
  return db.get<{ changes: number }>("SELECT total_changes() AS changes")?.changes ?? -1
}

/** The engine's steps for each statement that storing a batch runs on the tables the pattern names, one entry a statement. */
function stepsOn(tables: RegExp, bench: Bench, events: SourceEvent[]): string[] {
  return planOf(bench.db, (db) => append({ ...bench, db }, events))
    .split(" || ")
    .filter((steps) => tables.test(steps))
}

/** Loads what the sample workspace holds by the bench's clock into the bench's account. */
async function loadSample(bench: Bench): Promise<void> {
  const connector = createFixtureConnector({ files: createTestPlatform().files(SMALL_WORKSPACE) })
  for (const stream of await connector.streams()) await syncStream(bench, { account: { id: ACCOUNT }, connector, stream, signal: NEVER })
}

describe("the people an event names", () => {
  test("are each an identity, seen at the event's own time: whoever did it, whoever made each of its changes, both sides of a change of owner, and whoever it is assigned to", () => {
    const bench = openBench()
    const changes = [
      change("assignee", { from: "Maya Okafor", to: "Theo Brandt", actorRef: SAM, fromRef: MAYA, toRef: THEO }),
      // The ids of states are no person's, though two of the three are written like one.
      change("status", { from: "Todo", to: "Done", at: at(7), fromRef: "state-1", toRef: personRef("linear", "state-2") })
    ]
    const refs = { assignee: [THEO, INES], status: personRef("linear", "state-2") }

    append(bench, [issue("issue-1", { changes, refs }, { actorRef: JONAS, occurredAt: at(9) })])

    // A change's own time, minute 5 here, dates nobody: the log would not keep it once the issue is deleted.
    expect(identities(bench.db)).toEqual([
      "linear:user:u-ines unknown 09:09-09:09",
      "linear:user:u-jonas unknown 09:09-09:09",
      "linear:user:u-maya unknown 09:09-09:09",
      "linear:user:u-sam unknown 09:09-09:09",
      "linear:user:u-theo unknown 09:09-09:09"
    ])
    expect(bench.db.get("SELECT count(*) AS people, count(display_name) AS named FROM principal")).toEqual({ people: 5, named: 0 })
  })

  test.each<[string, SourceEvent, string[]]>([
    ["the event's own actor", issue("issue-1", {}, { actorRef: INES }), ["u-ines"]],
    [
      "the actor of a change of owner that is not its first change",
      issue("issue-1", { changes: [change("status"), change("assignee", { actorRef: INES })] }),
      ["u-ines"]
    ],
    [
      "the actor of a change of anything else",
      issue("issue-1", { changes: [change("assignee"), change("status", { actorRef: INES })] }),
      ["u-ines"]
    ],
    ["the side a change of owner takes the item from", issue("issue-1", { changes: [change("assignee", { fromRef: INES })] }), ["u-ines"]],
    ["the side a change of owner gives it to", issue("issue-1", { changes: [change("assignee", { toRef: INES })] }), ["u-ines"]],
    [
      "every entry of the list of whom an issue is assigned to",
      issue("issue-1", { refs: { assignee: [INES, JONAS] } }),
      ["u-ines", "u-jonas"]
    ],
    ["the list of whom a document is assigned to", document("doc-1", { refs: { assignee: [INES] } }, { source: "linear" }), ["u-ines"]]
  ])("are read from %s, where nothing else of the event names them", (_place, event, named) => {
    const bench = openBench()

    append(bench, [event])

    expect(identities(bench.db)).toEqual(named.map((id) => `linear:user:${id} unknown 09:00-09:00`))
  })

  test("are each seen once for an event, however often it names them: one question of the identity, and none for each further mention", () => {
    const bench = openBench()
    const changes = [change("assignee", { actorRef: MAYA, fromRef: MAYA, toRef: MAYA }), change("status", { actorRef: MAYA })]
    const repeating = issue("issue-1", { changes, refs: { assignee: [MAYA] } }, { actorRef: MAYA })

    const asked = stepsOn(/identity/, bench, [repeating])

    // The two rows that are then written, hers and her person's, are inserted with no step to explain.
    expect(asked).toEqual([IDENTITY_READ])
    expect(identities(bench.db)).toEqual(["linear:user:u-maya unknown 09:00-09:00"])
  })

  test("are none for an event that names nobody, and none for an actor that is not written as a person's id of the event's source", () => {
    const bench = openBench()

    append(bench, [
      message("m-1"),
      line(0),
      message("m-2", {}, { actorRef: "maya" }),
      // The tracker's id for her, on an event of the chat.
      message("m-3", {}, { actorRef: MAYA }),
      message("m-4", {}, { actorRef: "slack:user:" }),
      // What an event's content names is held to the same form.
      issue("issue-1", {
        changes: [change("assignee", { actorRef: "maya", fromRef: MAYA_CHAT, toRef: "linear:user:" })],
        refs: { assignee: ["u-maya"] }
      })
    ])

    expect(identities(bench.db)).toEqual([])
    expect(held(bench.db)).toMatchObject({ identity: 0, principal: 0 })
  })

  test("are seen by the source's clock and not by this installation's: an event of minute 3 that is stored at minute 0 was seen at minute 3", () => {
    const bench = openBench()

    append(bench, [
      message("m-1", {}, { source: "linear", actorRef: THEO, occurredAt: at(3) }),
      person("u-maya", {}, { occurredAt: at(3) })
    ])

    expect(identities(bench.db)).toEqual(["linear:user:u-maya person 09:03-09:03", "linear:user:u-theo unknown 09:03-09:03"])
    expect(bench.db.all("SELECT DISTINCT created_at AS createdAt FROM principal")).toEqual([{ createdAt: at(3) }])
  })

  test("include whoever deleted an item: a deletion names its actor, at its own time, and nobody else", () => {
    const bench = openBench()
    const first = issue("issue-1", { refs: { assignee: [THEO] } }, { actorRef: MAYA })
    append(bench, [first])

    append(bench, [{ ...removal("tombstone", first, at(5)), actorRef: SAM }])

    expect(identities(bench.db)).toEqual([
      "linear:user:u-maya unknown 09:00-09:00",
      "linear:user:u-sam unknown 09:05-09:05",
      "linear:user:u-theo unknown 09:00-09:00"
    ])
  })

  test("are not made twice by an event the log already holds", () => {
    const bench = openBench()
    const events = [message("m-1", {}, { actorRef: MAYA_CHAT }), person("u-maya"), issue("issue-1", {}, { actorRef: THEO })]
    expect(append(bench, events)).toMatchObject({ inserted: 3, duplicates: 0 })
    const before = { identities: identities(bench.db), held: held(bench.db), written: written(bench.db) }

    const again = append(bench, events)

    expect(again).toMatchObject({ inserted: 0, duplicates: 3 })
    expect({ identities: identities(bench.db), held: held(bench.db) }).toEqual({ identities: before.identities, held: before.held })
    expect(before.held).toEqual({ identity: 3, principal: 3, alias: 3, entity: 1 })
    // The cursor is the one row a batch of nothing new still writes.
    expect(written(bench.db) - before.written).toBe(1)
    // Nor is anything asked of the people, the names or the things for it.
    expect(stepsOn(NAMING_TABLES, bench, events)).toEqual([])
  })

  test("are nobody for a line of a meeting, and storing one runs no statement on the people, the names or the things", () => {
    const bench = openBench()

    const ofALine = stepsOn(NAMING_TABLES, bench, [line(0)])
    const ofAMessage = stepsOn(NAMING_TABLES, bench, [message("m-1", {}, { actorRef: MAYA_CHAT })])

    expect(ofALine).toEqual([])
    // The same question does find what an event that names somebody runs.
    expect(ofAMessage).toEqual([IDENTITY_READ])
  })
})

describe("a direct message", () => {
  // Somebody of the chat whom nothing but a direct message names.
  const STRANGER_CHAT = personRef("slack", "U02")

  test("makes and moves no identity: a person whom only direct messages name is not among the people named since, of whom key terms are made", () => {
    const bench = openBench()
    append(bench, [person("U01", {}, { source: "slack" })])

    append(bench, [
      message("m-1", { createdAt: at(-5) }, { actorRef: MAYA_CHAT, visibility: "dm" }),
      message("m-2", { createdAt: at(30) }, { actorRef: MAYA_CHAT, visibility: "dm" }),
      message("m-3", { createdAt: at(30) }, { actorRef: STRANGER_CHAT, visibility: "dm" })
    ])

    // Her own entry, of minute 0, is all that saw her: neither a message from before it nor one after it moved her times.
    expect(identities(bench.db)).toEqual(["slack:user:U01 person 09:00-09:00"])
    expect(peopleNamedSince(bench.db, at(0), 100)).toEqual(["Maya Okafor"])
    expect(peopleNamedSince(bench.db, at(1), 100)).toEqual([])
  })

  test("leaves a person at the time a channel last named them, a private one as a public one, though it named them later", () => {
    const bench = openBench()
    append(bench, [person("U01", {}, { source: "slack" })])

    append(bench, [
      message("m-1", { createdAt: at(10) }, { actorRef: MAYA_CHAT }),
      message("m-2", { createdAt: at(20) }, { actorRef: MAYA_CHAT, visibility: "private" })
    ])
    append(bench, [message("m-3", { createdAt: at(30) }, { actorRef: MAYA_CHAT, visibility: "dm" })])

    expect(identities(bench.db)).toEqual(["slack:user:U01 person 09:00-09:20"])
    expect(peopleNamedSince(bench.db, at(20), 100)).toEqual(["Maya Okafor"])
    expect(peopleNamedSince(bench.db, at(21), 100)).toEqual([])
  })

  test("costs the people's read nothing: on a log that holds direct messages the read still scans the identities alone, and no step of it reads the log", () => {
    const bench = openBench()
    append(bench, [
      person("U01", {}, { source: "slack" }),
      message("m-1", {}, { actorRef: MAYA_CHAT }),
      message("m-2", {}, { actorRef: MAYA_CHAT, visibility: "dm" })
    ])

    const steps = planOf(bench.db, (db) => peopleNamedSince(db, at(0), 50))

    expect(steps.match(/\bSCAN \S+/g)).toEqual(["SCAN i"])
    expect(steps).not.toMatch(/source_event/)
  })
})

describe("a person's own event in the log", () => {
  test("names the identity an actor made before it, and the person, who had no name until then", () => {
    const bench = openBench()
    const id = identityIdOf(ACCOUNT, "linear", MAYA)
    const principalId = principalIdOf(id)
    append(bench, [issue("issue-1", {}, { actorRef: MAYA })])
    const unnamed = identityOf(bench.db, MAYA)
    const nobody = readPrincipal(bench.db, principalId)

    append(bench, [person("u-maya", {}, { occurredAt: at(1) })])

    expect(unnamed).toEqual({
      id,
      accountId: ACCOUNT,
      source: "linear",
      externalId: MAYA,
      handle: null,
      displayName: null,
      emailNorm: null,
      kind: "unknown",
      principalId,
      linkMethod: "alone",
      pinned: false,
      firstSeenAt: at(0),
      lastSeenAt: at(0)
    })
    expect(nobody).toEqual({ id: principalId, displayName: null, isSelf: false, createdAt: at(0) })
    expect(identityOf(bench.db, MAYA)).toEqual({
      ...unnamed,
      displayName: "Maya Okafor",
      handle: "maya",
      kind: "person",
      emailNorm: "maya@example.test",
      lastSeenAt: at(1)
    })
    expect(readPrincipal(bench.db, principalId)).toEqual({ ...nobody, displayName: "Maya Okafor" })
    expect(resolveName(bench.db, "Maya")).toEqual(onlyPerson(principalId))
  })

  test("joins a person seen in two sources into one, and a rename, which is a new version, breaks nothing of it", () => {
    const bench = openBench()
    append(bench, [person("U01", {}, { source: "slack" }), person("u-maya", { handle: "mokafor" })])
    const chat = identityOf(bench.db, MAYA_CHAT, "slack")
    const joined = identityOf(bench.db, MAYA)

    append(bench, [person("u-maya", { handle: "mo" }, { occurredAt: at(30) })])

    expect(chat).toMatchObject({ linkMethod: "alone", principalId: principalIdOf(identityIdOf(ACCOUNT, "slack", MAYA_CHAT)) })
    expect(joined).toMatchObject({ linkMethod: "email", principalId: chat?.principalId, handle: "mokafor" })
    expect(identityOf(bench.db, MAYA)).toEqual({ ...joined, handle: "mo", lastSeenAt: at(30) })
    expect(held(bench.db)).toMatchObject({ identity: 2, principal: 1 })
    // The handle from before the rename still finds her.
    for (const handle of ["mo", "mokafor"]) expect(resolveName(bench.db, handle), handle).toEqual(onlyPerson(chat?.principalId))
  })

  test("joins by a no-reply address the identity that GitHub's own id names, in the form every event writes it", () => {
    const bench = openBench()
    append(bench, [message("m-1", {}, { source: "github", actorRef: personRef("github", "4101") })])

    append(bench, [person("u-maya", { email: "4101+mokafor@users.noreply.github.com" })])

    expect(identityOf(bench.db, MAYA)).toMatchObject({
      linkMethod: "noreply",
      principalId: identityOf(bench.db, personRef("github", "4101"), "github")?.principalId,
      emailNorm: null
    })
    expect(held(bench.db)).toMatchObject({ identity: 2, principal: 1 })
  })

  test("of a bot is taken in as a bot's: it keeps no address and joins nobody, whatever address it says", () => {
    const bench = openBench()
    append(bench, [person("U01", {}, { source: "slack" })])

    append(bench, [person("u-sync", { displayName: "Tracker Sync", handle: "sync", bot: true })])

    const bot = identityOf(bench.db, personRef("linear", "u-sync"))
    expect(bot).toMatchObject({ kind: "bot", displayName: "Tracker Sync", emailNorm: null, linkMethod: "alone" })
    expect(bot?.principalId).not.toBe(identityOf(bench.db, MAYA_CHAT, "slack")?.principalId)
    expect(held(bench.db)).toMatchObject({ identity: 2, principal: 2 })
  })

  test("that is older than the newest the log holds adds its names and leaves what the identity says now", () => {
    const bench = openBench()
    append(bench, [person("u-maya", { handle: "mo" }, { occurredAt: at(30) })])
    const newest = identityOf(bench.db, MAYA)

    append(bench, [person("u-maya", { handle: "maya-o", email: "old@example.test" }, { occurredAt: at(1) })])

    // The stretch she was seen in grows to hold the older version's time, and the row says nothing else of it.
    expect(identityOf(bench.db, MAYA)).toEqual({ ...newest, firstSeenAt: at(1) })
    expect(newest).toMatchObject({ handle: "mo", emailNorm: "maya@example.test", firstSeenAt: at(30), lastSeenAt: at(30) })
    expect(names(bench.db)).toEqual(["Maya Okafor", "Maya", "mo", "maya-o"])
  })
})

describe("a person deleted at the source", () => {
  test("loses their names in the transaction that stores the deletion, which asks for the log file to be emptied", () => {
    const bench = openBench()
    const maya = person("u-maya")
    append(bench, [maya])
    const named = identityOf(bench.db, MAYA)
    // A batch that is refused after the deletion takes nothing of her: the names go with the deletion or not at all.
    refuseObject(bench.db, "m-refused")
    expect(() => append(bench, [removal("tombstone", maya, at(5)), message("m-refused")])).toThrow(/^refused by the test$/)
    const kept = { identity: identityOf(bench.db, MAYA), names: names(bench.db), truncations: truncations(bench.db) }
    bench.db.exec("DROP TRIGGER refuse_object")

    append(bench, [removal("tombstone", maya, at(5))])

    expect(kept).toEqual({ identity: named, names: ["Maya Okafor", "Maya"], truncations: 0 })
    // The row stays, as the record that the id was seen, with its person: neither says anything a source said.
    expect(identityOf(bench.db, MAYA)).toEqual({ ...named, displayName: null, handle: null, emailNorm: null })
    expect(named).toMatchObject({ displayName: "Maya Okafor", handle: "maya", emailNorm: "maya@example.test", kind: "person" })
    expect(people(bench.db)).toEqual([{ id: named?.principalId, name: null }])
    expect(names(bench.db)).toEqual([])
    expect(resolveName(bench.db, "Maya Okafor")).toEqual([])
    expect(truncations(bench.db)).toBe(1)
  })

  test("loses their names also when the deletion says another kind: the log holds one object under an id, and empties her version", () => {
    const bench = openBench()
    append(bench, [person("u-maya")])
    const named = identityOf(bench.db, MAYA)

    const stored = append(bench, [removal("tombstone", message(MAYA, {}, { source: "linear" }), at(5))])

    expect(stored).toMatchObject({ inserted: 1, failures: 0 })
    expect(bench.db.all("SELECT kind, op, payload_json IS NULL AS emptied FROM source_event ORDER BY seq")).toEqual([
      { kind: "person", op: "upsert", emptied: 1 },
      { kind: "message", op: "tombstone", emptied: 1 }
    ])
    // What her version said is nowhere else either: the names go with the content that gave them.
    expect(identityOf(bench.db, MAYA)).toEqual({ ...named, displayName: null, handle: null, emailNorm: null })
    expect(named).toMatchObject({ displayName: "Maya Okafor", handle: "maya", emailNorm: "maya@example.test" })
    expect(people(bench.db)).toEqual([{ id: named?.principalId, name: null }])
    expect(names(bench.db)).toEqual([])
    expect(resolveName(bench.db, "Maya Okafor")).toEqual([])
  })

  test("keeps what a version newer than the deletion says when the deletion lands behind it, and loses what only an older version said", () => {
    const bench = openBench()
    append(bench, [person("U01", {}, { source: "slack" })])
    const older = person("u-maya", { displayName: "Maya O.", handle: "maya-o", email: "old@example.test" }, { occurredAt: at(1) })
    append(bench, [
      older,
      person("u-maya", { handle: "maya" }, { occurredAt: at(7) }),
      person("u-maya", { handle: "mo" }, { occurredAt: at(9) })
    ])
    const joined = identityOf(bench.db, MAYA)
    const before = { found: resolveName(bench.db, "maya-o"), truncations: truncations(bench.db) }

    append(bench, [removal("tombstone", older, at(5))])

    expect(before).toEqual({ found: onlyPerson(joined?.principalId), truncations: 0 })
    expect(readHead(bench.db, { accountId: ACCOUNT, source: "linear", objectId: MAYA })).toMatchObject({ op: "upsert", occurredAt: at(9) })
    expect(identityOf(bench.db, MAYA)).toEqual(joined)
    expect(joined).toMatchObject({
      handle: "mo",
      displayName: "Maya Okafor",
      emailNorm: "maya@example.test",
      linkMethod: "email",
      principalId: identityOf(bench.db, MAYA_CHAT, "slack")?.principalId
    })
    expect(namesOf(bench.db, MAYA)).toEqual(["Maya Okafor", "Maya", "mo"])
    for (const gone of ["maya-o", "Maya O."]) expect(resolveName(bench.db, gone), gone).toEqual([])
    expect(resolveName(bench.db, "mo")).toEqual(onlyPerson(joined?.principalId))
    expect(readPrincipal(bench.db, joined?.principalId ?? "")?.displayName).toBe("Maya Okafor")
    expect(truncations(bench.db)).toBe(1)
  })

  test("offers only the newest of the versions that are left to the rules that join, as when they were first stored", () => {
    const bench = openBench()
    const first = person("u-maya", { email: null }, { occurredAt: at(1) })
    append(bench, [first, person("u-maya", { email: null }, { occurredAt: at(9) })])
    // The one version of hers that says the chat's address is not the newest, so nothing joins the two.
    append(bench, [person("u-maya", {}, { occurredAt: at(7) }), person("U01", {}, { source: "slack" })])
    const alone = identityOf(bench.db, MAYA)

    append(bench, [removal("tombstone", first, at(5))])

    expect(alone).toMatchObject({ linkMethod: "alone", emailNorm: null })
    expect(identityOf(bench.db, MAYA)).toEqual(alone)
    expect(held(bench.db)).toMatchObject({ identity: 2, principal: 2 })
  })

  test("is not named again by a version from before the deletion that arrives after it", () => {
    const bench = openBench()
    const maya = person("u-maya", {}, { occurredAt: at(1) })
    append(bench, [removal("tombstone", maya, at(5))])

    append(bench, [maya])

    expect(identityOf(bench.db, MAYA)).toBeUndefined()
    expect(held(bench.db)).toEqual({ identity: 0, principal: 0, alias: 0, entity: 0 })
  })

  test("keeps their names when they are only out of sight", () => {
    const bench = openBench()
    const maya = person("u-maya")
    append(bench, [maya])
    const named = identityOf(bench.db, MAYA)

    append(bench, [removal("absent", maya, at(5))])

    expect(identityOf(bench.db, MAYA)).toEqual(named)
    expect(named).toMatchObject({ displayName: "Maya Okafor", handle: "maya", emailNorm: "maya@example.test" })
    expect(names(bench.db)).toEqual(["Maya Okafor", "Maya"])
    expect(truncations(bench.db)).toBe(0)
  })
})

describe("the things an event names", () => {
  test("are an issue by its key and by the keys it had before, which its fields list", () => {
    const bench = openBench()

    append(bench, [
      issue("issue-1", { key: "OPS-7", fields: { status: "Todo", previousKeys: "ENG-142  WEB-3\tDOC-9" } }),
      // A list of keys is a text: a field of that name which holds anything else lists none.
      issue("issue-2", { key: "OPS-8", fields: { previousKeys: 142 } })
    ])

    const id = thing("issue-1")
    expect(readEntity(bench.db, id)).toEqual({
      id,
      type: "issue",
      accountId: ACCOUNT,
      source: "linear",
      objectId: "issue-1",
      label: "OPS-7",
      createdAt: at(0)
    })
    expect(names(bench.db)).toEqual(["OPS-7", "ENG-142", "WEB-3", "DOC-9", "OPS-8"])
    for (const key of ["OPS-7", "eng-142", "WEB-3", "doc 9"]) expect(resolveName(bench.db, key), key).toEqual(onlyThing("issue", id))
  })

  test("are a pull request by its key, and the repository it lies in by its name with and without the owner", () => {
    const bench = openBench()

    append(bench, [pullRequest("9001#214", personRef("github", "4102"))])

    expect(bench.db.all("SELECT type, source, object_id AS objectId, label FROM entity ORDER BY type")).toEqual([
      { type: "pull_request", source: "github", objectId: "9001#214", label: "#214" },
      { type: "repository", source: "github", objectId: "repository:tallybrook/ledger-service", label: "tallybrook/ledger-service" }
    ])
    expect(names(bench.db)).toEqual(["tallybrook/ledger-service", "ledger-service", "#214"])
    expect(resolveName(bench.db, "#214")).toEqual(onlyThing("pull_request", thing("9001#214", "github")))
    expect(identities(bench.db)).toEqual(["github:user:4102 unknown 09:00-09:00"])
  })

  test("are a pull request by its key alone: the field that lists an issue's earlier keys is no list of names on one", () => {
    const bench = openBench()

    append(bench, [pullRequest("9001#214", null, { previousKeys: "ENG-142 WEB-3" })])

    expect(names(bench.db)).toEqual(["tallybrook/ledger-service", "ledger-service", "#214"])
    for (const key of ["ENG-142", "WEB-3"]) expect(resolveName(bench.db, key), key).toEqual([])
  })

  test("are still a repository once its last item is deleted, found by both its names: no event says that a repository is gone", () => {
    const bench = openBench()
    const pull = pullRequest("9001#214")
    append(bench, [pull])
    const repository = thing("repository:tallybrook/ledger-service", "github")

    append(bench, [removal("tombstone", pull, at(5))])

    expect(things(bench.db)).toEqual([{ id: repository, type: "repository", label: "tallybrook/ledger-service", createdAt: at(0) }])
    expect(names(bench.db)).toEqual(["tallybrook/ledger-service", "ledger-service"])
    for (const name of ["ledger-service", "tallybrook/ledger-service"]) {
      expect(resolveName(bench.db, name), name).toEqual(onlyThing("repository", repository))
    }
    expect(resolveName(bench.db, "#214")).toEqual([])
  })

  test("date a new thing by this installation's clock and not by the source's: an issue of minute 3 that is stored at minute 0", () => {
    const bench = openBench()

    append(bench, [issue("issue-1", {}, { occurredAt: at(3) })])

    expect(bench.db.all("SELECT created_at AS createdAt FROM entity")).toEqual([{ createdAt: at(0) }])
  })

  test("keep an issue's earlier key when a newer version changes it, and a version that arrives late does not rename the issue", () => {
    const bench = openBench()

    append(bench, [issue("issue-1", { key: "ENG-142" }, { occurredAt: at(1) })])
    append(bench, [issue("issue-1", { key: "OPS-7" }, { occurredAt: at(9) })])
    append(bench, [issue("issue-1", { key: "WEB-3" }, { occurredAt: at(5) })])

    expect(bench.db.all("SELECT label FROM entity")).toEqual([{ label: "OPS-7" }])
    expect(names(bench.db)).toEqual(["ENG-142", "OPS-7", "WEB-3"])
  })

  test("are one thing for an issue that its source made a pull request under its id: of the type its newest version says, and found by its key", () => {
    const bench = openBench()
    const id = thing(NUMBER_FOURTEEN, "github")
    append(bench, [numberFourteen("issue", 1)])
    const asIssue = readEntity(bench.db, id)
    bench.clock.advance(2 * MINUTE)

    append(bench, [numberFourteen("pull_request", 5)])

    expect(asIssue).toMatchObject({ type: "issue", label: "#14", createdAt: at(0) })
    // The row and its date stay: of what the thing is, only what its newest version says follows.
    expect(readEntity(bench.db, id)).toEqual({ ...asIssue, type: "pull_request" })
    expect(bench.db.all("SELECT type FROM entity ORDER BY type")).toEqual([{ type: "pull_request" }, { type: "repository" }])
    expect(resolveName(bench.db, "#14")).toEqual(onlyThing("pull_request", id))
    expect(subjectTimeline(bench.db, id)?.subject).toMatchObject({ id, type: "pull_request", label: "#14" })
  })

  test("stay of the type an item's newest version says when a version from before its source made it a pull request arrives late", () => {
    const bench = openBench()
    const id = thing(NUMBER_FOURTEEN, "github")
    append(bench, [numberFourteen("issue", 1), numberFourteen("pull_request", 9)])

    append(bench, [numberFourteen("issue", 5)])

    expect(readHead(bench.db, { accountId: ACCOUNT, source: "github", objectId: NUMBER_FOURTEEN })).toMatchObject({ kind: "pull_request" })
    expect(readEntity(bench.db, id)).toMatchObject({ type: "pull_request", label: "#14" })
    expect(resolveName(bench.db, "#14")).toEqual(onlyThing("pull_request", id))
  })

  test("are a project by its title, and no other document", () => {
    const bench = openBench()
    const page = { title: "Billing migration", text: "Writes move to the ledger." }

    append(bench, [document("project:0301", page, { source: "linear" }), document("document:0302", page, { source: "linear" })])

    expect(bench.db.all("SELECT type, source, object_id AS objectId, label FROM entity")).toEqual([
      { type: "project", source: "linear", objectId: "project:0301", label: "Billing migration" }
    ])
    expect(names(bench.db)).toEqual(["Billing migration"])
    expect(resolveName(bench.db, "billing migration")).toEqual(onlyThing("project", thing("project:0301")))
  })

  test("keep a project's earlier title when a newer version changes it, and a version that arrives late does not rename the project", () => {
    const bench = openBench()
    const titled = (title: string, minute: number): SourceEvent =>
      document("project:0301", { title }, { source: "linear", occurredAt: at(minute) })

    append(bench, [titled("Billing move", 1)])
    append(bench, [titled("Billing migration", 9)])
    append(bench, [titled("Ledger cutover", 5)])

    expect(bench.db.all("SELECT label FROM entity")).toEqual([{ label: "Billing migration" }])
    expect(names(bench.db)).toEqual(["Billing move", "Billing migration", "Ledger cutover"])
  })

  test("are nothing for an issue's version that is stored without its content, behind a deletion: of the people it names, only whoever did it is seen", () => {
    const bench = openBench()
    const changes = [change("assignee", { to: "Theo Brandt", at: at(1), actorRef: SAM, toRef: THEO })]
    const first = issue("issue-1", { key: "ENG-142", changes, refs: { assignee: [THEO] } }, { occurredAt: at(1), actorRef: MAYA })
    append(bench, [removal("tombstone", first, at(5))])

    append(bench, [first])

    expect(held(bench.db)).toEqual({ identity: 1, principal: 1, alias: 0, entity: 0 })
    expect(identities(bench.db)).toEqual(["linear:user:u-maya unknown 09:01-09:01"])
  })

  test("are named again from the versions the log still holds when a deletion lands behind a newer version: by what those say, and by nothing an older one said", () => {
    const bench = openBench()
    const page = document("project:0301", { title: "Billing move" }, { source: "linear", occurredAt: at(1) })
    const first = issue("issue-1", { key: "ENG-142", fields: { previousKeys: "WEB-3" } }, { occurredAt: at(1) })
    append(bench, [first, page])
    append(bench, [
      issue("issue-1", { key: "OPS-7" }, { occurredAt: at(9) }),
      issue("issue-1", { key: "OPS-6" }, { occurredAt: at(7) }),
      document("project:0301", { title: "Billing migration" }, { source: "linear", occurredAt: at(9) })
    ])
    const before = things(bench.db)
    bench.clock.advance(2 * MINUTE)

    const deleted = append(bench, [removal("tombstone", first, at(5)), removal("tombstone", page, at(5))])

    expect(before).toEqual([
      { id: thing("issue-1"), type: "issue", label: "OPS-7", createdAt: at(0) },
      { id: thing("project:0301"), type: "project", label: "Billing migration", createdAt: at(0) }
    ])
    // Each was erased with what the deletion took and made again in the same transaction, at this installation's time.
    expect(things(bench.db)).toEqual(before.map((entity) => ({ ...entity, createdAt: at(2) })))
    expect(deleted.changedSubjects).toEqual([thing("issue-1"), thing("project:0301")].sort())
    expect(names(bench.db)).toEqual(["OPS-6", "OPS-7", "Billing migration"])
    expect(resolveName(bench.db, "OPS-7")).toEqual(onlyThing("issue", thing("issue-1")))
    for (const gone of ["ENG-142", "WEB-3", "Billing move"]) expect(resolveName(bench.db, gone), gone).toEqual([])
  })

  test("are of the type the newest version left says when a deletion lands behind an issue's version and the pull request it was made: both name the thing again, the older first", () => {
    const bench = openBench()
    const id = thing(NUMBER_FOURTEEN, "github")
    const first = numberFourteen("issue", 1)
    append(bench, [first, numberFourteen("pull_request", 9), numberFourteen("issue", 5)])
    bench.clock.advance(2 * MINUTE)

    append(bench, [removal("tombstone", first, at(3))])

    // Made again at this installation's time from the versions of minutes 5 and 9: the first of them an issue's.
    expect(readEntity(bench.db, id)).toMatchObject({ type: "pull_request", label: "#14", createdAt: at(2) })
    expect(resolveName(bench.db, "#14")).toEqual(onlyThing("pull_request", id))
    expect(subjectTimeline(bench.db, id)?.subject.type).toBe("pull_request")
  })
})

describe("what a batch names", () => {
  test("is stored with the batch or not at all: when its last event is refused, the people and the things of the events before it are gone too", () => {
    const bench = openBench()
    refuseObject(bench.db, "m3")
    const batch = [person("u-maya"), issue("issue-1", {}, { actorRef: THEO }), message("m3")]

    expect(() => append(bench, batch)).toThrow(/^refused by the test$/)

    expect(held(bench.db)).toEqual({ identity: 0, principal: 0, alias: 0, entity: 0 })
    bench.db.exec("DROP TRIGGER refuse_object")
    append(bench, batch)
    expect(held(bench.db)).toEqual({ identity: 2, principal: 2, alias: 3, entity: 1 })
  })

  test("holds nothing of an event the schema refuses", () => {
    const bench = openBench()

    const stored = append(bench, [{ ...person("u-maya"), objectId: "u-maya", actorRef: THEO }])

    expect(stored).toMatchObject({ inserted: 0, failures: 1 })
    expect(held(bench.db)).toEqual({ identity: 0, principal: 0, alias: 0, entity: 0 })
  })
})

describe("a deletion that lands behind a version the schema no longer takes", () => {
  /** Stores by hand a version of the issue as another build might have stored it: the append takes no content the schema refuses. */
  function refused(db: Db, minute: number): void {
    insert(db, "source_event", {
      event_id: `event-by-hand-${minute}`,
      account_id: ACCOUNT,
      source: "linear",
      kind: "issue",
      object_id: "issue-1",
      source_version: at(minute),
      op: "upsert",
      via: "poll",
      occurred_at: at(minute),
      received_at: at(0),
      actor_ref: null,
      content_hash: "by-hand",
      visibility: "public",
      payload_json: JSON.stringify({ key: `BAD-${minute}` })
    })
  }

  test("is stored all the same and erases the content from before it: the issue is named by the versions the schema takes, the last of them as the newest", () => {
    const bench = openBench()
    append(bench, [
      issue("issue-1", { key: "ENG-1" }, { occurredAt: at(1) }),
      issue("issue-1", { key: "OPS-5" }, { occurredAt: at(6) }),
      issue("issue-1", { key: "OPS-6" }, { occurredAt: at(8) })
    ])
    // One between the two that are left, and one newer than both.
    refused(bench.db, 7)
    refused(bench.db, 9)
    const late = [removal("tombstone", issue("issue-1"), at(5))]

    const stored = append(bench, late)

    expect(stored).toMatchObject({ inserted: 1, failures: 0, changedSubjects: [thing("issue-1")] })
    expect(
      bench.db.all("SELECT op, occurred_at AS occurredAt, payload_json IS NULL AS emptied FROM source_event ORDER BY occurred_at")
    ).toEqual([
      { op: "upsert", occurredAt: at(1), emptied: 1 },
      { op: "tombstone", occurredAt: at(5), emptied: 1 },
      { op: "upsert", occurredAt: at(6), emptied: 0 },
      { op: "upsert", occurredAt: at(7), emptied: 0 },
      { op: "upsert", occurredAt: at(8), emptied: 0 },
      { op: "upsert", occurredAt: at(9), emptied: 0 }
    ])
    expect(things(bench.db)).toMatchObject([{ id: thing("issue-1"), type: "issue", label: "OPS-6" }])
    expect(names(bench.db)).toEqual(["OPS-5", "OPS-6"])
    expect(resolveName(bench.db, "ENG-1")).toEqual([])
    // The stream's next run finds the deletion in the log.
    expect(append(bench, late)).toMatchObject({ inserted: 0, duplicates: 1 })
  })

  test("is stored when a reading reports it, too", () => {
    const bench = openBench()
    append(bench, [issue("issue-1", { key: "ENG-1" }, { occurredAt: at(1) }), issue("issue-1", { key: "OPS-7" }, { occurredAt: at(9) })])
    refused(bench.db, 7)
    const reading: Reading = { events: [], gone: [{ objectId: "issue-1", kind: "issue", how: "deleted" }], failures: [], at: at(5) }

    const gone = appendReading(bench, { accountId: ACCOUNT, stream: STREAM, source: "linear", reading })

    expect(gone).toMatchObject({ inserted: 1, changedSubjects: [thing("issue-1")] })
    expect(bench.db.all("SELECT op, payload_json IS NULL AS emptied FROM source_event ORDER BY occurred_at")).toEqual([
      { op: "upsert", emptied: 1 },
      { op: "tombstone", emptied: 1 },
      { op: "upsert", emptied: 0 },
      { op: "upsert", emptied: 0 }
    ])
    expect(names(bench.db)).toEqual(["OPS-7"])
  })
})

describe("what a reading names", () => {
  test("is stored as a batch's is, and a deletion the reading writes takes a person's names and an issue's as one from the source does", () => {
    const bench = openBench()
    const read = (part: Partial<Reading>) =>
      appendReading(bench, {
        accountId: ACCOUNT,
        stream: STREAM,
        source: "linear",
        reading: { events: [], gone: [], failures: [], at: at(0), ...part }
      })
    read({ events: [person("u-maya"), issue("issue-1", {}, { actorRef: THEO })] })
    const stored = { held: held(bench.db), names: names(bench.db) }

    const gone = read({
      gone: [
        { objectId: MAYA, kind: "person", how: "deleted" },
        { objectId: "issue-1", kind: "issue", how: "deleted" }
      ],
      at: at(5)
    })

    expect(stored).toEqual({ held: { identity: 2, principal: 2, alias: 3, entity: 1 }, names: ["Maya Okafor", "Maya", "ENG-142"] })
    expect(gone).toMatchObject({ inserted: 2, changedSubjects: [thing("issue-1")] })
    // Both identities stay as the record that their ids were seen, and neither is called anything.
    expect(held(bench.db)).toEqual({ identity: 2, principal: 2, alias: 0, entity: 0 })
    expect(identityOf(bench.db, MAYA)).toMatchObject({ displayName: null, handle: null, emailNorm: null })
  })
})

describe("an account that is removed", () => {
  test("takes with it every person, identity, name and thing its events made, and the same events then make the same people again", async () => {
    const bench = openBench(clockAfter(SMALL_WORKSPACE))
    await loadSample(bench)
    const loaded = { held: held(bench.db), people: people(bench.db) }
    const found = [resolveName(bench.db, "ENG-101"), resolveName(bench.db, "Maya Okafor")]

    disconnectAccount(bench, ACCOUNT)
    const foundOnceAsked = [resolveName(bench.db, "ENG-101"), resolveName(bench.db, "Maya Okafor")]
    const removed = await drain(bench, disconnectHandlers(bench))

    expect(loaded.held).toEqual({ identity: 14, principal: 7, alias: 33, entity: 5 })
    expect(found).toMatchObject([[{ kind: "entity", type: "issue" }], [{ kind: "person" }]])
    expect(foundOnceAsked).toEqual([[], []])
    expect(removed).toMatchObject({ failed: 0 })
    expect(held(bench.db)).toEqual({ identity: 0, principal: 0, alias: 0, entity: 0 })
    expect(bench.db.get("SELECT count(*) AS parts FROM alias_tri")).toEqual({ parts: 0 })
    expect(bench.db.all("SELECT id FROM source_account")).toEqual([])
    connect(bench.db, ACCOUNT)
    await loadSample(bench)
    expect({ held: held(bench.db), people: people(bench.db) }).toEqual(loaded)
  })

  test("leaves a person another account still knows, who from the moment the removal is asked for is named and found as that account alone names them", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [person("U01", { displayName: "Maya Okafor-Reyes", handle: "mreyes" }, { source: "slack" })])
    append(bench, [person("u-maya", { handle: "mo" }, { occurredAt: at(1) })], { accountId: OTHER_ACCOUNT })
    const stays = identityOf(bench.db, MAYA, "linear", OTHER_ACCOUNT)
    const maya = stays?.principalId ?? ""
    const before = { name: readPrincipal(bench.db, maya)?.displayName, found: resolveName(bench.db, "mreyes") }

    disconnectAccount(bench, ACCOUNT)

    expect(stays).toMatchObject({ linkMethod: "email", principalId: identityOf(bench.db, MAYA_CHAT, "slack")?.principalId })
    expect(before).toEqual({ name: "Maya Okafor-Reyes", found: onlyPerson(maya) })
    expect(readPrincipal(bench.db, maya)?.displayName).toBe("Maya Okafor")
    expect(resolveName(bench.db, "mo")).toEqual(onlyPerson(maya))
    for (const gone of ["Maya Okafor-Reyes", "mreyes"]) expect(resolveName(bench.db, gone), gone).toEqual([])

    expect(await drain(bench, disconnectHandlers(bench))).toMatchObject({ failed: 0 })

    expect(identityOf(bench.db, MAYA, "linear", OTHER_ACCOUNT)).toEqual(stays)
    expect(people(bench.db)).toEqual([{ id: maya, name: "Maya Okafor" }])
    expect(names(bench.db)).toEqual(["Maya Okafor", "Maya", "mo"])
    expect(held(bench.db)).toMatchObject({ identity: 1, principal: 1 })
  })

  test("leaves a person another account still knows under the id and the time they were made with, which its own identity and its own event gave", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [person("U01", {}, { source: "slack", occurredAt: at(3) })])
    append(bench, [person("u-maya", {}, { occurredAt: at(7) })], { accountId: OTHER_ACCOUNT })
    const madeFor = principalIdOf(identityIdOf(ACCOUNT, "slack", MAYA_CHAT))

    disconnectAccount(bench, ACCOUNT)
    expect(await drain(bench, disconnectHandlers(bench))).toMatchObject({ failed: 0 })

    // No row of the removed account is left, and no event of it: the person's id and time are what still come from it.
    expect(bench.db.all("SELECT id FROM source_account")).toEqual([{ id: OTHER_ACCOUNT }])
    expect(bench.db.all("SELECT account_id AS accountId, occurred_at AS occurredAt FROM source_event")).toEqual([
      { accountId: OTHER_ACCOUNT, occurredAt: at(7) }
    ])
    expect(bench.db.all("SELECT account_id AS accountId, principal_id AS principalId FROM identity")).toEqual([
      { accountId: OTHER_ACCOUNT, principalId: madeFor }
    ])
    expect(bench.db.all("SELECT id, created_at AS createdAt FROM principal")).toEqual([{ id: madeFor, createdAt: at(3) }])
  })

  test("and connected again under its id gives the identity back to the person who was made for it and whom another account kept", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    const own = person("U01", { handle: "mreyes" }, { source: "slack" })
    append(bench, [own])
    append(bench, [person("u-maya", { handle: "mo" }, { occurredAt: at(1) })], { accountId: OTHER_ACCOUNT })
    const maya = principalIdOf(identityIdOf(ACCOUNT, "slack", MAYA_CHAT))
    disconnectAccount(bench, ACCOUNT)
    expect(await drain(bench, disconnectHandlers(bench))).toMatchObject({ failed: 0 })
    expect(identityOf(bench.db, MAYA_CHAT, "slack")).toBeUndefined()
    expect(people(bench.db)).toEqual([{ id: maya, name: "Maya Okafor" }])

    connect(bench.db, ACCOUNT)
    // First an event that only names her, as a message names whoever wrote it, and then her own.
    append(bench, [message("m-1", {}, { actorRef: MAYA_CHAT })])
    const asAnActor = { identity: identityOf(bench.db, MAYA_CHAT, "slack"), people: people(bench.db) }
    append(bench, [own])

    expect(asAnActor.identity).toMatchObject({ principalId: maya, linkMethod: "alone", displayName: null })
    expect(asAnActor.people).toEqual([{ id: maya, name: "Maya Okafor" }])
    expect(identityOf(bench.db, MAYA_CHAT, "slack")).toMatchObject({ principalId: maya, linkMethod: "alone", displayName: "Maya Okafor" })
    expect(people(bench.db)).toEqual([{ id: maya, name: "Maya Okafor" }])
    expect(held(bench.db)).toMatchObject({ identity: 2, principal: 1 })
    for (const handle of ["mreyes", "mo"]) expect(resolveName(bench.db, handle), handle).toEqual(onlyPerson(maya))
  })
})
