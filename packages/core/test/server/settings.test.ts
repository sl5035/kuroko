import { describe, expect, test } from "vitest"
import { settingsHandlers } from "../../src/server/settings"
import { readSettings, writeSetting, writeSettings } from "../../src/store/index"
import { openBench, type Bench } from "../ingest/support"
import { errorOf, greetedPeer, HEALTH, type Peer, serveRpc, SETTINGS_AS_NEW as AS_NEW, successOf } from "./support"

const NOTES = "The okapi team is mine.\nAsk me about the ledger."
const WITH_NOTES = { ...AS_NEW, "answer.notes": NOTES }
const CHANGED = { jsonrpc: "2.0", method: "settings.changed", params: { keys: ["answer.notes"] } }
const CHANGING_METHODS = ["settings.update", "settings.set"] as const

/**
 * The settings methods on a socket, over the bench's store; `logs` are the handlers' and the server's. `told` holds the
 * notes as they were stored each time the wiring was told that the models may have changed.
 */
async function serving(bench: Bench = openBench()) {
  const told: string[] = []
  const configurationMayHaveChanged = (): void => void told.push(readSettings(bench.db, bench.logger)["answer.notes"])
  const { socketPath, logger: rpcLogger } = await serveRpc(settingsHandlers({ ...bench, configurationMayHaveChanged }))
  return { bench, socketPath, told, peer: await greetedPeer(socketPath), logs: [bench.logger, rpcLogger] }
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

    expect(await peer.request(1, "settings.get", {})).toEqual(successOf(1, { settings: WITH_NOTES }))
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

    expect(await peer.request(1, method, { changes: { "answer.notes": NOTES } })).toEqual(successOf(1, { settings: WITH_NOTES }))

    expect(readSettings(bench.db, bench.logger)).toEqual(WITH_NOTES)
    expect(await peer.request(2, "settings.get", {})).toEqual(successOf(2, { settings: WITH_NOTES }))
    for (const log of logs) log.assertNoContent(["okapi", "ledger"])
  })

  test("tells the wiring that the models may be others once a setting has changed, and not for a change that changes nothing", async () => {
    const { peer, told } = await serving()

    await peer.request(1, method, { changes: { "answer.notes": NOTES } })
    await peer.request(2, method, { changes: { "answer.notes": NOTES } })
    await peer.request(3, method, { changes: {} })
    await peer.request(4, method, { changes: { "answer.notes": 7 } })

    // Told with the change already stored, so that whoever is told reads the settings as they now stand.
    expect(told).toEqual([NOTES])
  })

  test("answers a change of nothing with the settings as they are", async () => {
    const bench = openBench()
    writeSettings(bench.db, { "answer.notes": NOTES }, bench.logger)
    const { peer } = await serving(bench)

    expect(await peer.request(1, method, { changes: {} })).toEqual(successOf(1, { settings: WITH_NOTES }))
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
    expect(readSettings(bench.db, bench.logger)).toEqual({ ...AS_NEW, "answer.notes": "The notes I had." })
    for (const log of logs) log.assertNoContent(["okapi"])
  })

  test("tells every connection that asked to hear of it which settings changed, the one that made the change after its answer", async () => {
    const { socketPath, peer } = await serving()
    await peer.request("listen", "events.subscribe", { topics: ["settings.changed"] })
    const other = await listener(socketPath)

    const answer = await peer.request(1, method, { changes: { "answer.notes": NOTES } })

    // The answer arrived first: what a request returns is the next message on its connection.
    expect(answer).toEqual(successOf(1, { settings: WITH_NOTES }))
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

describe("the speech-to-text settings", () => {
  const LOCAL = { deepgram: "ws://localhost:8765/v1/listen" }

  test("the provider is a window's to change through settings.update, and to hand back to the keys with null", async () => {
    const { bench, socketPath, peer } = await serving()
    const other = await listener(socketPath)

    const chosen = await peer.request(1, "settings.update", { changes: { "stt.provider": "deepgram" } })
    const left = await peer.request(2, "settings.update", { changes: { "stt.provider": null } })

    expect(chosen).toEqual(successOf(1, { settings: { ...AS_NEW, "stt.provider": "deepgram" } }))
    expect(left).toEqual(successOf(2, { settings: AS_NEW }))
    expect(storedRows(bench)).toEqual([{ key: "stt.provider", value_json: "null" }])
    const heard = { jsonrpc: "2.0", method: "settings.changed", params: { keys: ["stt.provider"] } }
    expect([await other.nextJson(), await other.nextJson()]).toEqual([heard, heard])
  })

  // The addresses decide where a meeting's audio is sent.
  test("the addresses are not a window's to change: settings.update refuses them, and stores nothing of what came with them", async () => {
    const { bench, peer, logs } = await serving()

    const refusal = await peer.request(1, "settings.update", { changes: { "stt.provider": "deepgram", "stt.endpoints": LOCAL } })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "settings.update params are invalid: changes: unrecognized_keys", {
        details: { issues: [{ path: ["changes"], code: "unrecognized_keys" }] }
      })
    )
    expect(storedRows(bench)).toEqual([])
    for (const log of logs) log.assertNoContent(["localhost", "8765"])
  })

  test("settings.set stores an address for a provider, and answers with it", async () => {
    const { bench, peer, logs } = await serving()

    expect(await peer.request(1, "settings.set", { changes: { "stt.endpoints": LOCAL } })).toEqual(
      successOf(1, { settings: { ...AS_NEW, "stt.endpoints": LOCAL } })
    )

    expect(readSettings(bench.db, bench.logger)).toEqual({ ...AS_NEW, "stt.endpoints": LOCAL })
    for (const log of logs) log.assertNoContent(["localhost", "8765", "listen"])
  })

  test.each([
    ["that is not encrypted and leads off this Mac", "ws://wombat.example.test/v1/listen"],
    ["with a user name and a password in it", "wss://okapi:made-up-quoll-key@wombat.example.test"],
    ["that is no socket's", "https://wombat.example.test/v1/listen"],
    ["with a fragment, at which no socket can be opened", "wss://wombat.example.test/v1/listen#okapi"]
  ])("settings.set refuses an address %s, saying where it is and nothing of what it was", async (_label, address) => {
    const { bench, peer, logs } = await serving()

    const refusal = await peer.request(1, "settings.set", { changes: { "stt.endpoints": { deepgram: address } } })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "settings.set params are invalid: changes.stt.endpoints.deepgram: custom", {
        details: { issues: [{ path: ["changes", "stt.endpoints", "deepgram"], code: "custom" }] }
      })
    )
    expect(storedRows(bench)).toEqual([])
    for (const log of logs) log.assertNoContent(["wombat", "quoll", "okapi"])
  })
})

describe("the setting that lets a checked line be withdrawn", () => {
  const TURNED_ON = { "answer.withdraw": true }

  test("is off in a core that was told nothing", async () => {
    const { peer } = await serving()

    expect(await peer.request(1, "settings.get", {})).toMatchObject({ result: { settings: { "answer.withdraw": false } } })
  })

  // It decides what a second model's opinion may take off the screen.
  test("is not a window's to change: settings.update refuses it, and stores nothing", async () => {
    const { bench, peer } = await serving()

    const refusal = await peer.request(1, "settings.update", { changes: TURNED_ON })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "settings.update params are invalid: changes: unrecognized_keys", {
        details: { issues: [{ path: ["changes"], code: "unrecognized_keys" }] }
      })
    )
    expect(storedRows(bench)).toEqual([])
    expect(readSettings(bench.db, bench.logger)["answer.withdraw"]).toBe(false)
  })

  test("is turned on through settings.set, which stores it, answers with it, and has whoever asked to hear of it told that it changed", async () => {
    const { bench, socketPath, peer } = await serving()
    const other = await listener(socketPath)

    expect(await peer.request(1, "settings.set", { changes: TURNED_ON })).toEqual(successOf(1, { settings: { ...AS_NEW, ...TURNED_ON } }))

    expect(storedRows(bench)).toEqual([{ key: "answer.withdraw", value_json: "true" }])
    expect(await peer.request(2, "settings.get", {})).toEqual(successOf(2, { settings: { ...AS_NEW, ...TURNED_ON } }))
    expect(await other.nextJson()).toEqual({ jsonrpc: "2.0", method: "settings.changed", params: { keys: ["answer.withdraw"] } })
  })
})

describe("settings.set", () => {
  // Such an address was stored once, and every call to its provider then failed as if a key were missing.
  test.each(["http://192.168.1.20:8787/v1", "http://proxy.example.test/v1"])(
    "refuses the endpoint %s, which the core may not send to: nothing is stored, and the wiring hears of no change",
    async (address) => {
      const { bench, peer, told } = await serving()

      const refusal = await peer.request(1, "settings.set", { changes: { "models.endpoints": { openai: address } } })

      expect(refusal).toEqual(
        errorOf(1, "invalid_params", "settings.set params are invalid: changes.models.endpoints.openai: custom", {
          details: { issues: [{ path: ["changes", "models.endpoints", "openai"], code: "custom" }] }
        })
      )
      expect(storedRows(bench)).toEqual([])
      expect(told).toEqual([])
    }
  )

  test.each(["https://proxy.example.test/v1", "http://localhost:8787/v1"])(
    "stores the endpoint %s, which the core may send to",
    async (address) => {
      const { bench, peer } = await serving()

      await peer.request(1, "settings.set", { changes: { "models.endpoints": { openai: address } } })

      expect(readSettings(bench.db, bench.logger)["models.endpoints"]).toEqual({ openai: address })
    }
  )

  // A source's credential goes with its requests, so no address on another machine is stored, encrypted or not.
  test("refuses an address for a source that is not on this Mac, and stores nothing", async () => {
    const { bench, peer, told } = await serving()

    const refusal = await peer.request(1, "settings.set", {
      changes: { "sources.endpoints": { fixture: "https://stand-in.example.test/v1" } }
    })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "settings.set params are invalid: changes.sources.endpoints.fixture: custom", {
        details: { issues: [{ path: ["changes", "sources.endpoints", "fixture"], code: "custom" }] }
      })
    )
    expect(storedRows(bench)).toEqual([])
    expect(told).toEqual([])
  })

  test("stores an address on this Mac for a source, which is not a window's to change", async () => {
    const { bench, peer } = await serving()

    await peer.request(1, "settings.set", { changes: { "sources.endpoints": { fixture: "http://localhost:4010" } } })
    const refusal = await peer.request(2, "settings.update", { changes: { "sources.endpoints": {} } })

    expect(refusal).toEqual(
      errorOf(2, "invalid_params", "settings.update params are invalid: changes: unrecognized_keys", {
        details: { issues: [{ path: ["changes"], code: "unrecognized_keys" }] }
      })
    )
    expect(readSettings(bench.db, bench.logger)["sources.endpoints"]).toEqual({ fixture: "http://localhost:4010" })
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
