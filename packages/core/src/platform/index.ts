import { systemClock, type Clock } from "./clock"
import { nodeFiles, type Files } from "./files"
import { createAllowList, createHttp, type AllowList, type Http } from "./http"
import { fileLogger, type FileLoggerOptions, type Logger, type LogLevel } from "./logger"
import { monitorLoopDelay, type LoopDelay } from "./loopDelay"
import type { HomePaths } from "./paths"
import { entropySeed, seededRandom, type Random } from "./random"
import { memorySecrets, type Secrets } from "./secrets"
import { tmutilTimeMachine, type TimeMachine } from "./timeMachine"
import { nodeFolderWatch, type FolderWatch } from "./watch"
import { createWebSockets, type WebSockets } from "./websockets"

/** Every contact the core has with the outside world. Tests replace these and mock nothing else. */
export interface Platform {
  clock: Clock
  random: Random
  logger: Logger
  allowList: AllowList
  http: Http
  sockets: WebSockets
  secrets: Secrets
  loopDelay: LoopDelay
  timeMachine: TimeMachine
  /** Opens one folder for reading and writing. A factory, because the folder is chosen at each use. */
  files(root: string): Files
  folderWatch: FolderWatch
}

/**
 * Builds the seams for a data folder: the real one for each seam `overrides` leaves out, wired to the seams in use.
 * Call `close` before the process exits: it stops the loop-delay measurement and writes out the log it opened.
 */
export function createPlatform(options: {
  paths: HomePaths
  logLevel?: LogLevel
  overrides?: Partial<Platform>
}): Platform & { close(): Promise<void> } {
  const { paths, logLevel, overrides = {} } = options
  const clock = overrides.clock ?? systemClock()
  const secrets = overrides.secrets ?? memorySecrets()
  const { logger, closeLog } = openLog(overrides.logger, { path: paths.coreLog, clock, secrets, level: logLevel })
  const random = overrides.random ?? seededRandom(entropySeed())
  // The seed is what lets a run that went wrong be repeated with the same random choices.
  logger.info("platform", "random_seeded", { seed: random.seed })
  const allowList = overrides.allowList ?? createAllowList()
  const loopDelay = overrides.loopDelay ?? monitorLoopDelay()
  return {
    clock,
    random,
    logger,
    allowList,
    http: overrides.http ?? createHttp({ allowList, clock, logger }),
    sockets: overrides.sockets ?? createWebSockets({ allowList, clock, logger }),
    secrets,
    loopDelay,
    timeMachine: overrides.timeMachine ?? tmutilTimeMachine(clock),
    files: overrides.files ?? nodeFiles,
    folderWatch: overrides.folderWatch ?? nodeFolderWatch(),
    async close() {
      loopDelay.stop()
      await closeLog()
    }
  }
}

// A logger handed in belongs to whoever made it, so only a log file opened here is closed here.
function openLog(override: Logger | undefined, options: FileLoggerOptions): { logger: Logger; closeLog(): Promise<void> } {
  if (override !== undefined) return { logger: override, closeLog: () => Promise.resolve() }
  const logger = fileLogger(options)
  return { logger, closeLog: () => logger.close() }
}
