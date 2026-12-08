import { describe, expect, it } from "vitest"
import type { CapturePort, CaptureWindow } from "../src/main/capture/manager"
import { microphoneLister } from "../src/main/capture/microphones"
import type { CaptureCommand } from "../src/shared/capture"
import type { Microphone, MicrophoneAccess, MicrophonesReply } from "../src/shared/types"
import { manualTimers } from "./manualTimers"

/** A microphone with a made-up name and id, which no line of the log may hold. */
const QUOKKA: Microphone = { id: "id-wombat-7", name: "Quokka Desk Mic", transport: "other", isDefault: true }
const BUILT_IN: Microphone = { id: "id-built-in", name: "MacBook Pro Microphone", transport: "built-in", isDefault: false }

/** The page's end of a channel: what the shell asked of it, how often the shell closed it, and a way to speak as the page. */
class FakePage {
  readonly commands: CaptureCommand[] = []
  closes = 0
  private listener: (data: unknown) => void = () => {}

  /** The shell's end, which the lister keeps. */
  readonly shell: CapturePort = {
    postMessage: (command) => void this.commands.push(command),
    onMessage: (listener) => {
      this.listener = listener
    },
    close: () => {
      this.closes += 1
    }
  }

  /** Posts as the page does. A message that was on its way when the port closed arrives all the same. */
  say(data: unknown): void {
    this.listener(data)
  }
}

/** A capture window that counts what was done to it, and goes when the test says so. */
class FakeWindow implements CaptureWindow<FakePage> {
  page = new FakePage()
  destroys = 0
  private listener: (reason: "renderer_gone" | "load_failed") => void = () => {}

  deliver(page: FakePage): void {
    this.page = page
  }
  onGone(listener: (reason: "renderer_gone" | "load_failed") => void): void {
    this.listener = listener
  }
  destroy(): void {
    this.destroys += 1
  }
  die(reason: "renderer_gone" | "load_failed" = "renderer_gone"): void {
    this.listener(reason)
  }
}

/** A lister on stand-ins: windows the test kills, pages it speaks for, what macOS says, which it sets, and a clock it moves. */
function setup() {
  const timers = manualTimers()
  const windows: FakeWindow[] = []
  const logged: string[] = []
  const log = (level: string) => (scope: string, message: string, data?: unknown) =>
    void logged.push(`${level} [${scope}] ${message} ${JSON.stringify(data)}`)
  const macOS = { access: "granted" as MicrophoneAccess, asked: 0 }
  const list = microphoneLister<FakePage>({
    makeWindow: () => {
      const window = new FakeWindow()
      windows.push(window)
      return window
    },
    makeChannel: () => {
      const page = new FakePage()
      return { shell: page.shell, page }
    },
    setTimer: timers.setTimer,
    access: () => {
      macOS.asked += 1
      return macOS.access
    },
    logger: { info: log("info"), warn: log("warn") }
  })
  return { list, timers, windows, logged, macOS }
}

/** What a listing has answered by now, or "waiting": a turn of the event loop lets every promise callback that is due run first. */
async function answerOf(reply: Promise<MicrophonesReply>): Promise<MicrophonesReply | "waiting"> {
  await new Promise((resolve) => setImmediate(resolve))
  return Promise.race([reply, Promise.resolve("waiting" as const)])
}

describe("a listing of the microphones", () => {
  // Nothing lets the page open a device, whatever macOS would allow: a listing is no act of the user's to use the microphone.
  it.each<MicrophoneAccess>(["granted", "denied"])("asks its page for a list and for nothing more while macOS says %s", async (access) => {
    const { list, windows, macOS } = setup()
    macOS.access = access
    const reply = list()
    expect(windows).toHaveLength(1)
    expect(windows[0].page.commands).toEqual([{ type: "list" }])

    windows[0].page.say({ microphones: [QUOKKA], namesHidden: false })
    expect(await reply).toEqual({ ok: true, access, microphones: [QUOKKA], namesHidden: false })
    expect(windows[0].page.commands).toEqual([{ type: "list" }])
  })

  it("answers with the microphones its page listed, whether the names were hidden from it, and what macOS says", async () => {
    const { list, windows, macOS } = setup()
    macOS.access = "not-determined"
    const reply = list()
    windows[0].page.say({ microphones: [], namesHidden: true })
    expect(await reply).toEqual({ ok: true, access: "not-determined", microphones: [], namesHidden: true })
  })

  it("destroys its window and closes its port once it has answered, and nothing that comes after does either again", async () => {
    const { list, windows, timers, logged } = setup()
    const reply = list()
    const window = windows[0]
    expect(window.destroys).toBe(0)
    window.page.say({ microphones: [QUOKKA, BUILT_IN], namesHidden: false })
    await reply
    const done = { destroys: 1, closes: 1, timers: 0 }
    expect({ destroys: window.destroys, closes: window.page.closes, timers: timers.pending() }).toEqual(done)

    window.page.say({ microphones: [BUILT_IN], namesHidden: false })
    window.die()
    timers.advance(10_000)
    expect({ destroys: window.destroys, closes: window.page.closes, timers: timers.pending() }).toEqual(done)
    expect(logged).toHaveLength(1)
  })

  it("waits 10,000 ms for a list, and then answers with what macOS says alone and destroys its window", async () => {
    const { list, windows, timers, macOS, logged } = setup()
    macOS.access = "denied"
    const reply = list()
    timers.advance(9_999)
    expect(await answerOf(reply)).toBe("waiting")
    expect(windows[0].destroys).toBe(0)

    timers.advance(1)
    expect(await answerOf(reply)).toEqual({ ok: false, access: "denied" })
    expect({ destroys: windows[0].destroys, closes: windows[0].page.closes }).toEqual({ destroys: 1, closes: 1 })
    expect(logged).toEqual([`warn [capture] microphones not listed {"reason":"not_answering"}`])
  })

  it.each(["renderer_gone", "load_failed"] as const)(
    "answers at once with what macOS says alone when its window goes: %s",
    async (reason) => {
      const { list, windows, timers, logged } = setup()
      const reply = list()
      windows[0].die(reason)
      expect(await answerOf(reply)).toEqual({ ok: false, access: "granted" })
      expect({ destroys: windows[0].destroys, closes: windows[0].page.closes, timers: timers.pending() }).toEqual({
        destroys: 1,
        closes: 1,
        timers: 0
      })
      expect(logged).toEqual([`warn [capture] microphones not listed {"reason":"${reason}"}`])
    }
  )

  it("is shared with every call made while it runs, and a call after it makes a window of its own and reads macOS afresh", async () => {
    const { list, windows, macOS } = setup()
    const first = list()
    const second = list()
    expect(windows).toHaveLength(1)
    expect(macOS.asked).toBe(1)

    windows[0].page.say({ microphones: [QUOKKA], namesHidden: false })
    const answer = await first
    expect(await second).toBe(answer)

    macOS.access = "denied"
    const third = list()
    expect(windows).toHaveLength(2)
    expect(macOS.asked).toBe(2)
    expect(windows[1].page.commands).toEqual([{ type: "list" }])
    windows[1].page.say({ microphones: [], namesHidden: false })
    expect(await third).toEqual({ ok: true, access: "denied", microphones: [], namesHidden: false })
  })

  it("takes no frame, status or broken list for a list, and answers with the first list that comes", async () => {
    const { list, windows } = setup()
    const reply = list()
    const { page } = windows[0]
    page.say({ channel: 0, firstSample: 0, samples: new Int16Array(320) })
    page.say({ status: "started" })
    page.say({ status: "stopped" })
    page.say({ microphones: [QUOKKA], namesHidden: "yes" })
    expect(await answerOf(reply)).toBe("waiting")

    page.say({ microphones: [BUILT_IN], namesHidden: false })
    page.say({ microphones: [QUOKKA], namesHidden: false })
    expect(await reply).toEqual({ ok: true, access: "granted", microphones: [BUILT_IN], namesHidden: false })
  })

  // The capture page's own words reach the log too, and none of them is of a device either.
  it("logs how many microphones it listed, or why none came, and never a microphone's name or id", async () => {
    const { list, windows, timers, logged } = setup()
    const listed = list()
    windows[0].page.say({ microphones: [QUOKKA, BUILT_IN], namesHidden: false })
    await listed
    const unanswered = list()
    windows[1].page.say({ microphones: [{ ...QUOKKA, transport: "usb" }], namesHidden: false })
    timers.advance(10_000)
    await unanswered

    expect(logged).toEqual([
      `info [capture] microphones listed {"count":2}`,
      `warn [capture] microphones not listed {"reason":"not_answering"}`
    ])
    for (const line of logged) {
      expect(line).not.toContain(QUOKKA.name)
      expect(line).not.toContain(QUOKKA.id)
    }
  })
})
