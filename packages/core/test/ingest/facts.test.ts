import { describe, expect, test } from "vitest"
import { EVENT_KINDS, personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { eventIdOf } from "../../src/ingest/append"
import { DERIVE_JOB } from "../../src/ingest/derive"
import { disconnectAccount } from "../../src/ingest/disconnect"
import {
  bringFactsUpToDate,
  deriveFacts,
  enqueueFacts,
  enqueueFactsOwed,
  factDerivationHandlers,
  FACTS_JOB,
  hasFacts,
  rereadItemFacts
} from "../../src/ingest/facts"
import { drain, enqueue, runDue, type RunSummary } from "../../src/ingest/jobs"
import { CLAIMS_VERSION } from "../../src/ledger/claims"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { entityIdOf, identityIdOf, recordDerivationIdOf } from "../../src/ledger/ids"
import { subjectTimeline } from "../../src/ledger/timeline"
import {
  dueJobs,
  insertClaim,
  openDatabase,
  readEntity,
  readHead,
  readIdentity,
  resolveName,
  type Db,
  type ObjectRef
} from "../../src/store"
import { MemoryLogger } from "../../src/testing/index"
import { said } from "../ledger/support"
import { insert } from "../store/migrations/support"
import { closing } from "../store/support"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  document,
  issue,
  line,
  message,
  MINUTE,
  NUMBER_FOURTEEN,
  numberFourteen,
  openBench,
  OTHER_ACCOUNT,
  person,
  removal,
  SECOND,
  type Bench
} from "./support"

/** Two people of the made-up tracker, each by the id its events name them by. */
const MAYA = personRef("linear", "u-maya")
const THEO = personRef("linear", "u-theo")
/** The issue most tests read, and the id of the entity its facts are about. */
const ITEM: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-1" }
const SUBJECT = entityIdOf(ITEM)

type Change = PayloadOf<"issue">["changes"][number]

/** Maya hands the issue to Theo at a minute. */
function handOver(minute: number): Change {
  return { field: "assignee", from: "Maya Okafor", to: "Theo Brandt", at: at(minute), actorRef: MAYA, fromRef: MAYA, toRef: THEO }
}

/** Theo starts work on the issue at a minute. */
function started(minute: number): Change {
  return {
    field: "status",
    from: "Todo",
    to: "In Progress",
    at: at(minute),
    actorRef: THEO,
    fromRef: "s-todo",
    toRef: "s-doing",
    fromCategory: "todo",
    toCategory: "started"
  }
}

/** The issue as its tracker had it at a minute: Maya's and to do, until a change the version carries says otherwise. */
function version(minute: number, changes: Change[] = [], more: Partial<PayloadOf<"issue">> = {}): SourceEvent {
  const moved = changes.some((change) => change.field === "assignee")
  const begun = changes.some((change) => change.field === "status")
  return issue(
    ITEM.objectId,
    {
      fields: { status: begun ? "In Progress" : "Todo", assignee: moved ? "Theo Brandt" : "Maya Okafor" },
      refs: { assignee: [moved ? THEO : MAYA], status: begun ? "s-doing" : "s-todo" },
      statusCategory: begun ? "started" : "todo",
      changes,
      ...more
    },
    { occurredAt: at(minute) }
  )
}

/** A pull request of the made-up code host, and three of the host's people by the ids its events name them by. */
const PULL: ObjectRef = { accountId: ACCOUNT, source: "github", objectId: "7001#3" }
const ANA = personRef("github", "11")
const BO = personRef("github", "12")
const CY = personRef("github", "13")

/** The pull request at minute 3, as the code host's connector writes one: no id for its state, and its owners in one field. */
function pullRequest(assignee: string | null, owners: string[], changes: Change[] = []): SourceEvent {
  return {
    source: PULL.source,
    objectId: PULL.objectId,
    sourceVersion: at(3),
    via: "poll",
    occurredAt: at(3),
    actorRef: null,
    visibility: "public",
    kind: "pull_request",
    op: "upsert",
    payload: {
      url: null,
      createdAt: at(0),
      authorName: null,
      key: "#3",
      title: "Move the writes to the ledger",
      text: "The old path stays readable until the cutover.",
      containerId: "tallybrook/ledger-service",
      fields: { status: "open", assignee },
      refs: { assignee: owners },
      statusCategory: "started",
      changes
    }
  }
}

/** The pull request that Ana and Bo own, and that Cy joined and left in one moment. */
function twoOwnersPullRequest(): SourceEvent {
  // One change for each person who joins or leaves, as the code host's connector writes them.
  const joins = (login: string, ref: string, minute: number): Change => {
    return { field: "assignee", from: null, to: login, at: at(minute), actorRef: null, fromRef: null, toRef: ref }
  }
  const left: Change = { field: "assignee", from: "cy", to: null, at: at(2), actorRef: null, fromRef: CY, toRef: null }
  return pullRequest("ana, bo", [ANA, BO], [joins("ana", ANA, 1), joins("cy", CY, 2), left, joins("bo", BO, 3)])
}

/** A removal of an object of the tracker that says a document went: it has no content, so no schema holds it to its object's kind. */
function removalAsDocument(op: "tombstone" | "absent", objectId: string, minute: number): SourceEvent {
  return removal(op, document(objectId, {}, { source: "linear" }), at(minute))
}

/** Stores by hand a version of the issue as another build might have stored it: the append takes no content the schema refuses. */
function refused(db: Db, minute: number): string {
  return byHand(db, minute, "issue", { key: `BAD-${minute}` })
}

/** Stores by hand, under the issue's id, a version of a kind and with a content that the append would not take there. */
function byHand(db: Db, minute: number, kind: string, payload: unknown): string {
  const eventId = `event-by-hand-${minute}`
  insert(db, "source_event", {
    event_id: eventId,
    account_id: ACCOUNT,
    source: "linear",
    kind,
    object_id: ITEM.objectId,
    source_version: at(minute),
    op: "upsert",
    via: "poll",
    occurred_at: at(minute),
    received_at: at(0),
    actor_ref: null,
    content_hash: "by-hand",
    visibility: "public",
    payload_json: JSON.stringify(payload)
  })
  return eventId
}

/** A second connection to the bench's database, which reads only what is committed. */
function secondConnection(bench: Bench): Db {
  return closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: new MemoryLogger() }))
}

/**
 * Asks for an item's facts to be read and runs what is queued, and keeps what was told of each reading: with a second
 * connection, also how many facts that connection found believed at the moment of each telling.
 */
function reader(bench: Bench, other?: Db) {
  const told: string[][] = []
  const believedByThen: number[] = []
  const onFactsChanged = (subjectIds: string[]): void => {
    told.push(subjectIds)
    if (other !== undefined) believedByThen.push(count(other, "fact WHERE retracted_at IS NULL"))
  }
  const seams = { ...bench, onFactsChanged }
  const read = (item: ObjectRef = ITEM): Promise<RunSummary> => {
    enqueueFacts(bench, item)
    return drain(bench, factDerivationHandlers(seams), { ignoreDelays: true })
  }
  return { told, believedByThen, seams, read }
}

/** What is believed of one property of an item, oldest first: "Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)". */
function held(db: Db, predicate: string, item = ITEM): string {
  return db
    .all<{ text: string; kind: string; start: string; end: string | null }>(
      `SELECT value_text AS text, value_kind AS kind, valid_from AS start, valid_to AS "end" FROM fact
       WHERE subject_id = ? AND predicate = ? AND retracted_at IS NULL ORDER BY valid_from, value_key`,
      entityIdOf(item),
      predicate
    )
    .map(({ text, kind, start, end }) => {
      return `${kind === "none" ? "nobody" : text}[${start.slice(11, 16)},${end === null ? "open" : end.slice(11, 16)})`
    })
    .join(" ")
}

/** The requests to read an item that the queue holds, by their key. */
function queued(db: Db): { key: string; payload: unknown; runAt: string }[] {
  return db
    .all<{ key: string; payload: string; runAt: string }>(
      "SELECT key, payload_json AS payload, run_at AS runAt FROM job WHERE kind = 'facts' ORDER BY key"
    )
    .map((job) => ({ ...job, payload: JSON.parse(job.payload) }))
}

/** How many rows a table holds, or as many of them as a condition written after its name picks. */
function count(db: Db, rows: string): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`)?.total ?? -1
}

/** How many rows the connection has written since it was opened. */
function written(db: Db): number {
  return db.get<{ changes: number }>("SELECT total_changes() AS changes")?.changes ?? -1
}

/** What names the readings the stored claims were read by, each once. */
function derivations(db: Db): string[] {
  return db.all<{ id: string }>("SELECT DISTINCT derivation_id AS id FROM claim ORDER BY id").map((row) => row.id)
}

/** What names a reading of these versions under the rules of this build. */
function readingOf(events: (SourceEvent | string)[]): string {
  return recordDerivationIdOf(
    CLAIMS_VERSION,
    events.map((event) => (typeof event === "string" ? event : eventIdOf(ACCOUNT, event)))
  )
}

describe("the facts job", () => {
  test("is of the kind facts, and reads the record of an issue and of a pull request and of nothing else", () => {
    expect(FACTS_JOB).toBe("facts")
    expect(EVENT_KINDS.map((kind) => [kind, hasFacts(kind)])).toEqual([
      ["message", false],
      ["issue", true],
      ["pull_request", true],
      ["comment", false],
      ["document", false],
      ["transcript_segment", false],
      ["person", false]
    ])
  })

  test("is asked for under an item's three ids and is due at once: asked for again it is one job still, and an item of that id in another source or account has its own", () => {
    const bench = openBench()
    bench.clock.advance(3 * MINUTE)

    enqueueFacts(bench, ITEM)
    enqueueFacts(bench, ITEM)
    enqueueFacts(bench, { ...ITEM, source: "github" })
    enqueueFacts(bench, { ...ITEM, accountId: OTHER_ACCOUNT })

    expect(queued(bench.db)).toEqual([
      { key: '["acct-side","linear","issue-1"]', payload: { ...ITEM, accountId: OTHER_ACCOUNT }, runAt: at(3) },
      { key: '["acct-work","github","issue-1"]', payload: { ...ITEM, source: "github" }, runAt: at(3) },
      { key: '["acct-work","linear","issue-1"]', payload: ITEM, runAt: at(3) }
    ])
  })

  test("is queued at once for an issue and for a pull request that got a version, once for each, and for nothing else", () => {
    const bench = openBench()
    bench.clock.advance(7 * MINUTE)

    // Two versions of the issue, two pull requests, one of them under the id the tracker gave the issue, and one object of
    // every other kind an event has.
    const pulls = [pullRequest(null, []), { ...pullRequest(null, []), objectId: ITEM.objectId }]
    const others = [message("m1"), comment("c1"), document("doc-1"), line(1), person("u-maya")]
    append(bench, [version(0), version(5, [handOver(5)]), ...pulls, ...others])

    expect(queued(bench.db)).toEqual([
      { key: '["acct-work","github","7001#3"]', payload: PULL, runAt: at(7) },
      { key: '["acct-work","github","issue-1"]', payload: { ...ITEM, source: "github" }, runAt: at(7) },
      { key: '["acct-work","linear","issue-1"]', payload: ITEM, runAt: at(7) }
    ])
  })

  test("is queued behind the units its batch left to cut: what a batch brought can be searched before its facts are read", () => {
    const bench = openBench()

    append(bench, [version(0), document("doc-1")])

    const due = dueJobs(bench.db, { kinds: [DERIVE_JOB, FACTS_JOB], now: at(0), ignoreDelays: false, limit: 5 })
    expect(due.map((job) => job.kind)).toEqual([DERIVE_JOB, DERIVE_JOB, FACTS_JOB])
  })

  test("is not queued again for a version the log already holds, and is for a version that arrives behind the newest", async () => {
    const bench = openBench()
    append(bench, [version(5, [handOver(5)])])
    await reader(bench).read()

    append(bench, [version(5, [handOver(5)])])
    expect(queued(bench.db)).toEqual([])

    append(bench, [version(0)])
    expect(queued(bench.db).map((job) => job.key)).toEqual(['["acct-work","linear","issue-1"]'])
  })

  test("is queued for a deletion and for an item that went out of sight", async () => {
    const bench = openBench()
    const other = issue("issue-2", { key: "ENG-143" })
    append(bench, [version(0), other])
    await reader(bench).read()
    expect(queued(bench.db)).toEqual([])

    append(bench, [removal("tombstone", version(0), at(3)), removal("absent", other, at(3))])

    expect(queued(bench.db).map((job) => job.key)).toEqual(['["acct-work","linear","issue-1"]', '["acct-work","linear","issue-2"]'])
  })

  test("is queued for a removal that names another kind than the item's: a deletion stored behind a newer version, and an absence", async () => {
    const bench = openBench()
    const other = issue("issue-2", { key: "ENG-143" })
    append(bench, [version(0), version(9), other])
    await reader(bench).read()
    expect(queued(bench.db)).toEqual([])

    append(bench, [removalAsDocument("tombstone", ITEM.objectId, 3), removalAsDocument("absent", other.objectId, 3)])

    expect(queued(bench.db).map((job) => job.key)).toEqual(['["acct-work","linear","issue-1"]', '["acct-work","linear","issue-2"]'])
  })

  test("makes the item's facts say what its record says, and tells whose facts changed once they are stored", async () => {
    const bench = openBench()
    const { told, believedByThen, read } = reader(bench, secondConnection(bench))
    append(bench, [version(0), version(5, [handOver(5)])])
    bench.clock.advance(30 * MINUTE)

    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(held(bench.db, "status")).toBe("Todo[09:00,open)")
    expect(told).toEqual([[SUBJECT]])
    expect(believedByThen).toEqual([3])
    expect(count(bench.db, "claim")).toBe(3)
    expect(bench.db.all("SELECT DISTINCT tier, method, actor_identity_id AS actor FROM claim ORDER BY actor")).toEqual([
      { tier: 1, method: "code", actor: null },
      { tier: 1, method: "code", actor: identityIdOf(ACCOUNT, "linear", MAYA) }
    ])
    // Believed from the moment of the reading, by this installation's clock.
    expect(bench.db.all("SELECT DISTINCT recorded_at AS at FROM fact")).toEqual([{ at: at(30) }])
    expect(queued(bench.db)).toEqual([])
    expect(bench.logger.records).toEqual([])
  })

  test("gives back the keys whose facts a reading changed, and none for a reading that changed nothing", () => {
    const bench = openBench()
    append(bench, [version(0), version(5, [handOver(5)])])

    expect(deriveFacts(bench, ITEM)).toEqual([
      { subjectId: SUBJECT, predicate: "owner" },
      { subjectId: SUBJECT, predicate: "status" }
    ])

    append(bench, [version(9, [handOver(5), started(9)])])
    expect(deriveFacts(bench, ITEM)).toEqual([{ subjectId: SUBJECT, predicate: "status" }])
    expect(deriveFacts(bench, ITEM)).toEqual([])
  })

  test("takes back what an earlier reading claimed when a later one gives no claim, and tells of it: nothing is believed of the item any more", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    // An issue whose versions speak of its owner alone.
    const fields = { assignee: "Maya Okafor" }
    append(bench, [issue(ITEM.objectId, { fields, refs: { assignee: [MAYA] } })])
    await read()
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,open)")

    // The newer version names the owner by an id that is no person's: the record says nothing of its owner now.
    append(bench, [issue(ITEM.objectId, { fields, refs: { assignee: ["u-maya"] } }, { occurredAt: at(5) })])
    await read()

    expect(held(bench.db, "owner")).toBe("")
    expect(count(bench.db, "claim")).toBe(0)
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
  })

  test("names every claim of an item by the rules and the versions it was read from, and reads the item again only when one of those changes", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    const versions = [version(0), version(5, [handOver(5)])]
    append(bench, versions)
    await read()
    expect(derivations(bench.db)).toEqual([readingOf(versions)])

    const before = written(bench.db)
    await read()
    // The job's own row came and went: nothing else was written.
    expect(written(bench.db) - before).toBe(3)
    expect(deriveFacts(bench, ITEM)).toEqual([])
    expect(written(bench.db) - before).toBe(3)
    expect(told).toEqual([[SUBJECT]])

    const third = version(9, [handOver(5), started(9)])
    append(bench, [third])
    await read()
    expect(derivations(bench.db)).toEqual([readingOf([...versions, third])])
    expect(held(bench.db, "status")).toBe("Todo[09:00,09:09) In Progress[09:09,open)")
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
  })

  test("reads an item again whose claims carry another reading's name beside its own, and leaves them under the one name", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    const versions = [version(0), version(5, [handOver(5)])]
    append(bench, versions)
    await read()
    // Stored as another reader of the issue might: under the item's own object, by a name of its own.
    insertClaim(
      bench.db,
      said({ key: { subjectId: SUBJECT, predicate: "due_date" }, object: ITEM, kind: "date", value: "2026-11-14", at: at(1) })
    )
    expect(derivations(bench.db)).toHaveLength(2)

    await read()

    expect(derivations(bench.db)).toEqual([readingOf(versions)])
    expect(count(bench.db, "claim")).toBe(3)
  })

  test("takes in a version that arrives late: its changes join the record wherever their time puts them", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    append(bench, [version(9, [started(9)])])
    await read()
    // The record holds a change, and none of owner: Maya has owned it since it was made.
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,open)")

    append(bench, [version(5, [handOver(5)])])
    await read()

    // The newest version still says Maya, so its word stands from its own time on.
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,09:09) Maya Okafor[09:09,open)")
    expect(held(bench.db, "status")).toBe("Todo[09:00,09:09) In Progress[09:09,open)")
  })

  test("hands the versions on oldest first, in whatever order they arrived: a change that two of them carry is read from the newer", async () => {
    const bench = openBench()
    append(bench, [version(9, [handOver(5), started(9)])])
    append(bench, [version(5, [handOver(5)])])

    await reader(bench).read()

    // The first event of the log is the newer version.
    expect(bench.db.all("SELECT event_seq AS seq FROM claim WHERE predicate = 'owner' AND effective_basis = 'recorded'")).toEqual([
      { seq: 1 }
    ])
  })

  test("takes a side of a change that gives a person's id and no word for that person, and leaves the name empty", async () => {
    const bench = openBench()
    append(bench, [version(5, [{ ...handOver(5), from: null }])])

    await reader(bench).read()

    expect(
      bench.db.all("SELECT value_key AS key, value_text AS text FROM claim WHERE predicate = 'owner' ORDER BY effective_from")
    ).toEqual([
      { key: identityIdOf(ACCOUNT, "linear", MAYA), text: "" },
      { key: identityIdOf(ACCOUNT, "linear", THEO), text: "Theo Brandt" }
    ])
  })

  test("keys an owner only by an id that is a person's of the item's source, and names nobody else as who made a change", async () => {
    const bench = openBench()
    const odd: Change = { ...handOver(5), actorRef: "u-maya", toRef: "u-theo" }
    append(bench, [version(5, [odd, { ...started(5), actorRef: personRef("slack", "U01") }])])

    await reader(bench).read()

    expect(held(bench.db, "owner")).toBe("")
    expect(held(bench.db, "status")).toBe("Todo[09:00,09:05) In Progress[09:05,open)")
    expect(bench.db.all("SELECT DISTINCT actor_identity_id AS actor FROM claim")).toEqual([{ actor: null }])
  })

  test("names whoever made a change where their id is a person's of the item's source, and keys a state by the id its change gives", async () => {
    const bench = openBench()
    const dueMoved: Change = { field: "dueDate", from: "2026-11-14", to: "2026-11-21", at: at(4), actorRef: "u-theo" }
    append(bench, [version(5, [started(3), dueMoved, handOver(5)])])

    await reader(bench).read()

    expect(
      bench.db.all(
        "SELECT predicate, value_key AS key, actor_identity_id AS actor FROM claim WHERE effective_basis = 'recorded' ORDER BY 1"
      )
    ).toEqual([
      { predicate: "due_date", key: "2026-11-21", actor: null },
      { predicate: "owner", key: identityIdOf(ACCOUNT, "linear", THEO), actor: identityIdOf(ACCOUNT, "linear", MAYA) },
      { predicate: "status", key: "s-doing", actor: identityIdOf(ACCOUNT, "linear", THEO) }
    ])
  })

  test.each<[string, Partial<Change>]>([
    ["names its earlier side by an id that is no person's of its source", { fromRef: "u-maya" }],
    ["names its later side by such an id alone, with no word beside it", { to: null, toRef: "u-theo" }],
    ["names its earlier side by such an id alone, with no word beside it", { from: null, fromRef: "u-maya" }]
  ])("says nothing of the owner of an item whose change of owner %s, and reads its state as ever", async (_what, odd) => {
    const bench = openBench()
    append(bench, [version(5, [{ ...handOver(5), ...odd }, started(5)])])

    await reader(bench).read()

    expect(held(bench.db, "owner")).toBe("")
    expect(held(bench.db, "status")).toBe("Todo[09:00,09:05) In Progress[09:05,open)")
  })

  test("says nothing of the owner of an item whose version names, beside its fields, an id that is no person's of its source", async () => {
    const bench = openBench()
    const fields = { status: "Todo", assignee: "Maya Okafor" }
    append(bench, [issue(ITEM.objectId, { fields, refs: { assignee: ["u-maya"], status: "s-todo" }, statusCategory: "todo" })])

    await reader(bench).read()

    expect(held(bench.db, "owner")).toBe("")
    expect(held(bench.db, "status")).toBe("Todo[09:00,open)")
  })

  test("reads the state of an item whose record holds no change from its version, by the state's id and with its category", async () => {
    const bench = openBench()
    append(bench, [version(0)])

    await reader(bench).read()

    expect(
      bench.db.all(
        `SELECT value_key AS key, value_text AS text, value_category AS category, effective_basis AS basis FROM claim
         WHERE predicate = 'status'`
      )
    ).toEqual([{ key: "s-todo", text: "Todo", category: "todo", basis: "observed" }])
  })

  test("dates what a version shows by when the version happened, whatever its source names the version", async () => {
    const bench = openBench()
    // Named as a source that counts an item's revisions names a version: a text that sorts, and no time.
    append(bench, [{ ...version(5), sourceVersion: "rev-7" }])

    await reader(bench).read()

    expect(bench.db.all("SELECT predicate, effective_from AS since, effective_basis AS basis FROM claim ORDER BY predicate")).toEqual([
      { predicate: "owner", since: at(5), basis: "observed" },
      { predicate: "status", since: at(5), basis: "observed" }
    ])
  })

  test("reads a pull request with two owners: both stand at once, and one who was assigned and unassigned within a second never does", async () => {
    const bench = openBench()
    append(bench, [twoOwnersPullRequest()])

    await reader(bench).read(PULL)

    expect(
      bench.db.all(
        "SELECT value_text AS owner, valid_from AS since, valid_to AS until, single FROM fact WHERE predicate = 'owner' ORDER BY valid_from"
      )
    ).toEqual([
      { owner: "ana", since: at(1), until: null, single: 0 },
      { owner: "bo", since: at(3), until: null, single: 0 }
    ])
    expect(held(bench.db, "status", PULL)).toBe("open[09:00,open)")
  })

  test("names each owner a version lists by the name at their place among its ids, in the order the version lists them", async () => {
    const bench = openBench()
    // Listed in another order than their ids sort in, and named by no change: only the version says who is who.
    append(bench, [pullRequest("bo, ana", [BO, ANA])])

    await reader(bench).read(PULL)

    expect(bench.db.all("SELECT value_key AS key, value_text AS text FROM claim WHERE predicate = 'owner' ORDER BY value_text")).toEqual([
      { key: identityIdOf(ACCOUNT, "github", ANA), text: "ana" },
      { key: identityIdOf(ACCOUNT, "github", BO), text: "bo" }
    ])
  })

  test("says nothing of the owners of an item one of whose listed ids is no person's: the people beside it are not taken for its only owners", async () => {
    const bench = openBench()
    append(bench, [pullRequest("ana, platform", [ANA, "team:7"])])

    await reader(bench).read(PULL)

    expect(held(bench.db, "owner", PULL)).toBe("")
    expect(held(bench.db, "status", PULL)).toBe("open[09:03,open)")
  })

  test("reads only the versions that are an item's: an older one of another kind that an earlier build stored under the item's id says nothing of it", async () => {
    const bench = openBench()
    // By hand: the append of this build takes no content of another kind under an id it holds content under.
    byHand(bench.db, 1, "document", document(ITEM.objectId).payload)
    append(bench, [version(5, [handOver(5)])])

    expect(await reader(bench).read()).toEqual({ done: 1, failed: 0 })

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(bench.db.all("SELECT DISTINCT event_seq AS seq FROM claim")).toEqual([{ seq: 2 }])
  })

  test("follows an issue that its source made a pull request under its id: each version asks for a reading, the merged state is the one believed, and the one subject is the pull request", async () => {
    const bench = openBench()
    const item: ObjectRef = { accountId: ACCOUNT, source: "github", objectId: NUMBER_FOURTEEN }
    const { told, seams } = reader(bench)
    const merged: Partial<PayloadOf<"issue">> = { fields: { status: "merged", assignee: null }, statusCategory: "done" }

    // Open as an issue, open as the pull request it was made, and merged.
    for (const event of [numberFourteen("issue", 1), numberFourteen("pull_request", 5), numberFourteen("pull_request", 9, merged)]) {
      expect(append(bench, [event])).toMatchObject({ inserted: 1, failures: 0 })
      expect(await drain(bench, factDerivationHandlers(seams), { ignoreDelays: true })).toEqual({ done: 1, failed: 0 })
    }

    expect(count(bench.db, "sync_failure")).toBe(0)
    expect(held(bench.db, "status", item)).toBe("open[09:01,09:09) merged[09:09,open)")
    const timeline = subjectTimeline(bench.db, entityIdOf(item))
    expect(timeline?.subject).toMatchObject({ type: "pull_request", label: "#14" })
    expect(timeline?.keys.map((key) => [key.predicate, key.current.map((fact) => fact.text)])).toEqual([["status", ["merged"]]])
    expect(resolveName(bench.db, "#14")).toEqual([{ kind: "entity", entityId: entityIdOf(item), type: "pull_request" }])
    expect(told).toEqual([[entityIdOf(item)], [entityIdOf(item)]])
  })

  test("counts in the log, with no word of the item, the changes whose earlier side is not what the record gave", async () => {
    const bench = openBench()
    const back: Change = { ...handOver(7), from: "Sam Whitlock", fromRef: personRef("linear", "u-sam"), to: "Maya Okafor", toRef: MAYA }
    append(bench, [version(7, [handOver(5), back])])

    await reader(bench).read()

    expect(bench.logger.records).toEqual([
      { level: "info", scope: "ingest", event: "record_disagrees", fields: { accountId: ACCOUNT, changes: 1 } }
    ])
  })

  test("passes over a stored version that is none the schema takes: the item is read from the versions that are left, once, under the name of every version the log holds", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    const versions = [version(0), version(5, [handOver(5)])]
    append(bench, versions)
    // One between the two the schema takes, and one newer than both.
    const between = refused(bench.db, 3)
    const newest = refused(bench.db, 9)

    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(held(bench.db, "status")).toBe("Todo[09:00,open)")
    expect(count(bench.db, "claim")).toBe(3)
    expect(derivations(bench.db)).toEqual([readingOf([...versions, between, newest])])
    const before = written(bench.db)
    expect(await read()).toEqual({ done: 1, failed: 0 })
    expect(written(bench.db) - before).toBe(3)
    expect(told).toEqual([[SUBJECT]])
    expect(bench.logger.records).toEqual([])
  })

  test("stores a reading whole or not at all: the name it gave an item goes with the claims that were refused, and the next try makes both", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(0), version(5, [handOver(5)])])
    bench.db.exec("DELETE FROM alias; DELETE FROM entity; DELETE FROM identity; DELETE FROM principal")
    bench.db.exec("CREATE TRIGGER refuse_claims BEFORE INSERT ON claim BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(await read()).toEqual({ done: 0, failed: 5 })

    expect([count(bench.db, "entity"), count(bench.db, "identity"), count(bench.db, "claim")]).toEqual([0, 0, 0])
    expect(bench.db.all("SELECT status, attempts FROM job WHERE kind = 'facts'")).toEqual([{ status: "failed", attempts: 5 }])
    expect(told).toEqual([])

    bench.db.exec("DROP TRIGGER refuse_claims")
    expect(await read()).toEqual({ done: 1, failed: 0 })
    expect([count(bench.db, "entity"), count(bench.db, "identity"), count(bench.db, "claim")]).toEqual([1, 2, 3])
    expect(told).toEqual([[SUBJECT]])
  })

  test.each([
    ["names no object", { accountId: ACCOUNT, source: "linear" }],
    ["holds more than an object's three ids", { ...ITEM, subjectId: SUBJECT }],
    ["is no object's three ids at all", "issue-1"]
  ])("fails at each of its five tries, and reads nothing, on a request that %s", async (_what, payload) => {
    const bench = openBench()
    enqueue(bench, { kind: FACTS_JOB, key: "by-hand", payload })

    expect(await drain(bench, factDerivationHandlers(bench), { ignoreDelays: true })).toEqual({ done: 0, failed: 5 })

    expect(bench.db.all("SELECT status, attempts, last_error AS error FROM job")).toEqual([
      { status: "failed", attempts: 5, error: "ZodError" }
    ])
  })

  test("ends with nothing read and nothing written for an object the log holds nothing of", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)

    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect([count(bench.db, "entity"), count(bench.db, "claim")]).toEqual([0, 0])
    expect(told).toEqual([])
  })
})

describe("the facts of an item that is gone", () => {
  test("are not made again after its deletion: the job finds no item, and writes no entity and no claim", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    const first = version(0)
    append(bench, [first])
    await read()

    append(bench, [removal("tombstone", first, at(3))])
    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect([count(bench.db, "claim"), count(bench.db, "fact"), count(bench.db, "entity")]).toEqual([0, 0, 0])
    expect(told).toEqual([[SUBJECT]])
    expect(deriveFacts(bench, ITEM)).toEqual([])
  })

  test("are made again from what is left when the deletion was stored behind a newer version", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(0), version(9, [handOver(5), started(9)])])
    await read()

    append(bench, [removal("tombstone", version(0), at(3))])
    expect(count(bench.db, "claim")).toBe(0)
    await read()

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(held(bench.db, "status")).toBe("Todo[09:00,09:09) In Progress[09:09,open)")
    expect(bench.db.all("SELECT DISTINCT event_seq AS seq FROM claim")).toEqual([{ seq: 2 }])
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
  })

  test("are made again from the versions the schema takes when the deletion was stored behind one it takes no more, which is passed over", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(0), version(9, [handOver(5), started(9)])])
    refused(bench.db, 7)
    await read()

    append(bench, [removal("tombstone", version(0), at(3))])
    expect(count(bench.db, "claim")).toBe(0)
    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(held(bench.db, "status")).toBe("Todo[09:00,09:09) In Progress[09:09,open)")
    expect(bench.db.all("SELECT DISTINCT event_seq AS seq FROM claim")).toEqual([{ seq: 2 }])
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
  })

  test("are not made where all the deletion left is a version the schema takes no more: the job ends, and the item has no name and no fact", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(0)])
    refused(bench.db, 7)
    await read()

    append(bench, [removal("tombstone", version(0), at(3))])
    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect([count(bench.db, "claim"), count(bench.db, "fact"), count(bench.db, "entity")]).toEqual([0, 0, 0])
    expect(told).toEqual([[SUBJECT]])
  })

  test("stop being believed while the item is out of sight and stay as history, and are believed again when it is seen again", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(5, [handOver(5)])])
    await read()

    append(bench, [removal("absent", version(5), at(7))])
    bench.clock.advance(10 * MINUTE)
    await read()

    expect(held(bench.db, "owner")).toBe("")
    // Believed no longer from the moment of this reading, by this installation's clock.
    expect(bench.db.all("SELECT retract_reason AS reason, retracted_at AS at, count(*) AS n FROM fact GROUP BY 1, 2")).toEqual([
      { reason: "gone", at: at(10), n: 3 }
    ])
    expect(count(bench.db, "claim")).toBe(0)
    expect(readEntity(bench.db, SUBJECT)?.label).toBe("ENG-142")

    append(bench, [version(9, [handOver(5)])])
    await read()
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(told).toEqual([[SUBJECT], [SUBJECT], [SUBJECT]])
  })

  test("stop being believed also where the absence names another kind than the item's, by the reading the log asks for: one object under an id", async () => {
    const bench = openBench()
    const { told, seams } = reader(bench)
    const readWhatIsQueued = (): Promise<RunSummary> => drain(bench, factDerivationHandlers(seams), { ignoreDelays: true })
    append(bench, [version(5, [handOver(5)])])
    await readWhatIsQueued()

    append(bench, [removalAsDocument("absent", ITEM.objectId, 7)])
    expect(await readWhatIsQueued()).toEqual({ done: 1, failed: 0 })

    expect(held(bench.db, "owner")).toBe("")
    expect(bench.db.all("SELECT retract_reason AS reason, count(*) AS n FROM fact GROUP BY 1")).toEqual([{ reason: "gone", n: 3 }])
    expect(count(bench.db, "claim")).toBe(0)
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
  })

  test.each<[string, (page: SourceEvent, gone: SourceEvent, goneAsPage: SourceEvent) => SourceEvent[][]]>([
    ["behind its absence, in the absence's batch", (page, gone) => [[gone, page]]],
    ["while it is live, before its absence", (page, gone) => [[page], [gone]]],
    ["while it is live, before an absence that names the document's kind", (page, _gone, goneAsPage) => [[page], [goneAsPage]]],
    ["behind its absence, once the absence's reading has run", (page, gone) => [[gone], [page]]]
  ])(
    "stop being believed when the item goes out of sight also where a document arrived under its id, %s: the log took no such version, and the item is an item still",
    async (_when, arriving) => {
      const bench = openBench()
      const { told, seams } = reader(bench)
      const readWhatIsQueued = (): Promise<RunSummary> => drain(bench, factDerivationHandlers(seams), { ignoreDelays: true })
      append(bench, [version(1, [handOver(1)])])
      await readWhatIsQueued()
      const page = document(ITEM.objectId, {}, { source: "linear", occurredAt: at(4) })

      for (const batch of arriving(page, removal("absent", version(1), at(7)), removal("absent", page, at(7)))) {
        append(bench, batch)
        await readWhatIsQueued()
      }

      expect(held(bench.db, "owner")).toBe("")
      expect(bench.db.all("SELECT retract_reason AS reason, count(*) AS n FROM fact GROUP BY 1")).toEqual([{ reason: "gone", n: 3 }])
      expect(count(bench.db, "claim")).toBe(0)
      expect(told).toEqual([[SUBJECT], [SUBJECT]])
      expect(readHead(bench.db, ITEM)).toMatchObject({ kind: "issue", op: "absent" })
      expect(bench.db.all("SELECT kind FROM source_event WHERE op = 'upsert'")).toEqual([{ kind: "issue" }])
    }
  )

  test("leave an item that is out of sight under the name it has: a version that arrived behind the absence gave its head another key, and the job writes no name", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    append(bench, [version(1, [], { key: "ENG-1" })])
    await read()
    append(bench, [removal("absent", version(1), at(7))])
    append(bench, [version(5, [handOver(5)], { key: "OPS-9" })])
    expect(readHead(bench.db, ITEM)).toMatchObject({ op: "absent", key: "OPS-9" })

    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect(readEntity(bench.db, SUBJECT)?.label).toBe("ENG-1")
    const found = [{ kind: "entity", entityId: SUBJECT, type: "issue" }]
    for (const key of ["ENG-1", "OPS-9"]) expect(resolveName(bench.db, key), key).toEqual(found)
    expect(held(bench.db, "owner")).toBe("")
    expect(count(bench.db, "claim")).toBe(0)
  })

  test("are not made for an account that is on its way out", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(5, [handOver(5)])])
    disconnectAccount(bench, ACCOUNT)

    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect(count(bench.db, "claim")).toBe(0)
    expect(told).toEqual([])
  })

  test("are left as they are for an account that is on its way out, also where its item went out of sight: they go with the account", async () => {
    const bench = openBench()
    const { told, read } = reader(bench)
    append(bench, [version(5, [handOver(5)])])
    await read()
    append(bench, [removal("absent", version(5), at(7))])
    disconnectAccount(bench, ACCOUNT)

    expect(await read()).toEqual({ done: 1, failed: 0 })

    expect([count(bench.db, "claim"), count(bench.db, "fact WHERE retracted_at IS NULL")]).toEqual([3, 3])
    expect(told).toEqual([[SUBJECT]])
  })
})

describe("an item that an earlier build stored", () => {
  /** An issue with two versions in the log, and nothing of what the build that names things and reads facts would have made of it. */
  function storedEarlier(): Bench {
    const bench = openBench()
    append(bench, [version(0), version(5, [handOver(5)])])
    bench.db.exec("DELETE FROM job; DELETE FROM alias; DELETE FROM entity; DELETE FROM identity; DELETE FROM principal")
    return bench
  }

  test("is queued at a start, and so is one whose reading failed for good; no other object is", async () => {
    const bench = storedEarlier()
    connect(bench.db, OTHER_ACCOUNT)
    const [deleted, hidden, read] = [issue("issue-deleted"), issue("issue-hidden"), issue("issue-read")]
    append(bench, [deleted, hidden, read, pullRequest(null, []), document("doc-1"), message("m1")])
    append(bench, [removal("tombstone", deleted, at(1)), removal("absent", hidden, at(1))])
    append(bench, [issue("issue-leaving")], { accountId: OTHER_ACCOUNT })
    disconnectAccount(bench, OTHER_ACCOUNT)
    // The pull request's reading is refused at each of its five tries; the four other items are read, or left as they are.
    bench.db.exec(
      "CREATE TRIGGER refuse_claims BEFORE INSERT ON claim WHEN NEW.source = 'github' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )
    expect(await drain(bench, factDerivationHandlers(bench), { ignoreDelays: true })).toEqual({ done: 4, failed: 5 })
    bench.db.exec("DROP TRIGGER refuse_claims")
    bench.clock.advance(20 * MINUTE)
    const requests = (): unknown[] => {
      return bench.db.all("SELECT key, status, run_at AS runAt FROM job WHERE kind = 'facts' AND status <> 'failed' ORDER BY key")
    }

    expect(enqueueFactsOwed(bench)).toBe(2)

    const pullKey = '["acct-work","github","7001#3"]'
    const owed = [
      { key: pullKey, status: "pending", runAt: at(20) },
      { key: '["acct-work","linear","issue-1"]', status: "pending", runAt: at(20) }
    ]
    expect(requests()).toEqual(owed)
    // The request that failed for good stays as the record it is, beside the new one.
    expect(bench.db.all("SELECT key, attempts FROM job WHERE status = 'failed'")).toEqual([{ key: pullKey, attempts: 5 }])
    // Asked again while they wait, as by a start that follows at once: the same two, and one request for each still.
    expect(enqueueFactsOwed(bench)).toBe(2)
    expect(requests()).toEqual(owed)
  })

  test("is queued at a start in one transaction with everything else that is owed: where the queue refuses one request, none is left", () => {
    const bench = storedEarlier()
    append(bench, [issue("issue-2", { key: "ENG-143" })])
    bench.db.exec("DELETE FROM job")
    // The second of the two requests is refused.
    bench.db.exec(
      "CREATE TRIGGER refuse_request BEFORE INSERT ON job WHEN NEW.key LIKE '%issue-2%' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )

    expect(() => enqueueFactsOwed(bench)).toThrow("refused by the test")

    expect(count(bench.db, "job")).toBe(0)
  })

  test("is due at once after a start, also where its reading failed and waits for another try", async () => {
    const bench = storedEarlier()
    enqueueFacts(bench, ITEM)
    bench.db.exec("CREATE TRIGGER refuse_claims BEFORE INSERT ON claim BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    expect(await runDue(bench, factDerivationHandlers(bench), { limit: 1 })).toEqual({ done: 0, failed: 1 })
    // The second try is half a minute away.
    expect(queued(bench.db).map((job) => job.runAt)).toEqual([at(0, 30)])
    bench.clock.advance(10 * SECOND)

    expect(enqueueFactsOwed(bench)).toBe(1)

    expect(queued(bench.db).map((job) => job.runAt)).toEqual([at(0, 10)])
  })

  test("queues nothing at a start that owes nothing", () => {
    const bench = openBench()
    append(bench, [version(0), message("m1")])
    deriveFacts(bench, ITEM)
    bench.db.exec("DELETE FROM job")
    const before = written(bench.db)

    expect(enqueueFactsOwed(bench)).toBe(0)

    expect(written(bench.db) - before).toBe(0)
    expect(count(bench.db, "job")).toBe(0)
  })

  test("is named when its facts are first read, as its newest version would have named it, with the people that version names", async () => {
    const bench = storedEarlier()
    bench.clock.advance(20 * MINUTE)

    await reader(bench).read()

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(readEntity(bench.db, SUBJECT)).toMatchObject({ type: "issue", label: "ENG-142", createdAt: at(20) })
    expect(resolveName(bench.db, "eng 142")).toEqual([{ kind: "entity", entityId: SUBJECT, type: "issue" }])
    for (const ref of [MAYA, THEO]) {
      expect(readIdentity(bench.db, identityIdOf(ACCOUNT, "linear", ref)), ref).toMatchObject({ displayName: null, firstSeenAt: at(5) })
    }
    expect(count(bench.db, "identity")).toBe(2)
  })

  test("is named by the newest of its versions that the schema takes, where a newer one is none it takes", async () => {
    const bench = storedEarlier()
    refused(bench.db, 9)

    expect(await reader(bench).read()).toEqual({ done: 1, failed: 0 })

    expect(readEntity(bench.db, SUBJECT)).toMatchObject({ type: "issue", label: "ENG-142" })
    expect(count(bench.db, "identity")).toBe(2)
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
  })

  test("keeps the name it has when its facts are read: an entity that is there is not written again", async () => {
    const bench = openBench()
    append(bench, [version(0)])
    bench.db.run("UPDATE entity SET label = 'as it was' WHERE id = ?", SUBJECT)
    bench.clock.advance(20 * MINUTE)

    expect(await reader(bench).read()).toEqual({ done: 1, failed: 0 })

    expect(readEntity(bench.db, SUBJECT)).toMatchObject({ label: "as it was", createdAt: at(0) })
    expect(count(bench.db, "claim")).toBe(2)
  })

  test("is the only kind of object read: what another reader stored of a document stays when a job or a reader names the document", async () => {
    const bench = openBench()
    const page = document("doc-1")
    append(bench, [page])
    const object = { accountId: ACCOUNT, source: page.source, objectId: page.objectId }
    const subjectId = ensureEntity(bench.db, { ...object, type: "document", label: "Launch plan" }, at(0))
    insertClaim(bench.db, said({ key: { subjectId, predicate: "status" }, object, kind: "category", value: "open", at: at(0) }))

    expect(await reader(bench).read(object)).toEqual({ done: 1, failed: 0 })
    bringFactsUpToDate(bench, subjectId)
    expect(count(bench.db, "claim")).toBe(1)

    // Out of sight it is a document still: nothing of it is this reader's to take back.
    append(bench, [removal("absent", page, at(5))])
    expect(await reader(bench).read(object)).toEqual({ done: 1, failed: 0 })
    bringFactsUpToDate(bench, subjectId)
    expect(count(bench.db, "claim")).toBe(1)
  })

  test("is the only kind of object read also where a document's absence says that an issue went: what another reader stored of it stays", async () => {
    const bench = openBench()
    const page = document("doc-1")
    append(bench, [page])
    const object = { accountId: ACCOUNT, source: page.source, objectId: page.objectId }
    const subjectId = ensureEntity(bench.db, { ...object, type: "document", label: "Launch plan" }, at(0))
    insertClaim(bench.db, said({ key: { subjectId, predicate: "status" }, object, kind: "category", value: "open", at: at(0) }))

    append(bench, [removal("absent", issue(page.objectId, {}, { source: page.source }), at(5))])

    expect(queued(bench.db)).toEqual([])
    expect(await reader(bench).read(object)).toEqual({ done: 1, failed: 0 })
    bringFactsUpToDate(bench, subjectId)
    expect(count(bench.db, "claim")).toBe(1)
  })
})

describe("bringing a subject's facts up to date", () => {
  test("reads a version that still waits in the queue, tells of it, and leaves the queued job nothing to do", async () => {
    const bench = openBench()
    const { told, believedByThen, seams, read } = reader(bench, secondConnection(bench))
    append(bench, [version(0)])
    await read()
    append(bench, [version(5, [handOver(5)])])
    enqueueFacts(bench, ITEM)
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,open)")

    bringFactsUpToDate(seams, SUBJECT)

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
    // Told once the reading is stored: before it her one stretch and the state, then her stretch as it ended, his, and the state.
    expect(believedByThen).toEqual([2, 3])
    expect(queued(bench.db)).toHaveLength(1)
    const before = written(bench.db)
    expect(await read()).toEqual({ done: 1, failed: 0 })
    // The job that waited was taken and went: nothing else was written.
    expect(written(bench.db) - before).toBe(2)
    expect(told).toHaveLength(2)
  })

  test("passes over a stored version that is none the schema takes, as the job does: it reads the versions that are left, and throws for none", async () => {
    const bench = openBench()
    const { told, seams, read } = reader(bench)
    append(bench, [version(0)])
    await read()
    append(bench, [version(5, [handOver(5)])])
    refused(bench.db, 7)

    bringFactsUpToDate(seams, SUBJECT)
    bringFactsUpToDate(seams, SUBJECT)

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(told).toEqual([[SUBJECT], [SUBJECT]])
  })

  test("does nothing for a subject that is no issue or pull request, and for an id that names nothing", () => {
    const bench = openBench()
    const { told, seams } = reader(bench)
    append(bench, [document("project:p1", {}, { source: "linear" })])
    const project = entityIdOf({ accountId: ACCOUNT, source: "linear", objectId: "project:p1" })
    expect(readEntity(bench.db, project)?.type).toBe("project")
    const before = written(bench.db)

    bringFactsUpToDate(seams, project)
    bringFactsUpToDate(seams, "no-such-subject")

    expect(written(bench.db) - before).toBe(0)
    expect(told).toEqual([])
  })
})

describe("rereadItemFacts", () => {
  const OWNER = { subjectId: SUBJECT, predicate: "owner" }
  /** The issue in three versions: Maya's and to do, handed to Theo, and begun by him. */
  const THREE_VERSIONS = [version(0), version(5, [handOver(5)]), version(9, [handOver(5), started(9)])]

  /** A bench that holds the issue in its three versions, as its job read them. */
  async function readInThreeVersions(): Promise<Bench> {
    const bench = openBench()
    append(bench, THREE_VERSIONS)
    await reader(bench).read()
    return bench
  }

  /** Every row, each column of it, of what a reading writes: the claims, the versions of facts, and the links between them. */
  function timelineRows(db: Db): { claims: unknown[]; facts: unknown[]; links: unknown[] } {
    return {
      claims: db.all("SELECT * FROM claim ORDER BY id"),
      facts: db.all("SELECT * FROM fact ORDER BY id"),
      links: db.all("SELECT * FROM fact_claim ORDER BY fact_id, claim_id, role")
    }
  }

  /** That the log holds one line, at warn, of how many claims were stored and how many read, and no word or id of the item. */
  function loggedDifference(bench: Bench, stored: number, read: number): void {
    expect(bench.logger.records).toEqual([
      { level: "warn", scope: "ingest", event: "timeline_claims_differ", fields: { accountId: ACCOUNT, stored, read } }
    ])
    bench.logger.assertNoContent(["ENG-142", "signing keys", "Okafor", "Brandt", "Whitlock", ITEM.objectId, SUBJECT])
  }

  test("finds the claims of an item that its job read as the log gives them, and writes nothing and logs nothing", async () => {
    const bench = await readInThreeVersions()
    const before = written(bench.db)

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "same" })

    expect(written(bench.db) - before).toBe(0)
    expect(bench.logger.records).toEqual([])
  })

  test("replaces claims named as by older rules, which changes no fact, and logs in counts that it did", async () => {
    const bench = await readInThreeVersions()
    const { facts } = timelineRows(bench.db)
    // The table takes an update of a claim: no trigger guards it as one guards the versions of facts.
    bench.db.run("UPDATE claim SET derivation_id = 'read-under-older-rules'")

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "replaced", changed: [] })

    expect(derivations(bench.db)).toEqual([readingOf(THREE_VERSIONS)])
    expect(timelineRows(bench.db).facts).toEqual(facts)
    loggedDifference(bench, 4, 4)
  })

  test.each([
    ["its text", "value_text = value_text || ' (older)'"],
    ["the kind of its value", "value_kind = 'text'"],
    ["its category", "value_category = 'older'"],
    ["what its time rests on", "effective_basis = 'stated'"],
    ["when it was asserted", "asserted_at = '2020-01-01T00:00:00.000Z'"],
    ["who made the change", "actor_identity_id = 'identity-older'"],
    ["its tier", "tier = 3"],
    ["how it was read", "method = 'user'"],
    ["the version it was read from", "event_seq = event_seq + 100"]
  ])("replaces claims whose ids are as the record gives them but %s is not, which changes no fact", async (_column, damage) => {
    const bench = await readInThreeVersions()
    const rows = timelineRows(bench.db)
    bench.db.run(`UPDATE claim SET ${damage}`)

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "replaced", changed: [] })

    expect(timelineRows(bench.db)).toEqual(rows)
    loggedDifference(bench, 4, 4)
  })

  test("stores again under its id a claim that was deleted, and the links it took with it: every version of a fact keeps its row", async () => {
    const bench = await readInThreeVersions()
    const rows = timelineRows(bench.db)
    // Theo's, as owner since Maya handed the issue over: the links of the versions that rest on it go with it.
    bench.db.run("DELETE FROM claim WHERE predicate = 'owner' AND value_text = 'Theo Brandt'")
    expect(count(bench.db, "fact_claim")).toBeLessThan(rows.links.length)

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "replaced", changed: [] })

    expect(timelineRows(bench.db)).toEqual(rows)
    loggedDifference(bench, 3, 4)
  })

  test("takes away a claim that the item's record does not give, and the version it opened, which is retracted as gone", async () => {
    const bench = await readInThreeVersions()
    bench.clock.advance(10 * MINUTE)
    // Under the issue's own object, a minute after its last change, and folded as a reading folds what it stores.
    insertClaim(bench.db, said({ value: "sam", text: "Sam Whitlock", at: at(10), key: OWNER, object: ITEM }))
    recomputeKey(bench.db, OWNER, at(10))
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,09:10) Sam Whitlock[09:10,open)")

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "replaced", changed: [OWNER] })

    expect(count(bench.db, "claim WHERE value_key = 'sam'")).toBe(0)
    expect(bench.db.all("SELECT retract_reason AS reason FROM fact WHERE value_key = 'sam'")).toEqual([{ reason: "gone" }])
    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    loggedDifference(bench, 5, 4)
  })

  test("takes away a claim written under an item out of sight, whose record gives none, and retracts the version it opened as gone", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    append(bench, [version(5, [handOver(5)])])
    await read()
    append(bench, [removal("absent", version(5), at(7))])
    await read()
    bench.clock.advance(10 * MINUTE)
    insertClaim(bench.db, said({ value: "sam", text: "Sam Whitlock", at: at(8), key: OWNER, object: ITEM }))
    recomputeKey(bench.db, OWNER, at(10))
    expect(held(bench.db, "owner")).toBe("Sam Whitlock[09:08,open)")

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "replaced", changed: [OWNER] })

    expect(count(bench.db, "claim")).toBe(0)
    expect(bench.db.all("SELECT retract_reason AS reason, count(*) AS n FROM fact GROUP BY 1")).toEqual([{ reason: "gone", n: 4 }])
    loggedDifference(bench, 1, 0)
  })

  test("reads nothing of an item of an account on its way out, even one whose reading waits, of a message, or of an object the log holds nothing of", async () => {
    const bench = await readInThreeVersions()
    const leaving = { ...ITEM, accountId: OTHER_ACCOUNT }
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [version(0)], { accountId: OTHER_ACCOUNT })
    await reader(bench).read(leaving)
    // A newer version whose reading still waits when the removal is asked for: the account's leaving is what is answered, not the wait.
    append(bench, [version(5, [handOver(5)])], { accountId: OTHER_ACCOUNT })
    const note = message("m1")
    append(bench, [note])
    const noted = { accountId: ACCOUNT, source: note.source, objectId: note.objectId }
    // Claims that a reading of either would replace: the leaving item's named as by older rules, and one a model read in the message.
    bench.db.run("UPDATE claim SET derivation_id = 'read-under-older-rules' WHERE account_id = ?", OTHER_ACCOUNT)
    insertClaim(bench.db, said({ value: "sam", text: "Sam Whitlock", at: at(1), tier: 2, key: OWNER, object: noted }))
    disconnectAccount(bench, OTHER_ACCOUNT)
    expect(queued(bench.db).map((job) => job.payload)).toEqual([leaving])
    const before = written(bench.db)

    expect(rereadItemFacts(bench, leaving)).toBeUndefined()
    expect(rereadItemFacts(bench, noted)).toBeUndefined()
    expect(rereadItemFacts(bench, { ...ITEM, objectId: "issue-9" })).toBeUndefined()

    expect(written(bench.db) - before).toBe(0)
    expect(bench.logger.records).toEqual([])
  })

  test("finds the claims of an item that was deleted as its record gives them: none, as its deletion left it, and writes nothing", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    append(bench, [version(0)])
    await read()
    append(bench, [removal("tombstone", version(0), at(3))])
    await read()
    expect([readHead(bench.db, ITEM)?.op, count(bench.db, "claim")]).toEqual(["tombstone", 0])
    const before = written(bench.db)

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "same" })

    expect(written(bench.db) - before).toBe(0)
    expect(bench.logger.records).toEqual([])
  })

  test("leaves an item whose reading waits in the queue to it, reading nothing of it, and finds its claims as the log gives them once it has run", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    append(bench, [version(0)])
    await read()
    // A newer version asks for a reading: until it runs, the claims stored lag the log, as during a sync.
    append(bench, [version(5, [handOver(5)])])
    const before = written(bench.db)

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "owed" })

    expect(written(bench.db) - before).toBe(0)
    expect(bench.logger.records).toEqual([])
    expect(await read()).toEqual({ done: 1, failed: 0 })
    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "same" })
  })

  test("reads an item whose reading failed for good, which waits in the queue no more, and replaces the claims an earlier reading left", async () => {
    const bench = openBench()
    const { read } = reader(bench)
    append(bench, [version(0)])
    await read()
    append(bench, [version(5, [handOver(5)])])
    bench.db.exec("CREATE TRIGGER refuse_claims BEFORE INSERT ON claim BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    expect(await read()).toEqual({ done: 0, failed: 5 })
    bench.db.exec("DROP TRIGGER refuse_claims")
    const failures = bench.logger.records.length

    expect(rereadItemFacts(bench, ITEM)).toEqual({ found: "replaced", changed: [OWNER] })

    expect(held(bench.db, "owner")).toBe("Maya Okafor[09:00,09:05) Theo Brandt[09:05,open)")
    expect(bench.logger.records.slice(failures)).toEqual([
      { level: "warn", scope: "ingest", event: "timeline_claims_differ", fields: { accountId: ACCOUNT, stored: 2, read: 3 } }
    ])
  })

  test("finds the claims of a pull request with two owners, added and taken away, as the log gives them after its job", async () => {
    const bench = openBench()
    append(bench, [twoOwnersPullRequest()])
    await reader(bench).read(PULL)
    const before = written(bench.db)

    expect(rereadItemFacts(bench, PULL)).toEqual({ found: "same" })

    expect(written(bench.db) - before).toBe(0)
  })

  test("replaces through the reading itself, told to read again: an unchanged item's claims are stored again under their ids, and no fact changes", async () => {
    const bench = await readInThreeVersions()
    const rows = timelineRows(bench.db)
    const before = written(bench.db)
    expect(deriveFacts(bench, ITEM)).toEqual([])
    expect(written(bench.db) - before).toBe(0)

    expect(deriveFacts(bench, ITEM, { again: true })).toEqual([])

    // Taken out and stored again, with the links that went with them.
    expect(written(bench.db) - before).toBeGreaterThan(0)
    expect(timelineRows(bench.db)).toEqual(rows)
  })
})
