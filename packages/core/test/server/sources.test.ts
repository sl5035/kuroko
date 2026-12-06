import { describe, expect, test } from "vitest"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { syncStream } from "../../src/ingest/sync"
import { KurokoError } from "../../src/platform/errors"
import { sourcesHandlers } from "../../src/server/sources"
import { insertAccount } from "../../src/store/index"
import {
  ACCOUNT,
  append,
  at,
  deriveQueued,
  document,
  message,
  MINUTE,
  NEVER,
  openBench,
  pagedConnector,
  type Bench
} from "../ingest/support"
import { greetedPeer, serveRpc, successOf } from "./support"

const WORK = { accountId: ACCOUNT, source: "fixture", label: "A made-up workspace", status: "connected" }
const NOTHING_HELD = { streams: [], events: 0, chunks: 0, failures: 0 }

/** The sources method on a socket, over the bench's store. */
async function listing(bench: Bench) {
  const { socketPath, logger } = await serveRpc(sourcesHandlers(bench))
  const peer = await greetedPeer(socketPath)
  return { logger, list: () => peer.request(1, "sources.list", {}) }
}

describe("sources.list", () => {
  test("lists an account that has read nothing yet, with no streams and nothing held", async () => {
    const { list } = await listing(openBench())

    expect(await list()).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }] }))
  })

  test("lists no account when none is connected", async () => {
    const bench = openBench()
    bench.db.run("DELETE FROM source_account")

    expect(await (await listing(bench)).list()).toEqual(successOf(1, { accounts: [] }))
  })

  test("counts an account's events, every version of every object, its chunks and its failed items", async () => {
    const bench = openBench()
    const edited = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
    append(bench, [message("m1"), edited, document("doc-1", { text: "# One\n\nFirst.\n\n# Two\n\nSecond.\n" })], {
      failures: [{ source: "slack", kind: "message", objectId: "m9", reason: "http_500" }]
    })
    await deriveQueued(bench)

    expect(await (await listing(bench)).list()).toMatchObject({ result: { accounts: [{ events: 3, chunks: 3, failures: 1 }] } })
  })

  test("lists each stream by name with when it was last read to its end, and the code of what stopped it since", async () => {
    const bench = openBench()
    const account = { id: ACCOUNT }
    const quiet = pagedConnector([[message("m1")]])
    await syncStream(bench, { account, connector: quiet.connector, stream: "channel:random", signal: NEVER })
    bench.clock.advance(MINUTE)
    const broken = pagedConnector([[message("m2")], [message("m3")]], { after: 1, error: new KurokoError("the made-up source went away") })
    await syncStream(bench, { account, connector: broken.connector, stream: "channel:launch", signal: NEVER }).catch(() => {})
    const reset = Object.assign(new Error("reset by okapi-word"), { code: "ECONNRESET" })
    const stuck = pagedConnector([[message("m4")]], { after: 0, error: reset })
    await syncStream(bench, { account, connector: stuck.connector, stream: "channel:alerts", signal: NEVER }).catch(() => {})

    const { list, logger } = await listing(bench)

    expect(await list()).toMatchObject({
      result: {
        accounts: [
          {
            streams: [
              { stream: "channel:alerts", lastOkAt: null, lastError: "ECONNRESET" },
              { stream: "channel:launch", lastOkAt: null, lastError: "KurokoError" },
              { stream: "channel:random", lastOkAt: at(0), lastError: null }
            ],
            events: 2
          }
        ]
      }
    })
    logger.assertNoContent(["okapi-word", "rollout"])
  })

  test("lists the accounts oldest first, each with what is its own", async () => {
    const bench = openBench()
    insertAccount(bench.db, {
      id: "acct-early",
      source: "linear",
      label: "An earlier one",
      config: {},
      status: "paused",
      createdAt: at(-5)
    })
    insertAccount(bench.db, { id: "acct-late", source: "github", label: "A later one", config: {}, status: "error", createdAt: at(5) })
    append(bench, [message("m1")])
    append(bench, [message("m1"), message("m2")], { accountId: "acct-late" })

    expect(await (await listing(bench)).list()).toEqual(
      successOf(1, {
        accounts: [
          { accountId: "acct-early", source: "linear", label: "An earlier one", status: "paused", ...NOTHING_HELD },
          { ...WORK, streams: [{ stream: "channel:launch", lastOkAt: null, lastError: null }], events: 1, chunks: 0, failures: 0 },
          {
            accountId: "acct-late",
            source: "github",
            label: "A later one",
            status: "error",
            streams: [{ stream: "channel:launch", lastOkAt: null, lastError: null }],
            events: 2,
            chunks: 0,
            failures: 0
          }
        ]
      })
    )
  })

  test("leaves out an account from the moment its removal is asked for, though what was read through it is still there", async () => {
    const bench = openBench()
    insertAccount(bench.db, {
      id: "acct-going",
      source: "linear",
      label: "On its way out",
      config: {},
      status: "connected",
      createdAt: at(1)
    })
    append(bench, [message("m1"), document("doc-1")], { accountId: "acct-going" })
    const { list } = await listing(bench)
    const before = await list()

    disconnectAccount(bench, "acct-going")

    expect(before).toMatchObject({ result: { accounts: [{ accountId: ACCOUNT }, { accountId: "acct-going", events: 2 }] } })
    expect(await list()).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }] }))
    expect(bench.db.all("SELECT 1 FROM source_event WHERE account_id = 'acct-going'")).toHaveLength(2)
  })
})
