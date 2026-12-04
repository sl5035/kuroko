import fs from "node:fs"
import path from "node:path"
import readline from "node:readline"
import type { utilityProcess } from "electron"
import type { Logger } from "../services/logger"
import type { CoreProcess } from "./supervisor"

/** The name the core's process goes by in Electron's own list of the app's processes. */
const CORE_SERVICE_NAME = "Kuroko Core"
/** The core's process as the app's build writes it, beside the shell's own file. */
export const CORE_PROCESS_FILE = "core.js"

const VEC_LIBRARY = "vec0.dylib"
/** What a Node process is run with: where the user's own folder and their temporary files are. */
const PASSED_ON = ["HOME", "TMPDIR"]
/** How the core begins the one line it writes about a failure of its own; such a line never holds content. */
const OWN_LINE = "kuroko core: "

/**
 * Where the sqlite-vec library is: among the resources of a packaged app, and where the workspace's packages are
 * installed in a run from the source tree, whose app folder is two below the workspace's.
 */
export function vecExtensionPath(app: { packaged: boolean; resourcesPath: string; appPath: string }): string {
  if (app.packaged) return path.join(app.resourcesPath, VEC_LIBRARY)
  return path.join(app.appPath, "../../node_modules/sqlite-vec-darwin-arm64", VEC_LIBRARY)
}

/**
 * The environment of the core's process: none of the settings Node, its libraries or the core read from theirs,
 * and no key. The core is told its data folder in its arguments and its keys over the socket.
 */
export function coreEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const passedOn: Record<string, string> = {}
  for (const name of PASSED_ON) {
    const value = env[name]
    if (value !== undefined) passedOn[name] = value
  }
  return passedOn
}

/** Thrown instead of connecting to a socket that was there before the core's process started: it is another core's. */
export class SocketFromBeforeError extends Error {
  override name = "SocketFromBeforeError"
}

/**
 * Notes the socket file that is there as the core's process starts, and then says whether that file is there still.
 * A core that already serves the folder keeps its socket, and the new process ends without making one of its own.
 */
export function socketFromBefore(socketPath: string): () => boolean {
  const before = fileIdentity(socketPath)
  return () => before !== null && fileIdentity(socketPath) === before
}

/** What tells a file from another that takes its name later, or null when no file has the name. */
function fileIdentity(file: string): string | null {
  const stats = fs.statSync(file, { bigint: true, throwIfNoEntry: false })
  return stats === undefined ? null : `${stats.ino} ${stats.birthtimeNs}`
}

export interface CoreProcessOptions {
  /** The core's process file, built beside the shell's own. */
  file: string
  /** The data folder. */
  home: string
  vecExtension: string
  env: NodeJS.ProcessEnv
}

export interface CoreProcessDeps {
  fork: typeof utilityProcess.fork
  /** Sends a signal to a process, as Node's process.kill does. */
  kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void
  /** Where what the process writes for a person to read is passed on to. */
  stderr: { write(text: string): unknown }
  logger: Pick<Logger, "error">
}

/** Starts the core in a utility process of the app's, and logs the line the core writes when it fails. */
export function startCoreProcess(options: CoreProcessOptions, deps: CoreProcessDeps): CoreProcess {
  const child = deps.fork(options.file, ["--home", options.home, "--vec-extension", options.vecExtension], {
    serviceName: CORE_SERVICE_NAME,
    env: coreEnvironment(options.env),
    stdio: ["ignore", "inherit", "pipe"]
  })
  if (child.stderr !== null) {
    readline.createInterface({ input: child.stderr }).on("line", (line) => {
      // Anything else there is Node's own, and may quote what the core was working on: it goes to no file.
      if (line.startsWith(OWN_LINE)) deps.logger.error("core", line.slice(OWN_LINE.length))
      else deps.stderr.write(`${line}\n`)
    })
  }
  const signal = (name: "SIGTERM" | "SIGKILL"): void => {
    const { pid } = child
    // A process has no id to be signalled by until it has spawned.
    if (pid === undefined) {
      child.once("spawn", () => signal(name))
      return
    }
    try {
      deps.kill(pid, name)
    } catch (err) {
      // No such process: it went by itself a moment ago, and Electron has yet to say so.
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
    }
  }
  return { stop: () => signal("SIGTERM"), kill: () => signal("SIGKILL"), onExit: (listener) => void child.once("exit", listener) }
}
