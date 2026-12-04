import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { saveSessionOnQuit } from "../electron/quit"

/**
 * Electron's quit, reduced to what the hook depends on: quit() is ignored while a quit is under way, and
 * Electron decides whether will-quit was prevented only after the listeners' promise callbacks have run.
 */
function electronApp() {
  const app = Object.assign(new EventEmitter(), { exited: false, willQuit: 0, quit: () => {} })
  let quitting = false
  app.quit = () => {
    if (quitting) return
    quitting = true
    app.willQuit += 1
    let prevented = false
    app.emit("will-quit", { preventDefault: () => (prevented = true) })
    setImmediate(() => {
      quitting = false
      if (!prevented) app.exited = true
    })
  }
  return app
}

function session(running: boolean, finish: () => Promise<null>) {
  let unsaved = running
  return {
    hasUnsavedSession: () => unsaved,
    finish: vi.fn(() => finish().finally(() => (unsaved = false)))
  }
}

describe("quitting", () => {
  it("exits at once when nothing is recording", async () => {
    const app = electronApp()
    const idle = session(false, async () => null)
    saveSessionOnQuit(app as never, idle as never)
    app.quit()
    await vi.waitFor(() => expect(app.exited).toBe(true))
    expect(idle.finish).not.toHaveBeenCalled()
    expect(app.willQuit).toBe(1)
  })

  it("saves a running session like Stop, then exits", async () => {
    const app = electronApp()
    let saved = (): void => {}
    const running = session(true, () => new Promise<null>((resolve) => (saved = () => resolve(null))))
    saveSessionOnQuit(app as never, running as never)

    app.quit()
    await new Promise((resolve) => setImmediate(resolve))
    expect(running.finish).toHaveBeenCalledOnce()
    expect(app.exited).toBe(false)

    saved()
    await vi.waitFor(() => expect(app.exited).toBe(true))
    expect(running.finish).toHaveBeenCalledOnce()
  })

  it("exits even when the save finishes at once", async () => {
    const app = electronApp()
    const running = session(true, async () => null)
    saveSessionOnQuit(app as never, running as never)
    app.quit()
    await vi.waitFor(() => expect(app.exited).toBe(true))
  })

  it("still exits when saving fails", async () => {
    const app = electronApp()
    const running = session(true, async () => Promise.reject(new Error("disk full")))
    saveSessionOnQuit(app as never, running as never)
    app.quit()
    await vi.waitFor(() => expect(app.exited).toBe(true))
  })
})
