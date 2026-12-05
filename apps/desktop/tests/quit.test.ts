import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { finishBeforeQuit } from "../src/main/quit"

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

/** The core's supervisor, reduced to its stop: the core has gone once `gone` is called, or at once without it. */
function core(stops: "at once" | "when told" = "at once") {
  let gone = (): void => {}
  const stopped = new Promise<void>((resolve) => (gone = resolve))
  if (stops === "at once") gone()
  return { stop: vi.fn(() => stopped), gone }
}

function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * Lets a quit run its whole course: an app that nothing holds up has exited three turns of the event loop after it
 * was asked to, so one that has not exited after these ten is waiting for something.
 */
async function settled(): Promise<void> {
  for (let turns = 0; turns < 10; turns++) await turn()
}

describe("quitting", () => {
  it("saves nothing when nothing is recording: it stops the core and exits", async () => {
    const app = electronApp()
    const idle = session(false, async () => null)
    const supervisor = core()
    finishBeforeQuit(app as never, idle as never, supervisor)
    app.quit()
    await settled()
    expect(app.exited).toBe(true)
    expect(idle.finish).not.toHaveBeenCalled()
    expect(supervisor.stop).toHaveBeenCalledOnce()
    // The first quit waits for the core, and the second goes through.
    expect(app.willQuit).toBe(2)
  })

  it("saves a running session like Stop, then exits", async () => {
    const app = electronApp()
    let saved = (): void => {}
    const running = session(true, () => new Promise<null>((resolve) => (saved = () => resolve(null))))
    finishBeforeQuit(app as never, running as never, core())

    app.quit()
    await settled()
    expect(running.finish).toHaveBeenCalledOnce()
    expect(app.exited).toBe(false)

    saved()
    await settled()
    expect(app.exited).toBe(true)
    expect(running.finish).toHaveBeenCalledOnce()
  })

  it("exits even when the save finishes at once", async () => {
    const app = electronApp()
    const running = session(true, async () => null)
    finishBeforeQuit(app as never, running as never, core())
    app.quit()
    await settled()
    expect(app.exited).toBe(true)
  })

  it("still exits when saving fails", async () => {
    const app = electronApp()
    const running = session(true, async () => Promise.reject(new Error("disk full")))
    const supervisor = core()
    finishBeforeQuit(app as never, running as never, supervisor)
    app.quit()
    await settled()
    expect(app.exited).toBe(true)
    expect(supervisor.stop).toHaveBeenCalledOnce()
  })
})

describe("the core on quitting", () => {
  it("is stopped last: only once the session has been saved", async () => {
    const app = electronApp()
    let saved = (): void => {}
    const running = session(true, () => new Promise<null>((resolve) => (saved = () => resolve(null))))
    const supervisor = core()
    finishBeforeQuit(app as never, running as never, supervisor)

    app.quit()
    await settled()
    expect(supervisor.stop).not.toHaveBeenCalled()
    expect(app.exited).toBe(false)

    saved()
    await settled()
    expect(app.exited).toBe(true)
    expect(supervisor.stop).toHaveBeenCalledOnce()
  })

  it("is waited for: the app exits once the core has gone, and not before", async () => {
    const app = electronApp()
    const supervisor = core("when told")
    finishBeforeQuit(app as never, session(false, async () => null) as never, supervisor)

    app.quit()
    await settled()
    expect(supervisor.stop).toHaveBeenCalledOnce()
    expect(app.exited).toBe(false)
    // The quit that goes through is asked for only when the core has gone: until then there has been the one.
    expect(app.willQuit).toBe(1)

    supervisor.gone()
    await settled()
    expect(app.exited).toBe(true)
    expect(app.willQuit).toBe(2)
  })

  it("is stopped once, however often quit is asked for while it stops", async () => {
    const app = electronApp()
    const supervisor = core("when told")
    finishBeforeQuit(app as never, session(false, async () => null) as never, supervisor)

    app.quit()
    await settled()
    app.quit()
    await settled()
    expect(app.exited).toBe(false)

    supervisor.gone()
    await settled()
    expect(app.exited).toBe(true)
    expect(supervisor.stop).toHaveBeenCalledOnce()
  })
})
