import { PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import type { Clock } from "../platform/clock"
import type { LoopDelay } from "../platform/loopDelay"
import type { ServiceHandlers } from "./rpc"

export interface HandlerDependencies {
  coreVersion: string
  schemaVersion: number
  vectorSearch: boolean
  clock: Clock
  loopDelay: LoopDelay
  /** `clock.monotonic()` at the moment the core started. */
  startedAt: number
  /** Begins stopping the core; called once the shutdown call has been answered. */
  stop(): void
}

const CAPABILITIES: readonly string[] = []

/** The methods that report on the core itself and stop it. */
export function createHandlers(dependencies: HandlerDependencies): ServiceHandlers {
  const { coreVersion, schemaVersion, vectorSearch, clock, loopDelay, startedAt, stop } = dependencies
  return {
    hello({ protocolVersion }) {
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new RpcError("version_mismatch", `the client speaks protocol version ${protocolVersion}, the core ${PROTOCOL_VERSION}`, {
          details: { coreProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: protocolVersion }
        })
      }
      return { protocolVersion: PROTOCOL_VERSION, coreVersion, capabilities: [...CAPABILITIES] }
    },
    health() {
      return {
        // Without vector search the core still answers, from keyword search alone.
        status: vectorSearch ? "ok" : "degraded",
        coreVersion,
        uptimeMs: Math.round(clock.monotonic() - startedAt),
        schemaVersion,
        vectorSearch,
        eventLoopDelayMs: { p50: loopDelay.p50(), p99: loopDelay.p99() }
      }
    },
    shutdown(_params, { afterResponse }) {
      afterResponse(stop)
      return {}
    }
  }
}
