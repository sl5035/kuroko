import { describe, expect, test } from "vitest"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { factDerivationHandlers } from "../../src/ingest/facts"
import { drain } from "../../src/ingest/jobs"
import { entityIdOf } from "../../src/ledger/ids"
import { factsHandlers } from "../../src/server/facts"
import type { ObjectRef } from "../../src/store"
import { MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, at, issue, openBench, type Bench } from "../ingest/support"
import { eventOf, greetedPeer, HEALTH, listeningPeer, serveRpc, successOf } from "./support"

/** Two people of the made-up tracker, each by the id its events name them by. */
const MAYA = personRef("linear", "u-maya")
const THEO = personRef("linear", "u-theo")
/** The issue of every test, and the id of the entity its facts are about. */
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
/** What a rebuild answers that read the issue's record and its two keys, its owner and its state, and found each as the log gives it. */
const NOTHING_DIFFERED = {
  items: 1,
  itemsReplaced: 0,
  itemsOwed: 0,
  keysChangedByItems: 0,
  keys: 2,
  keysRewritten: 0,
  versionsRetracted: 0,
  versionsInserted: 0,
  versionsRelinked: 0,
  failed: 0
}
/** What no log record may hold of the issue: its key, its title's words, the names of its people, its id and its subject's. */
const WORDS = ["ENG-142", "Rotate", "signing", "Maya", "Okafor", "Theo", "Brandt", ITEM.objectId, SUBJECT]

/** The issue as its tracker had it at a minute: to do, and Maya's until the hand-over of minute five. */
function version(minute: number): SourceEvent {
  const moved = minute >= 5
  return issue(
    ITEM.objectId,
    {
      fields: { status: "Todo", assignee: moved ? "Theo Brandt" : "Maya Okafor" },
      refs: { status: "s-todo", assignee: [moved ? THEO : MAYA] },
      statusCategory: "todo",
      changes: moved ? [HAND_OVER] : []
    },
    { occurredAt: at(minute) }
  )
}

/** A bench whose issue changed hands, its facts read by the job its versions queued, so that no reading waits. */
async function handedOver(): Promise<Bench> {
  const bench = openBench()
  append(bench, [version(0), version(5)])
  await drain(bench, factDerivationHandlers(bench), { ignoreDelays: true })
  return bench
}

/** Every believed version, each column but its row's id and when it was recorded, which a version stored anew has of its own. */
function believed({ db }: Bench): unknown[] {
  const rows = db.all<Record<string, unknown>>("SELECT * FROM fact WHERE retracted_at IS NULL ORDER BY subject_id, predicate, valid_from")
  return rows.map(({ id: _id, recorded_at: _recordedAt, ...row }) => row)
}

/**
 * The method on a socket of the test's own, over the bench's store with a log of its own, a connection that calls it and one
 * that listens for facts.
 */
async function rebuilding(bench: Bench) {
  const logger = new MemoryLogger()
  const { socketPath, logger: rpcLogger } = await serveRpc(factsHandlers({ ...bench, logger }))
  const peer = await greetedPeer(socketPath)
  const listener = await listeningPeer(socketPath, ["facts.changed"])
  return { logger, rpcLogger, peer, listener, rebuild: () => peer.request(1, "facts.rebuild", {}) }
}

describe("facts.rebuild", () => {
  test("answers, of a timeline that is what the log gives, the item and the keys it read and no difference, and tells nobody of any", async () => {
    const bench = await handedOver()
    const versions = (): unknown[] => bench.db.all("SELECT * FROM fact ORDER BY id")
    const before = versions()
    const { rebuild, peer, listener } = await rebuilding(bench)

    expect(await rebuild()).toEqual(successOf(1, NOTHING_DIFFERED))

    expect(versions()).toEqual(before)
    // The listener's own call is answered next: had the rebuild told of a subject, that would have come first.
    expect(await listener.request(2, "health", {})).toEqual(successOf(2, HEALTH))
    expect(peer.unread()).toEqual([])
  })

  test("stores again a believed version deleted by hand, answers that it did, and tells whoever listens of the subject, once", async () => {
    const bench = await handedOver()
    const before = believed(bench)
    bench.db.run("DELETE FROM fact WHERE subject_id = ? AND predicate = 'owner' AND valid_to IS NULL AND retracted_at IS NULL", SUBJECT)
    const { rebuild, peer, listener, logger, rpcLogger } = await rebuilding(bench)

    expect(await rebuild()).toEqual(successOf(1, { ...NOTHING_DIFFERED, keysRewritten: 1, versionsInserted: 1 }))

    expect(believed(bench)).toEqual(before)
    // Told while the rebuild ran, so before the listener's own call is answered; the answer comes next, so it was told once.
    expect(await listener.request(2, "health", {})).toEqual(eventOf("facts.changed", { subjectIds: [SUBJECT] }))
    expect(await listener.nextJson()).toEqual(successOf(2, HEALTH))
    // The connection that asked did not ask to hear of facts: it was sent its answer and nothing else.
    expect(peer.unread()).toEqual([])
    // The rebuild's own lines, in numbers: the method writes none of its own, and no word of the issue reaches a log.
    expect(logger.records.map((record) => record.event)).toEqual(["timeline_key_differs", "timeline_rebuilt"])
    for (const log of [logger, rpcLogger]) log.assertNoContent(WORDS)
  })

  test.each([
    ["an item to read again", { item: ITEM }],
    ["a reading to read again", { again: true }]
  ])("refuses %s with invalid_params: a rebuild reads every item and folds every key", async (_what, params) => {
    const { peer } = await rebuilding(openBench())

    expect(await peer.request(1, "facts.rebuild", params)).toMatchObject({ error: { data: { code: "invalid_params" } } })
  })
})
