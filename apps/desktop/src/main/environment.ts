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
  /**
   * Whether the core has tmutil keep the data folder out of Time Machine, as an installed app's does. KUROKO_TMUTIL=off has it
   * run none, for the tests of the whole app: no test of any kind runs tmutil.
   */
  tmutil: boolean
  /**
   * Whether the setup guide opens by itself at the start until it was finished, as an installed app's does. KUROKO_SETUP=off
   * leaves it closed, for the tests of the whole app, which count the windows and watch which one has the focus.
   */
  setupAtStart: boolean
}

export function developmentSwitches(packaged: boolean, env: NodeJS.ProcessEnv): DevelopmentSwitches {
  if (packaged) return { logLevel: "info", listenAtStart: false, rendererUrl: null, tmutil: true, setupAtStart: true }
  return {
    logLevel: isLogLevel(env.KUROKO_LOG_LEVEL) ? env.KUROKO_LOG_LEVEL : "info",
    listenAtStart: env.KUROKO_AUTOSTART === "listen",
    rendererUrl: env.ELECTRON_RENDERER_URL || null,
    tmutil: env.KUROKO_TMUTIL !== "off",
    setupAtStart: env.KUROKO_SETUP !== "off"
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
