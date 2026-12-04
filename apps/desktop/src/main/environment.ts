import { isLogLevel, type LogLevel } from "./services/logger"

/**
 * What a run from the source tree may be told through its environment. An installed app is told none of it:
 * the one variable it honours is KUROKO_HOME, which says where its data folder is.
 */
export interface DevelopmentSwitches {
  logLevel: LogLevel
  /** Open the live transcript and start listening once the windows are up, to test by hand. */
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

/**
 * Removes what libraries packed into the app read for themselves: every setting of the model client, and the
 * switch that stops Node checking certificates. An installed app does this before anything else runs.
 */
export function dropLibrarySettings(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    if (name.startsWith("OPENAI_") || name === "NODE_TLS_REJECT_UNAUTHORIZED") delete env[name]
  }
}
