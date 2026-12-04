import { buildErrorResponse, buildSuccessResponse, PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import * as clientEntry from "../../src/client/index"
import { connectCore } from "../../src/client/index"
import { defaultHome, homePaths } from "../../src/platform/paths"
import { ownTempHome } from "../platform/support"
import { ownTestCore } from "../server/support"
import { standInCore } from "./support"

const OTHER_VERSION = PROTOCOL_VERSION + 1

describe("connectCore", () => {
  test("connects to a running core, says hello under its name, and returns a client that may call the core", async () => {
    const { core, platform } = await ownTestCore()

    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())

    expect(await client.call("health", {})).toMatchObject({ status: "ok" })
    platform.logger.assertNoContent(["zebra-client"])
  })

  test("sends hello with the protocol version it speaks", async () => {
    const standIn = await standInCore((request, connection) => {
      connection.send(
        JSON.stringify(buildSuccessResponse(request.id, { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [] }))
      )
    })

    const client = await connectCore({ socketPath: standIn.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())

    expect(standIn.requests).toEqual([
      { jsonrpc: "2.0", id: 1, method: "hello", params: { client: "zebra-client", protocolVersion: PROTOCOL_VERSION } }
    ])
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
      connection.send(
        JSON.stringify(buildSuccessResponse(request.id, { protocolVersion: OTHER_VERSION, coreVersion: "9.8.7", capabilities: [] }))
      )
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
