import fs from "node:fs"
import path from "node:path"
import { KurokoError } from "./errors"

/** Where everything lives inside one data folder. */
export interface HomePaths {
  home: string
  dbDir: string
  dbFile: string
  /** The copies of the code Kuroko was told to read. They are read again from their source, so no backup holds them. */
  codeFile: string
  backupsDir: string
  runDir: string
  socket: string
  /** The file whose lock says a core owns this folder; unlike the socket, it stays when the core stops. */
  lock: string
  logsDir: string
  coreLog: string
}

const FOLDER_MODE = 0o700

/** Names every path inside a data folder; nothing is created until `prepareHome` runs. */
export function homePaths(home: string): HomePaths {
  const dbDir = path.join(home, "db")
  const runDir = path.join(home, "run")
  const logsDir = path.join(home, "logs")
  return {
    home,
    dbDir,
    dbFile: path.join(dbDir, "kuroko.db"),
    codeFile: path.join(dbDir, "code.db"),
    backupsDir: path.join(home, "backups"),
    runDir,
    socket: path.join(runDir, "core.sock"),
    lock: path.join(runDir, "core.lock"),
    logsDir,
    coreLog: path.join(logsDir, "core.log")
  }
}

/** The data folder to use: KUROKO_HOME when it is set, otherwise the installed app's folder or the development one. */
export function defaultHome(options: { env: Record<string, string | undefined>; homedir: string; development: boolean }): string {
  const override = options.env.KUROKO_HOME
  if (override === undefined) {
    return path.join(options.homedir, "Library", "Application Support", options.development ? "Kuroko-dev" : "Kuroko")
  }
  // A relative folder would depend on where the core was started, and could land on real data by accident.
  if (!path.isAbsolute(override)) throw new KurokoError(`KUROKO_HOME = ${JSON.stringify(override)} is not an absolute path`)
  return override
}

/** Creates the data folder and its subfolders for their owner only, and tightens any that already exist. */
export function prepareHome(paths: HomePaths): void {
  for (const folder of [paths.home, paths.dbDir, paths.backupsDir, paths.runDir, paths.logsDir]) {
    fs.mkdirSync(folder, { recursive: true, mode: FOLDER_MODE })
    fs.chmodSync(folder, FOLDER_MODE)
  }
}
