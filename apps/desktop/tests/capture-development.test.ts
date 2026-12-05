import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { DEVELOPMENT_CAPTURE, listenForDevelopmentCapture } from "../src/main/capture/development"

/** Electron's `app`, as much as the development path uses: its events, and whether it is the installed app. */
function appThatIs(isPackaged: boolean) {
  return Object.assign(new EventEmitter(), { isPackaged })
}

describe("starting a capture without a meeting", () => {
  // Until the meeting controls start one, this is what an end-to-end test starts a capture with.
  it("is done in a run from the source tree by raising an event of the app, and stopping it by another", () => {
    const app = appThatIs(false)
    const capture = { start: vi.fn(), stop: vi.fn() }
    listenForDevelopmentCapture(app, capture)

    app.emit(DEVELOPMENT_CAPTURE.start)
    expect(capture.start).toHaveBeenCalledExactlyOnceWith()
    expect(capture.stop).not.toHaveBeenCalled()
    app.emit(DEVELOPMENT_CAPTURE.stop)
    expect(capture.stop).toHaveBeenCalledExactlyOnceWith()
  })

  it("is not possible in an installed app: it listens for neither event, nor for any other", () => {
    const app = appThatIs(true)
    const capture = { start: vi.fn(), stop: vi.fn() }
    listenForDevelopmentCapture(app, capture)

    expect(app.eventNames()).toEqual([])
    expect(app.emit(DEVELOPMENT_CAPTURE.start)).toBe(false)
    expect(app.emit(DEVELOPMENT_CAPTURE.stop)).toBe(false)
    expect(capture.start).not.toHaveBeenCalled()
    expect(capture.stop).not.toHaveBeenCalled()
  })
})
