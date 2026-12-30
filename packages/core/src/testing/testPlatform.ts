import path from "node:path"
import { isInside, nodeFiles, realPathOf, type Files } from "../platform/files"
import { createAllowList, type AllowList } from "../platform/http"
import type { Platform } from "../platform/index"
import type { LoopDelay } from "../platform/loopDelay"
import { seededRandom, type Random } from "../platform/random"
import { memorySecrets, type Secrets } from "../platform/secrets"
import { FakeClock } from "./fakeClock"
import { fakeLoopDelay } from "./fakeLoopDelay"
import { InlineWorkers } from "./inlineWorkers"
import { MemoryLogger } from "./memoryLogger"
import { MemoryTimeMachine } from "./memoryTimeMachine"
import { RecordedHttp, type RecordedExchange, type StandIn } from "./recordedHttp"
import { ScriptedFolderWatch } from "./scriptedFolderWatch"
import { ScriptedSockets } from "./scriptedSockets"
import { assertTemporaryHome } from "./tempHome"

/** A platform whose seams are known to be the doubles, so a test can advance its clock, read its log and drive its network. */
export type TestPlatform = Platform & {
  clock: FakeClock
  logger: MemoryLogger
  http: RecordedHttp
  sockets: ScriptedSockets
  timeMachine: MemoryTimeMachine
  folderWatch: ScriptedFolderWatch
  workers: InlineWorkers
  codeWorkers: InlineWorkers
}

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
  timeMachine?: MemoryTimeMachine
  folderWatch?: ScriptedFolderWatch
  workers?: InlineWorkers
  codeWorkers?: InlineWorkers
  /** What the HTTP double plays back; with none, and no stand-in, any request to an allowed host fails as unrecorded. */
  recordings?: RecordedExchange[]
  /** What answers the HTTP double's requests that no recording answers, as a stand-in server on this Mac would. */
  standIn?: StandIn
}

// Found from this file's own place, not the working directory, so it is the same folder wherever the tests are run from.
const FIXTURES = path.resolve(import.meta.dirname, "../../../../fixtures")

/**
 * A platform that touches nothing real: time stands still, the random sequence is fixed, the network refuses, and
 * files are opened only in a temporary folder or in the repository's fixtures.
 */
export function createTestPlatform(options: TestPlatformOptions = {}): TestPlatform {
  const clock = options.clock ?? new FakeClock()
  const logger = options.logger ?? new MemoryLogger()
  const allowList = options.allowList ?? createAllowList()
  return {
    clock,
    random: options.random ?? seededRandom(1),
    logger,
    allowList,
    http: new RecordedHttp(options.recordings ?? [], { allowList, clock, logger, standIn: options.standIn }),
    sockets: new ScriptedSockets({ allowList, logger }),
    secrets: options.secrets ?? memorySecrets(),
    loopDelay: options.loopDelay ?? fakeLoopDelay(),
    timeMachine: options.timeMachine ?? new MemoryTimeMachine(),
    files: testFiles,
    folderWatch: options.folderWatch ?? new ScriptedFolderWatch(),
    workers: options.workers ?? new InlineWorkers(),
    codeWorkers: options.codeWorkers ?? new InlineWorkers()
  }
}

/** The real files, for a folder that is temporary or among the repository's fixtures, so that no test can reach real data. */
function testFiles(root: string): Files {
  if (!isInside(realPathOf(FIXTURES), realPathOf(path.resolve(root)))) assertTemporaryHome(root)
  return nodeFiles(root)
}
