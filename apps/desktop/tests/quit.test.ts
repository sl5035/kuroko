import { EventEmitter } from "node:events"
import { describe, expect, it } from "vitest"
import { finishBeforeQuit } from "../src/main/quit"
import type { MeetingReply } from "../src/shared/ipc"
import { manualTimers } from "./manualTimers"

/**
 * Electron's quit, reduced to what the hook depends on: quit() is ignored while a quit is under way, and Electron
 * decides only after the listeners' promise callbacks have run whether before-quit was prevented, and exits if not.
 */
function electronApp() {
  const app = Object.assign(new EventEmitter(), { exited: false, asked: 0, quit: () => {} })
  let quitting = false
  app.quit = () => {
    if (quitting) return
    quitting = true
    app.asked += 1
    let prevented = false
    app.emit("before-quit", { preventDefault: () => (prevented = true) })
    setImmediate(() => {
      quitting = false
      if (!prevented) app.exited = true
    })
  }
  return app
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

/**
 * An app with the quit hook over stand-ins that note, in `done`, the order things were asked of them in. The meeting
 * is finished when the test says so, unless it is to answer at once, and the core has gone when the test says so.
 */
type When = "at once" | "when told"

function quitting({ meeting = "at once", core = "at once", settings = "at once" }: { meeting?: When; core?: When; settings?: When } = {}) {
  const app = electronApp()
  const timers = manualTimers()
  const done: string[] = []
  let finished = (_reply: MeetingReply): void => {}
  let failed = (_err: Error): void => {}
  let gone = (): void => {}
  let closed = (): void => {}
  let answered = (): void => {}
  const logged: unknown[][] = []
  finishBeforeQuit(app as never, {
    windows: {
      closeSettings() {
        done.push("settings close asked")
        return settings === "at once" ? Promise.resolve() : new Promise<void>((resolve) => (closed = resolve))
      }
    },
    relay: {
      settled() {
        done.push("windows' calls awaited")
        return settings === "at once" ? Promise.resolve() : new Promise<void>((resolve) => (answered = resolve))
      }
    },
    meeting: {
      finish() {
        done.push("meeting finish asked")
        // With no meeting the controller answers at once that there is none to finish.
        if (meeting === "at once") return Promise.resolve({ ok: false, error: { code: "conflict" } })
        return new Promise<MeetingReply>((resolve, reject) => {
          finished = resolve
          failed = reject
        })
      }
    },
    soundCheck: { stop: () => void done.push("sound check stopped") },
    capture: { stop: () => void done.push("capture stopped") },
    core: {
      stop() {
        done.push("core stop asked")
        return core === "at once" ? Promise.resolve() : new Promise<void>((resolve) => (gone = resolve))
      }
    },
    setTimer: timers.setTimer,
    logger: { error: (...args: unknown[]) => void logged.push(args) }
  })
  return {
    app,
    timers,
    done,
    logged,
    finish: (reply: MeetingReply = { ok: true }) => finished(reply),
    fail: (err: Error) => failed(err),
    coreGone: () => gone(),
    settingsClosed: () => closed(),
    callsAnswered: () => answered()
  }
}

// The setup guide's sound check runs a capture window of its own, which is let go of as the meeting's is: before Electron closes it.
const IN_ORDER = [
  "meeting finish asked",
  "settings close asked",
  "windows' calls awaited",
  "sound check stopped",
  "capture stopped",
  "core stop asked"
]

describe("quitting", () => {
  it("with no meeting stops the capture and then the core, and exits", async () => {
    const { app, timers, done } = quitting()

    app.quit()
    await settled()

    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(true)
    // The first quit waits for the core, and the second goes through.
    expect(app.asked).toBe(2)
    expect(timers.pending()).toBe(0)
  })

  it("finishes a meeting first: nothing is stopped, and no window closed, until it is finished", async () => {
    const { app, done, finish } = quitting({ meeting: "when told" })

    app.quit()
    await settled()
    expect(done).toEqual(["meeting finish asked"])
    expect(app.exited).toBe(false)

    finish()
    await settled()
    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(true)
  })

  it("goes on all the same when the meeting could not be finished", async () => {
    const { app, done, finish } = quitting({ meeting: "when told" })

    app.quit()
    await settled()
    finish({ ok: false, error: { code: "unavailable" } })
    await settled()

    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(true)
  })

  // A core that is stuck answers nothing, and a quit that waited for it without end could only be forced.
  it("waits five seconds for the meeting to be finished, and then goes on without it", async () => {
    const { app, timers, done } = quitting({ meeting: "when told" })

    app.quit()
    await settled()
    timers.advance(4_999)
    await settled()
    expect(done).toEqual(["meeting finish asked"])
    expect(app.exited).toBe(false)

    timers.advance(1)
    await settled()
    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(true)
  })

  it("still stops the capture and the core and exits when finishing fails outright", async () => {
    const { app, done, logged, fail } = quitting({ meeting: "when told" })

    app.quit()
    await settled()
    fail(new TypeError("a fault with words of its own"))
    await settled()

    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(true)
    expect(logged).toEqual([])
  })
})

// The page of the settings window sends what was typed in it and is not saved as it goes, and only a core that
// still runs can take that.
describe("the settings window on quitting", () => {
  it("is closed, and what its page sent as it went is answered, before the capture and the core are stopped", async () => {
    const { app, done, settingsClosed, callsAnswered } = quitting({ settings: "when told" })

    app.quit()
    await settled()
    expect(done).toEqual(["meeting finish asked", "settings close asked"])

    settingsClosed()
    await settled()
    expect(done).toEqual(["meeting finish asked", "settings close asked", "windows' calls awaited"])
    expect(app.exited).toBe(false)

    callsAnswered()
    await settled()
    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(true)
  })

  // A page that hangs never closes, and a core that is stuck answers nothing.
  it.each([
    ["the window to close", (_made: ReturnType<typeof quitting>): void => {}],
    ["the core to answer", (made: ReturnType<typeof quitting>): void => made.settingsClosed()]
  ])("is waited for two seconds at the most: for %s", async (_what, getAsFarAs) => {
    const made = quitting({ settings: "when told" })
    const { app, timers, done } = made

    app.quit()
    await settled()
    getAsFarAs(made)
    await settled()
    timers.advance(1_999)
    await settled()
    expect(done).not.toContain("core stop asked")
    expect(app.exited).toBe(false)

    timers.advance(1)
    await settled()
    expect(done.slice(-3)).toEqual(["sound check stopped", "capture stopped", "core stop asked"])
    expect(app.exited).toBe(true)
    expect(timers.pending()).toBe(0)
  })
})

describe("the core on quitting", () => {
  it("is waited for: the app exits once the core has gone, and not before", async () => {
    const { app, done, coreGone } = quitting({ core: "when told" })

    app.quit()
    await settled()
    expect(done).toEqual(IN_ORDER)
    expect(app.exited).toBe(false)
    // The quit that goes through is asked for only when the core has gone: until then there has been the one.
    expect(app.asked).toBe(1)

    coreGone()
    await settled()
    expect(app.exited).toBe(true)
    expect(app.asked).toBe(2)
  })

  it("is stopped once, however often quit is asked for while it stops", async () => {
    const { app, done, coreGone } = quitting({ core: "when told" })

    app.quit()
    await settled()
    app.quit()
    await settled()
    expect(app.exited).toBe(false)

    coreGone()
    await settled()
    expect(app.exited).toBe(true)
    expect(done).toEqual(IN_ORDER)
  })

  it("is stopped even when the capture cannot be: the failure is logged by its name alone", async () => {
    const app = electronApp()
    const done: string[] = []
    const logged: unknown[][] = []
    finishBeforeQuit(app as never, {
      windows: { closeSettings: async () => {} },
      relay: { settled: async () => {} },
      meeting: { finish: async () => ({ ok: true }) },
      soundCheck: { stop: () => {} },
      capture: {
        stop() {
          throw new RangeError("a fault with words of its own")
        }
      },
      core: { stop: async () => void done.push("core stop asked") },
      setTimer: manualTimers().setTimer,
      logger: { error: (...args: unknown[]) => void logged.push(args) }
    })

    app.quit()
    await settled()

    expect(done).toEqual(["core stop asked"])
    expect(app.exited).toBe(true)
    expect(logged).toEqual([["app", "quit went wrong", { error: "RangeError" }]])
  })
})
