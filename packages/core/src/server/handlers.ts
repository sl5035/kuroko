import { PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import type { LoopDelay } from "../platform/loopDelay"
import type { Secrets } from "../platform/secrets"
import { countJobs } from "../store/jobs"
import { type DevDependencies, devHandlers } from "./dev"
import { indexHandlers } from "./index"
import type { MeetingLog } from "./meetingLog"
import { meetingsHandlers } from "./meetings"
import type { ServiceHandlers } from "./rpc"
import { searchHandlers } from "./search"
import { secretsHandlers } from "./secrets"
import { sessionHandlers, type SessionService } from "./session"
import { settingsHandlers } from "./settings"
import { sourcesHandlers } from "./sources"
import type { SttChoice } from "./stt"

export interface HandlerDependencies extends DevDependencies {
  coreVersion: string
  /** The id of the process the core runs in. */
  pid: number
  schemaVersion: number
  vectorSearch: boolean
  loopDelay: LoopDelay
  secrets: Secrets
  stt: SttChoice
  sessionService: SessionService
  meetingLog: MeetingLog
  /** `clock.monotonic()` at the moment the core started. */
  startedAt: number
  /** Begins stopping the core; called once the shutdown call has been answered. */
  stop(): void
}

const CAPABILITIES: readonly string[] = []

/** A handler for every method a caller supplies: those that report on the core itself and stop it, and each family's own. */
export function createHandlers(dependencies: HandlerDependencies): ServiceHandlers {
  const { coreVersion, pid, schemaVersion, vectorSearch, db, clock, loopDelay, startedAt, stop } = dependencies
  const { stt, sessionService, meetingLog } = dependencies
  return {
    hello({ protocolVersion }) {
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new RpcError("version_mismatch", `the client speaks protocol version ${protocolVersion}, the core ${PROTOCOL_VERSION}`, {
          details: { coreProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: protocolVersion }
        })
      }
      return { protocolVersion: PROTOCOL_VERSION, coreVersion, capabilities: [...CAPABILITIES], pid }
    },
    health() {
      return {
        // Without vector search the core still answers, from keyword search alone.
        status: vectorSearch ? "ok" : "degraded",
        coreVersion,
        uptimeMs: Math.round(clock.monotonic() - startedAt),
        schemaVersion,
        vectorSearch,
        eventLoopDelayMs: { p50: loopDelay.p50(), p99: loopDelay.p99() },
        jobs: countJobs(db),
        sttProvider: stt.configured(),
        session: sessionService.standing().state
      }
    },
    shutdown(_params, { afterResponse }) {
      afterResponse(stop)
      return {}
    },
    ...secretsHandlers(dependencies),
    ...settingsHandlers(dependencies),
    ...searchHandlers(dependencies),
    ...sourcesHandlers(dependencies),
    ...indexHandlers(dependencies),
    ...sessionHandlers(sessionService),
    ...meetingsHandlers({ db, meetingLog, standing: sessionService.standing }),
    ...devHandlers(dependencies)
  }
}
