import { describe, expect, test } from "vitest"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { deriveFacts } from "../../src/ingest/facts"
import { entityIdOf, identityIdOf } from "../../src/ledger/ids"
import { factsHandlers } from "../../src/server/facts"
import type { Db, ObjectRef } from "../../src/store"
import { ACCOUNT, append, at, document, issue, openBench, person, removal, type Bench } from "../ingest/support"
import { insert } from "../store/migrations/support"
import { eventOf, greetedPeer, HEALTH, listeningPeer, serveRpc, successOf } from "./support"

/** Two people of the made-up tracker, each by the id its events name them by. */
const MAYA = personRef("linear", "u-maya")
const THEO = personRef("linear", "u-theo")
/** The issue most tests ask for, and the id of the entity its facts are about. */
const ITEM: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-1" }
const SUBJECT = entityIdOf(ITEM)
/** Maya hands the issue to Theo at minute five. */
const HAND_OVER: PayloadOf<"issue">["changes"][number] = {
  field: "assignee",
  from: "Maya Okafor",
  to: "Theo Brandt",
  at: at(5),
  actorRef: MAYA,
  fromRef: MAYA,
  toRef: THEO
}
/** What the method answers a name that names no one thing. */
const NO_SUBJECT = successOf(1, { subject: null, facts: [] })
/** An owner as a stretch of the answer has them, but for the name and the times. */
const owner = (ref: string) => ({
  status: "asserted",
  valueKind: "identity",
  valueKey: identityIdOf(ACCOUNT, "linear", ref),
  category: null
})
/** The two stretches of the issue's owner once it has changed hands, newest first, and the one of its state. */
const THEOS = { ...owner(THEO), text: "Theo Brandt", validFrom: at(5), validTo: null, basis: "recorded" }
const MAYAS = { ...owner(MAYA), text: "Maya Okafor", validFrom: at(0), validTo: at(5), basis: "created" }
const TO_DO = {
  status: "asserted",
  valueKind: "category",
  valueKey: "s-todo",
  text: "Todo",
  category: "todo",
  validFrom: at(0),
  validTo: null,
  basis: "created"
}
/** What an answer holds of the issue once it has changed hands, as far as a test that is about something else looks. */
const HANDED_OVER = {
  result: { subject: { id: SUBJECT }, facts: [{ predicate: "owner", history: [THEOS, MAYAS] }, { predicate: "status" }] }
}

/** An issue as its tracker had it at a minute: to do, and Maya's until the hand-over of minute five. It says nothing of a day. */
function version(minute: number, objectId = ITEM.objectId, key = "ENG-142"): SourceEvent {
  const moved = minute >= 5
  return issue(
    objectId,
    {
      key,
      fields: { status: "Todo", assignee: moved ? "Theo Brandt" : "Maya Okafor" },
      refs: { status: "s-todo", assignee: [moved ? THEO : MAYA] },
      statusCategory: "todo",
      changes: moved ? [HAND_OVER] : []
    },
    { occurredAt: at(minute) }
  )
}

/** Stores by hand a version of the issue as another build might have stored it: the append takes no content the schema refuses. */
function refused(db: Db, minute: number): void {
  insert(db, "source_event", {
    event_id: `event-by-hand-${minute}`,
    account_id: ACCOUNT,
    source: "linear",
    kind: "issue",
    object_id: ITEM.objectId,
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

/** How many requests to read an item's facts wait in the queue. */
function waiting(db: Db): number {
  return db.get<{ total: number }>("SELECT count(*) AS total FROM job WHERE kind = 'facts' AND status = 'pending'")?.total ?? -1
}

/** The method on a socket of the test's own, over the bench's store, and a connection that calls it. */
async function reading(bench: Bench) {
  const { socketPath, logger } = await serveRpc(factsHandlers(bench))
  const peer = await greetedPeer(socketPath)
  return { socketPath, logger, peer, get: (key: string) => peer.request(1, "facts.get", { key }) }
}

describe("facts.get", () => {
  test("gives, for the issue a key names, who owns it now and since when, whom that replaced, and both stretches newest first", async () => {
    const bench = openBench()
    append(bench, [person("u-theo", { displayName: "Theo Brandt", handle: "theo", email: null }), version(0), version(5)])
    deriveFacts(bench, ITEM)
    const { get, logger } = await reading(bench)

    expect(await get("eng 142")).toEqual(
      successOf(1, {
        subject: { id: SUBJECT, type: "issue", label: "ENG-142", source: "linear" },
        // Each property the issue's record speaks of, in the order the timeline declares them.
        facts: [
          { predicate: "owner", single: true, current: [THEOS], replaced: MAYAS, history: [THEOS, MAYAS] },
          { predicate: "status", single: true, current: [TO_DO], replaced: null, history: [TO_DO] }
        ]
      })
    )
    // The key that was asked for, and what the timeline holds under it, reach no log.
    expect(bench.logger.records).toEqual([])
    logger.assertNoContent(["eng 142", "ENG-142", "Theo", "Maya", "Todo"])
  })

  test("reads a version that still waits in the queue before it answers, and tells whoever listens that the subject's facts changed", async () => {
    const bench = openBench()
    append(bench, [version(0)])
    deriveFacts(bench, ITEM)
    append(bench, [version(5)])
    const { socketPath, peer, get } = await reading(bench)
    const listener = await listeningPeer(socketPath, ["facts.changed"])
    // Nothing has run the queue: the reading the log asked for at the hand-over still waits.
    expect(waiting(bench.db)).toBe(1)

    expect(await get("ENG-142")).toMatchObject(HANDED_OVER)
    expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [SUBJECT] }))

    expect(await get("ENG-142")).toMatchObject(HANDED_OVER)
    // The listener's own call is answered next: had the second answer told of the subject again, that would have come first.
    expect(await listener.request(2, "health", {})).toEqual(successOf(2, HEALTH))
    // The connection that asked did not ask to hear of facts: it was sent its two answers and nothing else.
    expect(peer.unread()).toEqual([])
    // The request stays in the queue for the background work, which will find nothing left to read.
    expect(waiting(bench.db)).toBe(1)
  })

  test("answers from the versions the schema takes, at every call, for an item one of whose stored versions it takes no more", async () => {
    const bench = openBench()
    append(bench, [version(0)])
    deriveFacts(bench, ITEM)
    append(bench, [version(5)])
    // Newer than both: what it would say of the issue is passed over, as the facts job passes it over.
    refused(bench.db, 7)
    const { get } = await reading(bench)

    const answers = [await get("ENG-142"), await get("ENG-142")]

    expect(answers[0]).toMatchObject(HANDED_OVER)
    expect(answers[1]).toEqual(answers[0])
  })

  test("answers a thing the timeline holds no fact of with its subject and no facts", async () => {
    const bench = openBench()
    append(bench, [document("project:p1", { title: "Billing migration" }, { source: "linear" })])

    expect(await (await reading(bench)).get("Billing migration")).toEqual(
      successOf(1, {
        subject: { id: entityIdOf({ ...ITEM, objectId: "project:p1" }), type: "project", label: "Billing migration", source: "linear" },
        facts: []
      })
    )
  })

  test("answers an issue that went out of sight with its subject and no facts, and tells that what it held of the issue is believed no more", async () => {
    const bench = openBench()
    append(bench, [version(0)])
    deriveFacts(bench, ITEM)
    append(bench, [removal("absent", version(0), at(8))])
    const { socketPath, get } = await reading(bench)
    const listener = await listeningPeer(socketPath, ["facts.changed"])

    expect(await get("ENG-142")).toEqual(
      successOf(1, { subject: { id: SUBJECT, type: "issue", label: "ENG-142", source: "linear" }, facts: [] })
    )
    expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [SUBJECT] }))
  })

  test("answers with no subject a name that names nothing, a person, two things, or a person and a thing", async () => {
    const bench = openBench()
    append(bench, [
      person("u-theo", { displayName: "Theo Brandt", handle: "theo", email: null }),
      // A second issue that takes the first one's key, and a project that goes by a person's name.
      version(0),
      version(0, "issue-2", "OPS-9"),
      document("project:p1", { title: "Theo Brandt" }, { source: "linear" })
    ])
    append(bench, [issue("issue-2", { key: "ENG-142", fields: {} }, { occurredAt: at(1) })])
    const { get } = await reading(bench)

    expect(await get("ENG-999")).toEqual(NO_SUBJECT)
    expect(await get("theo")).toEqual(NO_SUBJECT)
    expect(await get("ENG-142")).toEqual(NO_SUBJECT)
    expect(await get("Theo Brandt")).toEqual(NO_SUBJECT)
    // The second issue is still found by the key it had, which names nothing else.
    expect(await get("OPS-9")).toMatchObject({ result: { subject: { label: "ENG-142" } } })
    // A name that names no one thing has nothing read: the first issue's record is as the queue left it.
    expect(bench.db.all("SELECT DISTINCT object_id AS item FROM claim")).toEqual([{ item: "issue-2" }])
  })

  test("answers with no subject from the moment the account's removal is asked for", async () => {
    const bench = openBench()
    append(bench, [version(0)])
    deriveFacts(bench, ITEM)
    const { get } = await reading(bench)
    expect(await get("ENG-142")).toMatchObject({ result: { subject: { id: SUBJECT } } })

    disconnectAccount(bench, ACCOUNT)

    expect(await get("ENG-142")).toEqual(NO_SUBJECT)
  })

  test.each([
    ["no key", {}],
    ["an empty key", { key: "" }],
    ["a key of 201 characters", { key: "k".repeat(201) }],
    ["a subject's id", { subjectId: SUBJECT }]
  ])("refuses %s with invalid_params", async (_what, params) => {
    const { peer } = await reading(openBench())

    expect(await peer.request(1, "facts.get", params)).toMatchObject({ error: { data: { code: "invalid_params" } } })
  })
})
