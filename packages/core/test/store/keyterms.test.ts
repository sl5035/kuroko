import { describe, expect, test } from "vitest"
import { STATUS_CATEGORIES } from "../../src/connectors/contract"
import { insertAccount } from "../../src/store/accounts"
import type { Db } from "../../src/store/database"
import {
  issuePrefixes,
  openProjectNames,
  peopleNamedSince,
  peopleWithAddress,
  readPrincipal,
  repositoryNames,
  spokenName
} from "../../src/store/index"
import { sampleBench } from "../server/support"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CREATED, timelineDatabase } from "./timelineTables/support"

const GIT = "acct-git"
/** A second account of the code host, which knows some of the repositories and objects the first one knows. */
const GIT_TOO = "acct-git-too"
const GONE = "acct-gone"
const SINCE = "2026-11-07T00:00:00.000Z"
const JUST_BEFORE = "2026-11-06T23:59:59.999Z"

/** The tests' database with three accounts more: two of GitHub, and one that is on its way out. */
function database(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: GIT, source: "github", label: "A made-up owner", config: {}, status: "connected", createdAt: CREATED })
  insertAccount(db, {
    id: GIT_TOO,
    source: "github",
    label: "The same owner, by another token",
    config: {},
    status: "connected",
    createdAt: CREATED
  })
  insertAccount(db, {
    id: GONE,
    source: "linear",
    label: "A workspace that was removed",
    config: {},
    status: "disconnected",
    createdAt: CREATED
  })
  return db
}

function sourceOf(account: string): string {
  return account === GIT || account === GIT_TOO ? "github" : "linear"
}

interface Seen {
  id: string
  name: string | null
  seen: string
  person?: string
  account?: string
  handle?: string | null
  kind?: string
  first?: string
  /** What the newest version of the person's own entry at the source is; left out, the source sent none. */
  entry?: "upsert" | "absent" | "tombstone"
}

/** One identity, of a person of its own unless it names one. */
function identity(
  db: Db,
  { id, name, seen, person = `person-${id}`, account = ACCOUNT, handle = id, kind = "person", first = CREATED, entry }: Seen
): void {
  if (db.get("SELECT 1 AS found FROM principal WHERE id = ?", person) === undefined) {
    insert(db, "principal", { id: person, display_name: name, is_self: 0, created_at: CREATED })
  }
  insert(db, "identity", {
    id,
    account_id: account,
    source: sourceOf(account),
    external_id: `external-${id}`,
    handle,
    display_name: name,
    email_norm: null,
    kind,
    principal_id: person,
    link_method: "alone",
    pinned: 0,
    first_seen_at: first,
    last_seen_at: seen
  })
  if (entry === undefined) return
  // A person's own entry is the object every event of the source names them by.
  const { lastInsertRowid } = db.run(
    `INSERT INTO source_event (event_id, account_id, source, kind, object_id, source_version, op, via, occurred_at, received_at,
       actor_ref, content_hash, visibility, payload_json) VALUES (?, ?, ?, 'person', ?, '1', ?, 'poll', ?, ?, NULL, ?, 'public', ?)`,
    `event-${account}-${id}`,
    account,
    sourceOf(account),
    `external-${id}`,
    entry,
    CREATED,
    CREATED,
    `hash-${id}`,
    entry === "upsert" ? JSON.stringify({ displayName: name }) : null
  )
  insert(db, "object_head", {
    account_id: account,
    source: sourceOf(account),
    object_id: `external-${id}`,
    kind: "person",
    latest_seq: lastInsertRowid,
    op: entry,
    occurred_at: CREATED,
    source_version: "1",
    created_at: CREATED,
    parent_id: null,
    container_id: null,
    key: null
  })
}

interface Thing {
  id: string
  type: "project" | "repository" | "issue" | "pull_request"
  label: string
  account?: string
  /** What the newest version of its object says; left out, the thing has no object of its own. */
  payload?: object
  op?: string
  container?: string | null
}

/** One entity, with the newest version of its object when it has one. Two accounts may each hold an object of one id. */
function thing(db: Db, { id, type, label, account = ACCOUNT, payload, op = "upsert", container = null }: Thing): void {
  const source = sourceOf(account)
  const objectId = `${type}:${id}`
  insert(db, "entity", {
    id: `entity-${account}-${id}`,
    type,
    account_id: account,
    source,
    object_id: objectId,
    label,
    created_at: CREATED
  })
  if (payload === undefined) return
  const { lastInsertRowid } = db.run(
    `INSERT INTO source_event (event_id, account_id, source, kind, object_id, source_version, op, via, occurred_at, received_at,
       actor_ref, content_hash, visibility, payload_json) VALUES (?, ?, ?, 'document', ?, '1', ?, 'poll', ?, ?, NULL, ?, 'public', ?)`,
    `event-${account}-${id}`,
    account,
    source,
    objectId,
    op,
    CREATED,
    CREATED,
    `hash-${id}`,
    op === "upsert" ? JSON.stringify(payload) : null
  )
  insert(db, "object_head", {
    account_id: account,
    source,
    object_id: objectId,
    kind: type === "project" ? "document" : type,
    latest_seq: lastInsertRowid,
    op,
    occurred_at: CREATED,
    source_version: "1",
    created_at: CREATED,
    parent_id: null,
    container_id: container,
    key: type === "issue" || type === "pull_request" ? label : null
  })
}

/** What a plan reads whole: each table, index or list of rows it scans, by its name in the statement. */
function scans(steps: string): string[] {
  return steps.match(/\bSCAN \S+/g) ?? []
}

describe("the people an event named", () => {
  test("are those named at the moment asked for or later, and not one named a millisecond before", () => {
    const db = database()
    identity(db, { id: "maya", name: "Maya Okafor", seen: SINCE })
    identity(db, { id: "theo", name: "Theo Brandt", seen: JUST_BEFORE })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Maya Okafor"])
    expect(peopleNamedSince(db, JUST_BEFORE, 100)).toEqual(["Maya Okafor", "Theo Brandt"])
  })

  test("come the one named last first, two named at one moment in the order of their ids, and no more of them than asked for", () => {
    const db = database()
    identity(db, { id: "a", name: "Sam Whitlock", seen: "2026-11-08T10:00:00.000Z" })
    identity(db, { id: "b", name: "Ines Calder", seen: "2026-11-09T10:00:00.000Z" })
    identity(db, { id: "c", name: "Jonas Reiter", seen: "2026-11-08T10:00:00.000Z" })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Ines Calder", "Sam Whitlock", "Jonas Reiter"])
    expect(peopleNamedSince(db, SINCE, 2)).toEqual(["Ines Calder", "Sam Whitlock"])
    expect(peopleNamedSince(db, SINCE, 0)).toEqual([])
  })

  test("come once each, at the newest of their identities' times, by the name of the identity that was seen first", () => {
    const db = database()
    identity(db, {
      id: "maya-linear",
      person: "maya",
      name: "Maya Okafor",
      seen: "2026-11-08T10:00:00.000Z",
      first: "2026-01-01T00:00:00.000Z"
    })
    identity(db, {
      id: "maya-git",
      person: "maya",
      account: GIT,
      name: "Maya O.",
      seen: "2026-11-10T10:00:00.000Z",
      first: "2026-02-01T00:00:00.000Z"
    })
    identity(db, { id: "theo", name: "Theo Brandt", seen: "2026-11-09T10:00:00.000Z" })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Maya Okafor", "Theo Brandt"])
  })

  test("leave out a person only a login names, one with no name, a bot, an identity of an unknown kind and one of an account on its way out", () => {
    const db = database()
    const seen = "2026-11-08T10:00:00.000Z"
    identity(db, { id: "tbrandt", account: GIT, name: "tbrandt", handle: "tbrandt", seen })
    identity(db, { id: "nameless", name: null, seen })
    identity(db, { id: "bot", name: "Dependency Bot", kind: "bot", seen })
    identity(db, { id: "unknown", name: "Somebody Else", kind: "unknown", seen })
    identity(db, { id: "gone", account: GONE, name: "Priya Raman", seen })
    identity(db, { id: "sam", name: "Sam Whitlock", seen })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Sam Whitlock"])
  })

  test("leave a name out as a login only where it is the handle to the letter", () => {
    const db = database()
    const seen = "2026-11-08T10:00:00.000Z"
    // A first name is what a meeting says, though it is also the handle in other capitals.
    identity(db, { id: "maya", name: "Maya", handle: "maya", seen })
    identity(db, { id: "theo", account: GIT, name: "TBrandt", handle: "tbrandt", seen })
    identity(db, { id: "numbat", account: GIT, name: "numbat", handle: "numbat", seen })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Maya", "TBrandt"])
  })

  test("name a person an account in use and one on its way out both know by the name the one in use gives", () => {
    const db = database()
    identity(db, {
      id: "old",
      person: "ines",
      account: GONE,
      name: "Ines C.",
      seen: "2026-11-09T10:00:00.000Z",
      first: "2026-01-01T00:00:00.000Z"
    })
    identity(db, { id: "new", person: "ines", name: "Ines Calder", seen: "2026-11-08T10:00:00.000Z", first: "2026-02-01T00:00:00.000Z" })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Ines Calder"])
  })

  test("leave out a person whom only an account on its way out named since, though an account in use named them before", () => {
    const db = database()
    identity(db, { id: "in-use", person: "ines", name: "Ines Calder", seen: "2026-09-01T10:00:00.000Z" })
    identity(db, { id: "old", person: "ines", account: GONE, name: "Ines C.", seen: "2026-11-09T10:00:00.000Z" })
    identity(db, { id: "sam", name: "Sam Whitlock", seen: "2026-11-08T10:00:00.000Z" })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Sam Whitlock"])
  })

  test("are named by the identity seen first that gives a name other than a login, past one with none and one with a login", () => {
    const db = database()
    const seen = "2026-11-08T10:00:00.000Z"
    identity(db, { id: "nameless", person: "theo", name: null, seen, first: "2026-01-01T00:00:00.000Z" })
    identity(db, {
      id: "tbrandt",
      person: "theo",
      account: GIT,
      name: "tbrandt",
      handle: "tbrandt",
      seen,
      first: "2026-02-01T00:00:00.000Z"
    })
    identity(db, { id: "theo", person: "theo", name: "Theo Brandt", seen, first: "2026-03-01T00:00:00.000Z" })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Theo Brandt"])
  })

  test("are named by the identity of the lower id of two seen first at one moment", () => {
    const db = database()
    const seen = "2026-11-08T10:00:00.000Z"
    // Stored first, so that the order of storing is not that of the ids.
    identity(db, { id: "maya-z", person: "maya", name: "Maya O.", seen })
    identity(db, { id: "maya-a", person: "maya", account: GIT, name: "Maya Okafor", seen })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Maya Okafor"])
  })

  test("take no name from an identity whose own entry is out of sight: a person goes by the next one's, or is left out when there is none", () => {
    const db = database()
    const seen = "2026-11-08T10:00:00.000Z"
    identity(db, { id: "priya", name: "Priya Raman", seen, entry: "absent" })
    // Of Ines's two identities, the one seen first went out of sight with its entry.
    identity(db, { id: "ines-linear", person: "ines", name: "Ines C.", seen, first: "2026-01-01T00:00:00.000Z", entry: "absent" })
    identity(db, {
      id: "ines-git",
      person: "ines",
      account: GIT,
      name: "Ines Calder",
      seen,
      first: "2026-02-01T00:00:00.000Z",
      entry: "upsert"
    })
    identity(db, { id: "sam", name: "Sam Whitlock", seen, entry: "upsert" })

    expect(peopleNamedSince(db, SINCE, 100)).toEqual(["Ines Calder", "Sam Whitlock"])
  })

  test("are read from the identities through the index of their person, each account and own entry by its key, and nothing else is read whole", () => {
    const steps = planOf(database(), (noting) => peopleNamedSince(noting, SINCE, 50))

    expect(steps).toContain("SCAN i USING INDEX identity_principal")
    expect(steps).toContain("SEARCH n USING INDEX identity_principal (principal_id=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).toContain("SEARCH ns USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).toContain("SEARCH h USING INDEX sqlite_autoindex_object_head_1 (account_id=? AND source=? AND object_id=?)")
    expect(scans(steps)).toEqual(["SCAN i"])
    expect(steps).not.toContain("AUTOMATIC")
  })
})

describe("what one person is called among the key terms", () => {
  test("is, for each person of the sample workspace, the name the people an event named go by", async () => {
    const { db } = await sampleBench()
    const addresses = ["ines", "jonas", "maya", "sam", "theo"].map((name) => `${name}@tallybrook.example`)

    const named = addresses.flatMap((address) => peopleWithAddress(db, address)).map((id) => spokenName(db, id))

    expect(named).toEqual(["Ines Calder", "Jonas Reiter", "Maya Okafor", "Sam Whitlock", "Theo Brandt"])
    expect(peopleNamedSince(db, "", 100).toSorted()).toEqual(named)
  })

  test("is none for a person only a login names, whom readPrincipal names by it", () => {
    const db = database()
    identity(db, { id: "numbat", account: GIT, name: "numbat", handle: "numbat", seen: SINCE })

    expect(readPrincipal(db, "person-numbat")?.displayName).toBe("numbat")
    expect(spokenName(db, "person-numbat")).toBeUndefined()
  })

  test("is none for a person whose only identity's own entry was deleted, and for one only an account on its way out names", () => {
    const db = database()
    identity(db, { id: "sam", name: "Sam Whitlock", seen: SINCE, entry: "upsert" })
    identity(db, { id: "priya", name: "Priya Raman", seen: SINCE, entry: "tombstone" })
    identity(db, { id: "gone", account: GONE, name: "Ines Calder", seen: SINCE })

    expect(spokenName(db, "person-sam")).toBe("Sam Whitlock")
    expect(spokenName(db, "person-priya")).toBeUndefined()
    expect(spokenName(db, "person-gone")).toBeUndefined()
    expect(spokenName(db, "nobody")).toBeUndefined()
  })

  test("is read from the person's identities through the index of their person, each account and own entry by its key", () => {
    const steps = planOf(database(), (noting) => spokenName(noting, "person-maya"))

    expect(steps).toContain("SEARCH n USING INDEX identity_principal (principal_id=?)")
    expect(steps).toContain("SEARCH ns USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).toContain("SEARCH h USING INDEX sqlite_autoindex_object_head_1 (account_id=? AND source=? AND object_id=?)")
    // The statement's one row comes from no table.
    expect(scans(steps)).toEqual(["SCAN CONSTANT"])
    expect(steps).not.toContain("AUTOMATIC")
  })
})

describe("the open projects", () => {
  test("are those in the backlog, to do or started, by title, and no more of them than asked for", () => {
    const db = database()
    thing(db, { id: "p1", type: "project", label: "Ledger cutover", payload: { statusCategory: "started" } })
    thing(db, { id: "p2", type: "project", label: "Billing migration", payload: { statusCategory: "backlog" } })
    thing(db, { id: "p3", type: "project", label: "Invoice export", payload: { statusCategory: "todo" } })

    expect(openProjectNames(db, 100)).toEqual(["Billing migration", "Invoice export", "Ledger cutover"])
    expect(openProjectNames(db, 2)).toEqual(["Billing migration", "Invoice export"])
  })

  test("are those of three of the five status categories a source can report, and none of no category", () => {
    const db = database()
    for (const category of [...STATUS_CATEGORIES, null]) {
      thing(db, { id: `p-${category}`, type: "project", label: `Project ${category}`, payload: { statusCategory: category } })
    }

    expect(STATUS_CATEGORIES).toHaveLength(5)
    expect(openProjectNames(db, 100)).toEqual(["Project backlog", "Project started", "Project todo"])
  })

  test("leave out a project that was deleted, one that went out of sight and one of an account on its way out", () => {
    const db = database()
    thing(db, { id: "p1", type: "project", label: "Deleted project", payload: { statusCategory: "started" }, op: "tombstone" })
    thing(db, { id: "p2", type: "project", label: "Unseen project", payload: { statusCategory: "started" }, op: "absent" })
    thing(db, { id: "p3", type: "project", label: "Removed project", account: GONE, payload: { statusCategory: "started" } })
    thing(db, { id: "p4", type: "project", label: "Open project", payload: { statusCategory: "started" } })
    // Another account in use holds a live object under the deleted one's id: only a project's own head says it is live.
    thing(db, { id: "p5", type: "project", label: "Deleted in one account", account: GIT, payload: {}, op: "tombstone" })
    thing(db, { id: "p5", type: "project", label: "Live in another", account: GIT_TOO, payload: { statusCategory: "started" } })

    expect(openProjectNames(db, 100)).toEqual(["Live in another", "Open project"])
  })

  test("are found by a scan of the entities, and each one's head and newest version by their keys", () => {
    const steps = planOf(database(), (noting) => openProjectNames(noting, 50))

    expect(steps).toContain("SEARCH h USING INDEX sqlite_autoindex_object_head_1 (account_id=? AND source=? AND object_id=?)")
    expect(steps).toContain("SEARCH v USING INTEGER PRIMARY KEY (rowid=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(scans(steps)).toEqual(["SCAN e"])
    expect(steps).not.toContain("AUTOMATIC")
  })
})

describe("the repositories", () => {
  test("are named without their owner, those that hold a live item alone, in the order of their whole names", () => {
    const db = database()
    thing(db, { id: "r1", type: "repository", label: "tallybrook/ledger-service", account: GIT })
    thing(db, { id: "r2", type: "repository", label: "tallybrook/empty-repo", account: GIT })
    thing(db, { id: "r3", type: "repository", label: "tallybrook/old-name", account: GIT })
    thing(db, { id: "r4", type: "repository", label: "attic", account: GIT })
    thing(db, { id: "r5", type: "repository", label: "platform/web-portal", account: GIT })
    thing(db, { id: "7", type: "pull_request", label: "#7", account: GIT, payload: {}, container: "tallybrook/ledger-service" })
    thing(db, { id: "8", type: "pull_request", label: "#8", account: GIT, payload: {}, op: "tombstone", container: "tallybrook/old-name" })
    thing(db, { id: "9", type: "pull_request", label: "#9", account: GIT, payload: {}, container: "attic" })
    thing(db, { id: "10", type: "pull_request", label: "#10", account: GIT, payload: {}, container: "platform/web-portal" })

    expect(repositoryNames(db, 100)).toEqual(["attic", "web-portal", "ledger-service"])
    expect(repositoryNames(db, 1)).toEqual(["attic"])
  })

  test("leave out a repository of an account on its way out, and one in which only another account's item is live", () => {
    const db = database()
    thing(db, { id: "r1", type: "repository", label: "tallybrook/removed", account: GONE })
    thing(db, { id: "1", type: "pull_request", label: "#1", account: GONE, payload: {}, container: "tallybrook/removed" })
    // Both accounts know the repository: its only item in this one was deleted, and one in the other is live.
    thing(db, { id: "r2", type: "repository", label: "tallybrook/old-name", account: GIT })
    thing(db, { id: "2", type: "pull_request", label: "#2", account: GIT, payload: {}, op: "tombstone", container: "tallybrook/old-name" })
    thing(db, { id: "3", type: "pull_request", label: "#3", account: GIT_TOO, payload: {}, container: "tallybrook/old-name" })
    thing(db, { id: "r3", type: "repository", label: "tallybrook/ledger-service", account: GIT })
    thing(db, { id: "4", type: "pull_request", label: "#4", account: GIT, payload: {}, container: "tallybrook/ledger-service" })

    expect(repositoryNames(db, 100)).toEqual(["ledger-service"])
  })

  test("are found by a scan of the entities, and each one's live item through the index of containers", () => {
    const steps = planOf(database(), (noting) => repositoryNames(noting, 50))

    expect(steps).toContain("SEARCH h EXISTS USING INDEX object_head_container (account_id=? AND source=? AND container_id=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(scans(steps)).toEqual(["SCAN e"])
    expect(steps).not.toContain("AUTOMATIC")
  })
})

describe("the issue prefixes", () => {
  test("are what the keys of live issues begin with before their hyphen, each once, in order, and no more of them than asked for", () => {
    const db = database()
    thing(db, { id: "i1", type: "issue", label: "PLAT-2291", payload: {} })
    thing(db, { id: "i2", type: "issue", label: "ENG-7", payload: {} })
    thing(db, { id: "i3", type: "issue", label: "ENG-102", payload: {} })
    thing(db, { id: "i4", type: "issue", label: "OPS-1", account: GONE, payload: {} })
    thing(db, { id: "i5", type: "issue", label: "#12", account: GIT, payload: {} })
    thing(db, { id: "i6", type: "issue", label: "-7", payload: {} })
    thing(db, { id: "i7", type: "pull_request", label: "WEB-3", account: GIT, payload: {} })

    expect(issuePrefixes(db, 100)).toEqual(["ENG", "PLAT"])
    expect(issuePrefixes(db, 1)).toEqual(["ENG"])
  })

  test("leave out a prefix none of whose issues is live, whatever else begins like it or is called by it", () => {
    const db = database()
    // SEC is out of sight and OLD was deleted. Of OPS one issue is out of sight and one is live.
    thing(db, { id: "i1", type: "issue", label: "SEC-1", payload: {}, op: "absent" })
    thing(db, { id: "i2", type: "issue", label: "SEC-2", payload: {}, op: "absent" })
    thing(db, { id: "i3", type: "issue", label: "OLD-4", payload: {}, op: "tombstone" })
    thing(db, { id: "i4", type: "issue", label: "OPS-1", payload: {}, op: "absent" })
    thing(db, { id: "i5", type: "issue", label: "OPS-2", payload: {} })
    // OP has no live issue, though the key of one that is live begins with the same letters.
    thing(db, { id: "i6", type: "issue", label: "OP-1", payload: {}, op: "absent" })
    // WEB lives on in a pull request alone, and OUT in an account on its way out alone.
    thing(db, { id: "i7", type: "issue", label: "WEB-9", account: GIT, payload: {}, op: "absent" })
    thing(db, { id: "i8", type: "pull_request", label: "WEB-3", account: GIT, payload: {} })
    thing(db, { id: "i9", type: "issue", label: "OUT-1", payload: {}, op: "absent" })
    thing(db, { id: "i10", type: "issue", label: "OUT-2", account: GONE, payload: {} })

    // The tests' database holds an entity for ENG-101 and no version of it.
    expect(issuePrefixes(db, 100)).toEqual(["OPS"])
  })

  test("are found by a scan of the entities, and each one's live issue by a walk of the index of keys between two bounds", () => {
    const steps = planOf(database(), (noting) => issuePrefixes(noting, 50))

    expect(steps).toContain("SEARCH h USING INDEX object_head_key (key>? AND key<?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    // What else is read whole is the statement's own list of prefixes, made once from the entities.
    expect(scans(steps)).toEqual(["SCAN entity", "SCAN p"])
    expect(steps).not.toContain("AUTOMATIC")
  })
})
