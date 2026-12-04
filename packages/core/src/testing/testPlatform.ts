import { createAllowList, type AllowList } from "../platform/http"
import type { Platform } from "../platform/index"
import type { LoopDelay } from "../platform/loopDelay"
import { seededRandom, type Random } from "../platform/random"
import { memorySecrets, type Secrets } from "../platform/secrets"
import { FakeClock } from "./fakeClock"
import { fakeLoopDelay } from "./fakeLoopDelay"
import { MemoryLogger } from "./memoryLogger"
import { RecordedHttp, type RecordedExchange } from "./recordedHttp"
import { ScriptedSockets } from "./scriptedSockets"

/** A platform whose seams are known to be the doubles, so a test can advance its clock, read its log and drive its network. */
export type TestPlatform = Platform & { clock: FakeClock; logger: MemoryLogger; http: RecordedHttp; sockets: ScriptedSockets }

/**
 * The seams a test may bring. The two network doubles are always built here, on the platform's own allow-list and log,
 * so that they refuse exactly what the real seams would refuse.
 */
export interface TestPlatformOptions {
  clock?: FakeClock
  random?: Random
  logger?: MemoryLogger
  allowList?: AllowList
  secrets?: Secrets
  loopDelay?: LoopDelay
  /** What the HTTP double plays back; with none, any request to an allowed host fails as unrecorded. */
  recordings?: RecordedExchange[]
}

/** A platform that touches nothing real: time stands still, the random sequence is fixed and the network refuses. */
export function createTestPlatform(options: TestPlatformOptions = {}): TestPlatform {
  const clock = options.clock ?? new FakeClock()
  const logger = options.logger ?? new MemoryLogger()
  const allowList = options.allowList ?? createAllowList()
  return {
    clock,
    random: options.random ?? seededRandom(1),
    logger,
    allowList,
    http: new RecordedHttp(options.recordings ?? [], { allowList, clock, logger }),
    sockets: new ScriptedSockets({ allowList, logger }),
    secrets: options.secrets ?? memorySecrets(),
    loopDelay: options.loopDelay ?? fakeLoopDelay()
  }
}
