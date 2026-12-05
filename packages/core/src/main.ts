import path from "node:path"
import { type Client, RpcError } from "@kuroko/protocol"
import packageJson from "../package.json"
import { connectCore } from "./client/index"
import { derivationHandlers } from "./ingest/derive"
import { disconnectHandlers, resumeRemovals } from "./ingest/disconnect"
import { systemClock } from "./platform/clock"
import { errorCode } from "./platform/errors"
import { HomeInUseError, type HomeLock, lockHome } from "./platform/homeLock"
import { createPlatform, type Platform } from "./platform/index"
import { homePaths, prepareHome, type HomePaths } from "./platform/paths"
import { clearStaleSocket, listenUnixSocket } from "./platform/unixSocket"
import { createHandlers } from "./server/handlers"
import { createRpcServer } from "./server/rpc"
import { createScheduler } from "./server/scheduler"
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
  /** Whether the core serves the methods the protocol marks as development ones; when omitted it does not. */
  devMethods?: boolean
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
  devMethods: boolean
}

export interface UseCoreOptions extends StartCoreOptions {
  /** The name the connection to the core says hello under. */
  client: string
}

const SCOPE = "core"
// How often `withCore` tries while another core takes the folder up or gives it up, and how long it waits between two tries.
const HANDOVER_TRIES = 50
const HANDOVER_WAIT_MS = 100

/**
 * Runs `use` against the core serving a data folder or, when none is, against one started here for the length of the call.
 * A core that is just starting or stopping there is waited for: `use` runs again, from its start, once the folder is settled.
 */
export async function withCore<T>(options: UseCoreOptions, use: (client: Client) => Promise<T>): Promise<T> {
  const clock = options.platform?.clock ?? systemClock()
  for (let tries = 1; ; tries++) {
    try {
      return await useOrStart(options, use)
    } catch (err) {
      if (tries === HANDOVER_TRIES || !isHandover(err)) throw err
      await clock.sleep(HANDOVER_WAIT_MS)
    }
  }
}

async function useOrStart<T>({ client, ...start }: UseCoreOptions, use: (client: Client) => Promise<T>): Promise<T> {
  const served = await connectIfServed(homePaths(path.resolve(start.home)).socket, client)
  if (served !== undefined) return closingAfter(served, use)
  const core = await startCore(start)
  try {
    return await closingAfter(await connectCore({ socketPath: core.socketPath, client }), use)
  } finally {
    await core.stop()
  }
}

async function connectIfServed(socketPath: string, client: string): Promise<Client | undefined> {
  try {
    return await connectCore({ socketPath, client })
  } catch (err) {
    const code = errorCode(err)
    // No socket file, or one that nothing serves: no core is serving this data folder.
    if (code === "ENOENT" || code === "ECONNREFUSED") return undefined
    throw err
  }
}

async function closingAfter<T>(client: Client, use: (client: Client) => Promise<T>): Promise<T> {
  try {
    return await use(client)
  } finally {
    client.close()
  }
}

/**
 * Whether a failure is what a core in the middle of starting or stopping looks like from outside: it owns the folder
 * and serves no socket yet, or it cut a connection off before the call on it was answered.
 */
function isHandover(err: unknown): boolean {
  const code = errorCode(err)
  // What the system reports for a connection that the other side cut off while it was being made.
  const cutOff = code === "ECONNRESET" || code === "EPIPE"
  return cutOff || err instanceof HomeInUseError || (err instanceof RpcError && err.code === "unavailable")
}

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
    const { coreVersion = packageJson.version, devMethods = false } = options
    return await serve({ paths, lock, platform, db, startedAt, coreVersion, devMethods })
  } catch (err) {
    db?.close()
    // The start failure is the error to report; a log that cannot be written out on the way adds nothing to it.
    await platform.close().catch(() => {})
    throw err
  }
}

/** Puts an open store on the socket, and returns the handle that takes it all down again. */
async function serve({ paths, lock, platform, db, startedAt, coreVersion, devMethods }: Parts): Promise<Core> {
  const { clock, logger, random } = platform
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
  const scheduler = createScheduler({
    db,
    clock,
    logger,
    handlers: { ...derivationHandlers({ db, clock }), ...disconnectHandlers({ db, clock, random }) }
  })
  // Before the socket listens: a start that cannot queue what it has to finish must not come to serve at all.
  resumeRemovals({ db, clock, random })
  const handlers = createHandlers({
    ...state,
    pid: process.pid,
    db,
    clock,
    random,
    logger,
    loopDelay: platform.loopDelay,
    secrets: platform.secrets,
    files: (root) => platform.files(root),
    startedAt,
    wake: () => scheduler.wake(),
    // The shutdown method has nobody to tell of a failed stop: whoever waits on `stopped` hears of it.
    stop: () => void stop().catch(() => {})
  })
  const rpc = createRpcServer({ handlers, devMethods, logger, clock, random })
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
      // The store stays open until the background work has let go of it.
      await scheduler.stop()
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
  // Begun last, so that a start that fails has no background work to stop before its store is closed.
  scheduler.start()
  return { paths, socketPath: paths.socket, stop, stopped }
}
