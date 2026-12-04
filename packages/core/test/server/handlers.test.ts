import { PROTOCOL_VERSION } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { createHandlers, type HandlerDependencies } from "../../src/server/handlers"
import { FakeClock, fakeLoopDelay } from "../../src/testing/index"
import { connectPeer, errorOf, greetedPeer, serveRpc, successOf } from "./support"

const NOT_GREETED = "hello must succeed on a connection before it calls any other method"

/** The core's own handlers on a socket, over seams the test controls; the core is taken to have started 250 ms into the clock. */
async function serveHandlers(overrides: Partial<HandlerDependencies> = {}) {
  const clock = new FakeClock()
  clock.advance(250)
  const loopDelay = fakeLoopDelay()
  const stops: string[] = []
  const dependencies: HandlerDependencies = {
    coreVersion: "9.8.7",
    schemaVersion: 3,
    vectorSearch: true,
    clock,
    loopDelay,
    startedAt: clock.monotonic(),
    stop: () => void stops.push("stop"),
    ...overrides
  }
  return { ...(await serveRpc(createHandlers(dependencies))), clock, loopDelay, stops }
}

describe("hello", () => {
  test("answers with the protocol version, the core's version and its capabilities", async () => {
    const { socketPath } = await serveHandlers()
    const peer = await connectPeer(socketPath)

    expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion: PROTOCOL_VERSION })).toEqual(
      successOf(1, { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [] })
    )
  })

  test.each([PROTOCOL_VERSION + 1, PROTOCOL_VERSION - 1])(
    "refuses protocol version %i with version_mismatch, whose details carry both versions",
    async (protocolVersion) => {
      const { socketPath } = await serveHandlers()
      const peer = await connectPeer(socketPath)

      expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion })).toEqual(
        errorOf(1, "version_mismatch", `the client speaks protocol version ${protocolVersion}, the core ${PROTOCOL_VERSION}`, {
          details: { coreProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: protocolVersion }
        })
      )
      expect(await peer.request(2, "health", {})).toEqual(errorOf(2, "invalid_request", NOT_GREETED))
    }
  )
})

describe("health", () => {
  test("reports the core's version, its schema version and how long it has been up", async () => {
    const { socketPath, clock } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    const health = { status: "ok", coreVersion: "9.8.7", schemaVersion: 3, vectorSearch: true, eventLoopDelayMs: { p50: 0, p99: 0 } }

    expect(await peer.request(1, "health", {})).toEqual(successOf(1, { ...health, uptimeMs: 0 }))
    clock.advance(1_499.6)

    expect(await peer.request(2, "health", {})).toEqual(successOf(2, { ...health, uptimeMs: 1_500 }))
  })

  test("reports the event loop's delay as the seam measures it", async () => {
    const { socketPath, loopDelay } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    loopDelay.set({ p50: 1.5, p99: 42 })

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { eventLoopDelayMs: { p50: 1.5, p99: 42 } } })
  })

  test("is degraded when the store runs without vector search", async () => {
    const { socketPath } = await serveHandlers({ vectorSearch: false })
    const peer = await greetedPeer(socketPath)

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { status: "degraded", vectorSearch: false } })
  })
})

describe("shutdown", () => {
  test("answers first, and only then asks the core to stop, once", async () => {
    let closeAll = (): void => {}
    const stops: string[] = []
    const { socketPath, rpc } = await serveHandlers({
      stop: () => {
        stops.push("stop")
        closeAll()
      }
    })
    closeAll = () => rpc.closeAll()
    const peer = await greetedPeer(socketPath)

    // A stop that began before the answer was sent would have closed the connection without it.
    expect(await peer.request(1, "shutdown", {})).toEqual(successOf(1, {}))
    await peer.closed

    expect(stops).toEqual(["stop"])
  })

  test("does not ask the core to stop when its params are of the wrong shape", async () => {
    const { socketPath, stops } = await serveHandlers()
    const peer = await greetedPeer(socketPath)

    await peer.request(1, "shutdown", { surplus: true })
    await peer.request(2, "health", {})

    expect(stops).toEqual([])
  })
})
