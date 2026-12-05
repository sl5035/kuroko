import { PROTOCOL_VERSION } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { enqueue } from "../../src/ingest/jobs"
import { memorySecrets } from "../../src/platform/secrets"
import { createHandlers, type HandlerDependencies } from "../../src/server/handlers"
import { leaseJob, openJob, recordJobFailure } from "../../src/store/index"
import { createTestPlatform, fakeLoopDelay } from "../../src/testing/index"
import { at, HOUR, openBench } from "../ingest/support"
import { connectPeer, errorOf, greetedPeer, serveRpc, successOf } from "./support"

const NOT_GREETED = "hello must succeed on a connection before it calls any other method"
const NO_JOBS = { pending: 0, running: 0, failed: 0 }

/** The core's own handlers on a socket, over a store and seams the test controls; the core is taken to have started 250 ms in. */
async function serveHandlers(overrides: Partial<HandlerDependencies> = {}) {
  const bench = openBench()
  bench.clock.advance(250)
  const loopDelay = fakeLoopDelay()
  const stops: string[] = []
  const dependencies: HandlerDependencies = {
    coreVersion: "9.8.7",
    pid: 4242,
    schemaVersion: 3,
    vectorSearch: true,
    ...bench,
    loopDelay,
    secrets: memorySecrets(),
    files: createTestPlatform().files,
    startedAt: bench.clock.monotonic(),
    wake: () => {},
    stop: () => void stops.push("stop"),
    ...overrides
  }
  return { ...(await serveRpc(createHandlers(dependencies), undefined, { devMethods: true })), bench, clock: bench.clock, loopDelay, stops }
}

describe("hello", () => {
  test("answers with the protocol version, the core's version, its capabilities and the id of its process", async () => {
    const { socketPath } = await serveHandlers()
    const peer = await connectPeer(socketPath)

    expect(await peer.request(1, "hello", { client: "zebra-client", protocolVersion: PROTOCOL_VERSION })).toEqual(
      successOf(1, { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [], pid: 4242 })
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
    const delay = { p50: 0, p99: 0 }
    const health = { status: "ok", coreVersion: "9.8.7", schemaVersion: 3, vectorSearch: true, eventLoopDelayMs: delay, jobs: NO_JOBS }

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

  test("reports how many jobs wait, how many a runner holds and how many have failed for good, as the queue stands", async () => {
    const { socketPath, bench } = await serveHandlers()
    const peer = await greetedPeer(socketPath)
    for (const key of ["attic", "cellar", "shed", "loft"])
      enqueue(bench, { kind: "tidy", key, payload: {}, delayMs: key === "loft" ? HOUR : 0 })
    const idOf = (key: string): string => openJob(bench.db, "tidy", key)?.id ?? ""
    leaseJob(bench.db, idOf("cellar"), { until: at(5), at: at(0) })
    recordJobFailure(bench.db, idOf("shed"), { attempts: 5, error: "TypeError", runAt: null, at: at(0) })

    expect(await peer.request(1, "health", {})).toMatchObject({ result: { jobs: { pending: 2, running: 1, failed: 1 } } })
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
