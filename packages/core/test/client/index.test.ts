import { buildErrorResponse, buildSuccessResponse, METHODS, PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import packageJson from "../../package.json"
import * as clientEntry from "../../src/client/index"
import { connectCore } from "../../src/client/index"
import { redact } from "../../src/platform/logger"
import { defaultHome, homePaths } from "../../src/platform/paths"
import { ownTempHome } from "../platform/support"
import { ownTestCore } from "../server/support"
import { standInCore } from "./support"

const OTHER_VERSION = PROTOCOL_VERSION + 1
/** What a stand-in for a core answers hello with, but for the protocol version each test has it speak. */
const GREETING = { coreVersion: "9.8.7", capabilities: [], pid: 4242 }

describe("connectCore", () => {
  test("connects to a running core, says hello under its name, and returns a client that may call the core", async () => {
    const { core, platform } = await ownTestCore()

    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())

    expect(await client.call("health", {})).toMatchObject({ status: "ok" })
    platform.logger.assertNoContent(["zebra-client"])
  })

  test("hands back, with the client, what the core answered to hello: its versions and the id of its process", async () => {
    const { core } = await ownTestCore()

    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })

    // The core of this test runs in the test's own process.
    expect(client.hello).toEqual({
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: packageJson.version,
      capabilities: [],
      pid: process.pid
    })
    client.close()
    await expect(client.closed).resolves.toBeUndefined()
    await expect(client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
  })

  // A client that sends audio has no other way to see that the core has stopped reading.
  test("says how many bytes it was sent that are not yet written to the core: none while nothing waits", async () => {
    const { core } = await ownTestCore()
    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())
    const idle = client.bufferedAmount()

    // More than the socket takes in one write, so part of it is still queued when the call returns.
    client.sendAudio({ channel: 0, firstSample: 0, samples: new Int16Array(2 * 1024 * 1024) })

    expect(idle).toBe(0)
    expect(client.bufferedAmount()).toBeGreaterThan(0)
  })

  test("sends hello with the protocol version it speaks", async () => {
    const standIn = await standInCore((request, connection) => {
      connection.send(JSON.stringify(buildSuccessResponse(request.id, { ...GREETING, protocolVersion: PROTOCOL_VERSION })))
    })

    const client = await connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())

    expect(standIn.requests).toEqual([
      { jsonrpc: "2.0", id: 1, method: "hello", params: { client: "zebra-client", protocolVersion: PROTOCOL_VERSION } }
    ])
    expect(client.hello).toEqual({ ...GREETING, protocolVersion: PROTOCOL_VERSION })
  })

  // The build before a core named its process spoke version 1. Its core takes a client of that version and answers
  // without `pid`, and refuses a client of any other version: that refusal is what tells the two builds apart.
  test("is refused with version_mismatch by a core that speaks version 1, and not over the answer such a core gives", async () => {
    const standIn = await standInCore((request, connection) => {
      const asked = METHODS.hello.params.parse(request.params).protocolVersion
      const refusal = new RpcError("version_mismatch", `the client speaks protocol version ${asked}, the core 1`, {
        details: { coreProtocolVersion: 1, clientProtocolVersion: asked }
      })
      const greeting = { protocolVersion: 1, coreVersion: "0.1.0", capabilities: [] }
      connection.send(JSON.stringify(asked === 1 ? buildSuccessResponse(request.id, greeting) : buildErrorResponse(request.id, refusal)))
    })

    await expect(connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })).rejects.toMatchObject({
      name: "RpcError",
      code: "version_mismatch",
      details: { coreProtocolVersion: 1, clientProtocolVersion: PROTOCOL_VERSION }
    })
    await expect(standIn.connectionClosed).resolves.toBeUndefined()
  })

  // A core that speaks this version says which process it is: without that, it cannot be told from any other core.
  test("rejects with internal when a core's hello does not say which process it is, and closes the connection", async () => {
    const { pid: _pid, ...unnamed } = GREETING
    const standIn = await standInCore((request, connection) => {
      connection.send(JSON.stringify(buildSuccessResponse(request.id, { ...unnamed, protocolVersion: PROTOCOL_VERSION })))
    })

    await expect(connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })).rejects.toMatchObject({
      name: "RpcError",
      code: "internal",
      message: "hello result is invalid: pid: invalid_type"
    })
    await expect(standIn.connectionClosed).resolves.toBeUndefined()
  })

  test("rejects with the core's version_mismatch when the core speaks another version, and closes the connection", async () => {
    const refusal = new RpcError("version_mismatch", `the client speaks protocol version ${PROTOCOL_VERSION}, the core ${OTHER_VERSION}`, {
      details: { coreProtocolVersion: OTHER_VERSION, clientProtocolVersion: PROTOCOL_VERSION }
    })
    const standIn = await standInCore((request, connection) => connection.send(JSON.stringify(buildErrorResponse(request.id, refusal))))

    await expect(connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })).rejects.toMatchObject({
      name: "RpcError",
      code: "version_mismatch",
      message: refusal.message,
      details: { coreProtocolVersion: OTHER_VERSION, clientProtocolVersion: PROTOCOL_VERSION }
    })
    await expect(standIn.connectionClosed).resolves.toBeUndefined()
  })

  test("rejects with version_mismatch when a core answers hello under another version, and closes the connection", async () => {
    const standIn = await standInCore((request, connection) => {
      connection.send(JSON.stringify(buildSuccessResponse(request.id, { ...GREETING, protocolVersion: OTHER_VERSION })))
    })

    await expect(connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })).rejects.toMatchObject({
      name: "RpcError",
      code: "version_mismatch",
      message: `the core speaks protocol version ${OTHER_VERSION}, this client ${PROTOCOL_VERSION}`,
      details: { coreProtocolVersion: OTHER_VERSION, clientProtocolVersion: PROTOCOL_VERSION }
    })
    await expect(standIn.connectionClosed).resolves.toBeUndefined()
  })

  test("rejects with unavailable when the connection closes before hello is answered", async () => {
    const standIn = await standInCore((_request, connection) => connection.close())

    await expect(connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })).rejects.toMatchObject({
      name: "RpcError",
      code: "unavailable"
    })
  })

  test("rejects with the system's error when no core serves the socket", async () => {
    const { paths } = ownTempHome()

    await expect(connectCore({ socketPath: paths.socket, client: "zebra-client" })).rejects.toMatchObject({ code: "ENOENT" })
  })
})

describe("the client entry", () => {
  test("exports what a client needs to find and reach a core and to cut keys out of what it writes, and nothing else", () => {
    expect(Object.keys(clientEntry).sort()).toEqual(["connectCore", "defaultHome", "homePaths", "redact"])
    expect(clientEntry.homePaths).toBe(homePaths)
    expect(clientEntry.defaultHome).toBe(defaultHome)
    // The logger's own, which knows every shape of key the core cuts from its log: the shell's knows three.
    expect(clientEntry.redact).toBe(redact)
  })
})
