import path from "node:path"
import packageJson from "../package.json"
import { type HomeLock, lockHome } from "./platform/homeLock"
import { createPlatform, type Platform } from "./platform/index"
import { homePaths, prepareHome, type HomePaths } from "./platform/paths"
import { clearStaleSocket, listenUnixSocket } from "./platform/unixSocket"
import { createHandlers } from "./server/handlers"
import { createRpcServer } from "./server/rpc"
import { openStore, schemaVersion, type Db } from "./store/index"

export interface StartCoreOptions {
  /** The data folder; it is created when missing, and a relative path is resolved against the working directory. */
  home: string
  /** Seams to use in place of the real ones. */
  platform?: Partial<Platform>
  /** The sqlite-vec library to load: undefined finds the installed package's, null loads none. */
  vecExtensionPath?: string | null
  /** What `hello` and `health` report; the package's own version when omitted. */
  coreVersion?: string
}

/** A running core. */
export interface Core {
  paths: HomePaths
  socketPath: string
  /** Stops the core and returns `stopped`; calling it again changes nothing. */
  stop(): Promise<void>
  /** Settles once the core has stopped, whoever asked it to; rejects if something could not be closed. */
  stopped: Promise<void>
}

interface Parts {
  paths: HomePaths
  lock: HomeLock
  platform: ReturnType<typeof createPlatform>
  db: Db
  /** `clock.monotonic()` at the moment the core started. */
  startedAt: number
  coreVersion: string
}

const SCOPE = "core"

/**
 * Starts a core on a data folder: takes the folder's lock, opens and migrates the database, then serves the folder's socket.
 * Rejects with HomeInUseError when a running core owns the folder, having changed nothing in it.
 */
export async function startCore(options: StartCoreOptions): Promise<Core> {
  const paths = homePaths(path.resolve(options.home))
  prepareHome(paths)
  // Taken before the log, the database or the socket is touched, and held until all three are closed again.
  const lock = lockHome(paths)
  try {
    // Asked before the store is opened: whatever answers there is using this folder, lock or no lock.
    await clearStaleSocket(paths.socket)
    return await open(paths, lock, options)
  } catch (err) {
    lock.release()
    throw err
  }
}

/** Opens the log and the store of a folder whose lock is held, and serves them. */
async function open(paths: HomePaths, lock: HomeLock, options: StartCoreOptions): Promise<Core> {
  const platform = createPlatform({ paths, overrides: options.platform })
  const startedAt = platform.clock.monotonic()
  let db: Db | undefined
  try {
    db = openStore({ paths, clock: platform.clock, logger: platform.logger, vecExtensionPath: options.vecExtensionPath })
    return await serve({ paths, lock, platform, db, startedAt, coreVersion: options.coreVersion ?? packageJson.version })
  } catch (err) {
    db?.close()
    // The start failure is the error to report; a log that cannot be written out on the way adds nothing to it.
    await platform.close().catch(() => {})
    throw err
  }
}

/** Puts an open store on the socket, and returns the handle that takes it all down again. */
async function serve({ paths, lock, platform, db, startedAt, coreVersion }: Parts): Promise<Core> {
  const { clock, logger } = platform
  const uptimeMs = (): number => Math.round(clock.monotonic() - startedAt)
  let follow: (stop: Promise<void>) => void = () => {}
  const stopped = new Promise<void>((resolve) => {
    follow = resolve
  })
  let stopping = false
  const stop = (): Promise<void> => {
    if (!stopping) {
      stopping = true
      follow(release())
    }
    return stopped
  }

  const state = { coreVersion, schemaVersion: schemaVersion(db), vectorSearch: db.vectorSearch }
  const handlers = createHandlers({
    ...state,
    clock,
    loopDelay: platform.loopDelay,
    startedAt,
    // The shutdown method has nobody to tell of a failed stop: whoever waits on `stopped` hears of it.
    stop: () => void stop().catch(() => {})
  })
  const rpc = createRpcServer({ handlers, logger, clock, random: platform.random })
  const server = await listenUnixSocket(paths.socket, (connection) => rpc.accept(connection), clock)

  async function closeSocket(): Promise<void> {
    const closed = server.close()
    rpc.closeAll()
    await closed
  }

  async function release(): Promise<void> {
    rpc.publish("core.status", { status: "stopping" })
    await closeSocket()
    try {
      db.close()
      logger.info(SCOPE, "stopped", { uptimeMs: uptimeMs() })
    } finally {
      try {
        await platform.close()
      } finally {
        lock.release()
      }
    }
  }

  try {
    logger.info(SCOPE, "ready", { ...state, secrets: platform.secrets.names().length, startMs: uptimeMs() })
  } catch (err) {
    // A start that fails this late must not leave the socket serving a core that reported it could not start.
    await closeSocket()
    throw err
  }
  return { paths, socketPath: paths.socket, stop, stopped }
}
