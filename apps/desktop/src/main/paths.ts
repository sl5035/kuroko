import fs from "node:fs"
import path from "node:path"
import type { App } from "electron"

/** Where the app keeps what it stores, all inside `home`: `transcripts` and `chromium` are folders, the rest files. */
export interface DataPaths {
  home: string
  log: string
  settings: string
  meetings: string
  windowPosition: string
  transcripts: string
  chromium: string
}

interface DataPathsInput {
  /** Electron's appData folder: ~/Library/Application Support. */
  appData: string
  packaged: boolean
  env: NodeJS.ProcessEnv
}

/**
 * The data folder is KUROKO_HOME when that is set. Otherwise the installed app uses Kuroko and a run from the
 * source tree uses Kuroko-dev, so development never touches real data.
 */
export function dataPaths({ appData, packaged, env }: DataPathsInput): DataPaths {
  const home = env.KUROKO_HOME ? path.resolve(env.KUROKO_HOME) : path.join(appData, packaged ? "Kuroko" : "Kuroko-dev")
  const shell = path.join(home, "shell")
  return {
    home,
    log: path.join(home, "logs", "shell.log"),
    settings: path.join(shell, "settings.json"),
    meetings: path.join(shell, "meetings.json"),
    windowPosition: path.join(shell, "window-position.json"),
    transcripts: path.join(shell, "transcripts"),
    chromium: path.join(shell, "chromium")
  }
}

/**
 * Creates the data folder with a folder in it for Chromium's own files, and points Electron there. Electron keeps
 * the single-instance lock in that folder too, so this runs before the lock is asked for.
 */
export function openDataFolder(app: Pick<App, "setPath">, paths: DataPaths): void {
  fs.mkdirSync(paths.chromium, { recursive: true, mode: 0o700 })
  app.setPath("userData", paths.chromium)
  app.setPath("sessionData", paths.chromium)
}
