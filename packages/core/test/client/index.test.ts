import { buildErrorResponse, buildSuccessResponse, PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import packageJson from "../../package.json"
import * as clientEntry from "../../src/client/index"
import { connectCore } from "../../src/client/index"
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

  // As a core of a build from before hello said so does: whoever answers there cannot be told from any other core.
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
  test("exports what a client needs to find and reach a core, and nothing else", () => {
    expect(Object.keys(clientEntry).sort()).toEqual(["connectCore", "defaultHome", "homePaths"])
    expect(clientEntry.homePaths).toBe(homePaths)
    expect(clientEntry.defaultHome).toBe(defaultHome)
  })
})
