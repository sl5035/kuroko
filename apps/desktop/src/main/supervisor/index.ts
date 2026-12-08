import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { utilityProcess } from "electron"
import { connectCore, homePaths } from "@kuroko/core/client"
import type { Logger } from "../services/logger"
import { setTimer } from "../timer"
import { CORE_PROCESS_FILE, SocketFromBeforeError, socketFromBefore, startCoreProcess, vecExtensionPath } from "./coreProcess"
import { Supervisor } from "./supervisor"

/** The name the shell gives when it says hello to the core. */
const CLIENT_NAME = "kuroko-shell"

export interface CoreSupervisorOptions {
  /** The data folder, which the core is started on and whose socket it serves. */
  home: string
  /** The folder of the shell's own built file. */
  mainFolder: string
  packaged: boolean
  /** Whether the core has tmutil keep the data folder out of Time Machine: a run from the source tree may be told it does not. */
  tmutil: boolean
  resourcesPath: string
  appPath: string
  env: NodeJS.ProcessEnv
  /** Sends a signal to a process, as Node's process.kill does: how the core's process is asked to end, and ended. */
  kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void
  logger: Logger
}

/** The supervisor of the app's own core: a utility process of Electron's, reached over the data folder's socket. */
export function coreSupervisor(options: CoreSupervisorOptions): Supervisor {
  const { home, packaged, tmutil, env, kill, logger } = options
  const file = path.join(options.mainFolder, CORE_PROCESS_FILE)
  const vecExtension = vecExtensionPath(options)
  const socketPath = homePaths(home).socket
  // Set again at each start of the core's process, so that the shell connects only to the socket that process makes.
  let isFromBefore = (): boolean => false
  return new Supervisor({
    fork: () => {
      isFromBefore = socketFromBefore(socketPath)
      return startCoreProcess(
        { file, home, vecExtension, packaged, tmutil, env },
        {
          fork: (...args) => utilityProcess.fork(...args),
          readFile: (asked) => fs.readFileSync(asked),
          system: os,
          kill,
          stderr: process.stderr,
          logger
        }
      )
    },
    connect: async () => {
      if (isFromBefore()) throw new SocketFromBeforeError(`the socket ${socketPath} was there before the core's process started`)
      return connectCore({ socketPath, client: CLIENT_NAME })
    },
    setTimer,
    now: () => performance.now(),
    logger
  })
}
