/**
 * The events on Electron's `app` that start and stop a capture in a run from the source tree. Until the meeting
 * controls start one, this is the only way to: an end-to-end test raises them from inside the main process.
 */
export const DEVELOPMENT_CAPTURE = { start: "kuroko:development-capture-start", stop: "kuroko:development-capture-stop" } as const

/** As much of Electron's `app` as this uses: whether it is the installed one, and its events. */
interface DevelopmentApp {
  readonly isPackaged: boolean
  on(event: string, listener: () => void): unknown
}

/**
 * Has a run from the source tree start and stop a capture when those events are raised. An installed app is given
 * no such listener. No window can raise an event of `app`: it is no channel of the bridge, and nothing forwards to it.
 */
export function listenForDevelopmentCapture(app: DevelopmentApp, capture: { start(): void; stop(): void }): void {
  if (app.isPackaged) return
  app.on(DEVELOPMENT_CAPTURE.start, () => capture.start())
  app.on(DEVELOPMENT_CAPTURE.stop, () => capture.stop())
}
