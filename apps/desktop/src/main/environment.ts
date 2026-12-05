import { isLogLevel, type LogLevel } from "./services/logger"

/**
 * What a run from the source tree may be told through its environment. An installed app is told none of it:
 * the one variable it honours is KUROKO_HOME, which says where its data folder is.
 */
export interface DevelopmentSwitches {
  logLevel: LogLevel
  /** Open the live transcript and start a meeting once the windows are up, to test by hand. */
  listenAtStart: boolean
  /**
   * The development server the windows load their page from. Every window has the preload, so an installed app
   * must never be given a page that is not its own.
   */
  rendererUrl: string | null
}

export function developmentSwitches(packaged: boolean, env: NodeJS.ProcessEnv): DevelopmentSwitches {
  if (packaged) return { logLevel: "info", listenAtStart: false, rendererUrl: null }
  return {
    logLevel: isLogLevel(env.KUROKO_LOG_LEVEL) ? env.KUROKO_LOG_LEVEL : "info",
    listenAtStart: env.KUROKO_AUTOSTART === "listen",
    rendererUrl: env.ELECTRON_RENDERER_URL || null
  }
}

/** The one variable of Node's that an installed app keeps: its Info.plist sets it, to turn Node's compile cache off. */
const COMPILE_CACHE_OFF = "NODE_DISABLE_COMPILE_CACHE"

/**
 * Removes every variable the Node inside Electron reads for itself and says whether the app must start again:
 * Node has acted on those already, and Chromium takes switches from any argument. No fuse covers either.
 */
export function dropRuntimeSettings(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  const names = Object.keys(env).filter((name) => name.startsWith("NODE_") && name !== COMPILE_CACHE_OFF)
  for (const name of names) delete env[name]
  return names.length > 0 || argv.length > 1
}

/**
 * Removes what the model client packed into the app reads for itself each time one is made: its OPENAI_
 * settings. An installed app does this before it makes one.
 */
export function dropLibrarySettings(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (name.startsWith("OPENAI_")) delete env[name]
  }
}
