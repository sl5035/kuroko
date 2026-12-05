import { describe, expect, test } from "vitest"
import { settingsHandlers } from "../../src/server/settings"
import { readSettings, writeSetting, writeSettings } from "../../src/store/index"
import { openBench, type Bench } from "../ingest/support"
import { errorOf, greetedPeer, HEALTH, type Peer, serveRpc, successOf } from "./support"

const NOTES = "The okapi team is mine.\nAsk me about the ledger."
const AS_NEW = { "answer.notes": "" }
const CHANGED = { jsonrpc: "2.0", method: "settings.changed", params: { keys: ["answer.notes"] } }
const CHANGING_METHODS = ["settings.update", "settings.set"] as const

/** The settings methods on a socket, over the bench's store; `logs` are the handlers' and the server's. */
async function serving(bench: Bench = openBench()) {
  const { socketPath, logger: rpcLogger } = await serveRpc(settingsHandlers(bench))
  return { bench, socketPath, peer: await greetedPeer(socketPath), logs: [bench.logger, rpcLogger] }
}

/** Another connection, which has asked to hear of changed settings. */
async function listener(socketPath: string): Promise<Peer> {
  const peer = await greetedPeer(socketPath)
  await peer.request("listen", "events.subscribe", { topics: ["settings.changed"] })
  return peer
}

function storedRows(bench: Bench): unknown[] {
  return bench.db.all("SELECT key, value_json FROM settings")
}

describe("settings.get", () => {
  test("answers with every setting at its default in a core that was told nothing, and stores nothing by it", async () => {
    const { bench, peer } = await serving()

    expect(await peer.request(1, "settings.get", {})).toEqual(successOf(1, { settings: AS_NEW }))

    expect(storedRows(bench)).toEqual([])
  })

  test("answers with what is stored", async () => {
    const bench = openBench()
    writeSettings(bench.db, { "answer.notes": NOTES }, bench.logger)
    const { peer } = await serving(bench)

    expect(await peer.request(1, "settings.get", {})).toEqual(successOf(1, { settings: { "answer.notes": NOTES } }))
  })

  test("answers with the default for a stored value that no longer fits its setting, and logs the setting's name alone", async () => {
    const bench = openBench()
    writeSetting(bench.db, "answer.notes", ["what the okapi typed"])
    const { peer, logs } = await serving(bench)

    expect(await peer.request(1, "settings.get", {})).toEqual(successOf(1, { settings: AS_NEW }))

    expect(bench.logger.records).toEqual([{ level: "warn", scope: "store", event: "setting_invalid", fields: { key: "answer.notes" } }])
    for (const log of logs) log.assertNoContent(["okapi"])
  })
})

describe.each(CHANGING_METHODS)("%s", (method) => {
  test("stores the change, and answers with every setting as it then stands", async () => {
    const { bench, peer, logs } = await serving()

    expect(await peer.request(1, method, { changes: { "answer.notes": NOTES } })).toEqual(
      successOf(1, { settings: { "answer.notes": NOTES } })
    )

    expect(readSettings(bench.db, bench.logger)).toEqual({ "answer.notes": NOTES })
    expect(await peer.request(2, "settings.get", {})).toEqual(successOf(2, { settings: { "answer.notes": NOTES } }))
    for (const log of logs) log.assertNoContent(["okapi", "ledger"])
  })

  test("answers a change of nothing with the settings as they are", async () => {
    const bench = openBench()
    writeSettings(bench.db, { "answer.notes": NOTES }, bench.logger)
    const { peer } = await serving(bench)

    expect(await peer.request(1, method, { changes: {} })).toEqual(successOf(1, { settings: { "answer.notes": NOTES } }))
  })

  test("refuses a setting the protocol does not have: it stores nothing, not even the settings sent beside it", async () => {
    const { bench, peer, logs } = await serving()

    const refusal = await peer.request(1, method, { changes: { "answer.notes": NOTES, "answer.numbat": "wombat-value" } })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", `${method} params are invalid: changes: unrecognized_keys`, {
        details: { issues: [{ path: ["changes"], code: "unrecognized_keys" }] }
      })
    )
    expect(JSON.stringify(refusal)).not.toMatch(/numbat|wombat|okapi/)
    expect(storedRows(bench)).toEqual([])
    for (const log of logs) log.assertNoContent(["numbat", "wombat-value", "okapi"])
  })

  test.each([
    ["notes of 4,001 characters", `okapi ${"n".repeat(3_995)}`, "too_big"],
    ["notes that are not a text", ["okapi"], "invalid_type"],
    ["null in place of notes", null, "invalid_type"]
  ])("refuses %s, saying where the value is wrong and nothing of what it was, and keeps the value it had", async (_label, value, code) => {
    const bench = openBench()
    writeSettings(bench.db, { "answer.notes": "The notes I had." }, bench.logger)
    const { peer, logs } = await serving(bench)

    const refusal = await peer.request(1, method, { changes: { "answer.notes": value } })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", `${method} params are invalid: changes.answer.notes: ${code}`, {
        details: { issues: [{ path: ["changes", "answer.notes"], code }] }
      })
    )
    expect(readSettings(bench.db, bench.logger)).toEqual({ "answer.notes": "The notes I had." })
    for (const log of logs) log.assertNoContent(["okapi"])
  })

  test("tells every connection that asked to hear of it which settings changed, the one that made the change after its answer", async () => {
    const { socketPath, peer } = await serving()
    await peer.request("listen", "events.subscribe", { topics: ["settings.changed"] })
    const other = await listener(socketPath)

    const answer = await peer.request(1, method, { changes: { "answer.notes": NOTES } })

    // The answer arrived first: what a request returns is the next message on its connection.
    expect(answer).toEqual(successOf(1, { settings: { "answer.notes": NOTES } }))
    expect(await peer.nextJson()).toEqual(CHANGED)
    expect(await other.nextJson()).toEqual(CHANGED)
  })

  test("tells nobody who did not ask to hear of it", async () => {
    const { socketPath, peer } = await serving()
    const deaf = await greetedPeer(socketPath)

    await peer.request(1, method, { changes: { "answer.notes": NOTES } })

    // Had the event been sent to either connection, it would have arrived there before this answer.
    expect(await peer.request(2, "health", {})).toEqual(successOf(2, HEALTH))
    expect(await deaf.request(2, "health", {})).toEqual(successOf(2, HEALTH))
  })

  test("tells nobody of a change that changed nothing: the value a setting had, its default, or no change at all", async () => {
    const { socketPath, peer } = await serving()
    const other = await listener(socketPath)
    await peer.request(1, method, { changes: { "answer.notes": NOTES } })
    await other.nextJson()

    await peer.request(2, method, { changes: { "answer.notes": NOTES } })
    await peer.request(3, method, { changes: {} })

    expect(await other.request(4, "health", {})).toEqual(successOf(4, HEALTH))
    const untouched = await serving()
    const heard = await listener(untouched.socketPath)
    await untouched.peer.request(1, method, { changes: { "answer.notes": "" } })
    expect(await heard.request(2, "health", {})).toEqual(successOf(2, HEALTH))
  })

  test("tells nobody of a change that was refused", async () => {
    const { socketPath, peer } = await serving()
    const other = await listener(socketPath)

    await peer.request(1, method, { changes: { "answer.notes": 7 } })

    expect(await other.request(2, "health", {})).toEqual(successOf(2, HEALTH))
  })
})

describe("the two methods that change settings", () => {
  test("change the same store: what one stored the other answers with and changes in its turn", async () => {
    const { socketPath, peer } = await serving()
    const other = await listener(socketPath)

    await peer.request(1, "settings.update", { changes: { "answer.notes": NOTES } })
    const answer = await peer.request(2, "settings.set", { changes: { "answer.notes": "" } })

    expect(answer).toEqual(successOf(2, { settings: AS_NEW }))
    expect([await other.nextJson(), await other.nextJson()]).toEqual([CHANGED, CHANGED])
  })
})
