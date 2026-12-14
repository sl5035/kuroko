/**
 * The apps a test launches, each noted the moment its launch begins: a list of the apps that have started misses one
 * that is still starting when the test's time is up, and nobody quits that one.
 */
export function launches<App>(quit: (app: App) => Promise<void>) {
  const begun: Promise<App>[] = []
  return {
    /** Notes a launch that has just begun, and hands it on as it is. */
    note(launching: Promise<App>): Promise<App> {
      begun.push(launching)
      return launching
    },
    /** Quits each app once it has started, in the order they were launched. */
    async quitAll(): Promise<void> {
      for (const launching of begun) {
        await launching.then(
          quit,
          // A launch that failed left no app to quit, and whoever awaits it hears of the failure.
          () => {}
        )
      }
    }
  }
}

/**
 * The variables of an app a test launches: the test's own, with its data folder, and a core that runs no tmutil, as no test may.
 * The setup guide stays closed at the start unless the test's own variables say otherwise: it is one more window, with the focus.
 */
export function launchEnvironment(env: NodeJS.ProcessEnv, home: string): Record<string, string> {
  return { KUROKO_SETUP: "off", ...env, KUROKO_HOME: home, KUROKO_TMUTIL: "off" }
}
