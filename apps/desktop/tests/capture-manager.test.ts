import type { AudioFrame } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { CaptureManager, type CaptureManagerStatus, type CapturePort, type CaptureWindow } from "../src/main/capture/manager"
import type { CaptureCommand } from "../src/shared/capture"

const MICROPHONE = 0
const SYSTEM = 1
/** A frame is 20 ms at 16 kHz. */
const FRAME = 320

/** The page's end of a channel: what the shell asked of it, and a way for the test to speak as the page. */
class FakePage {
  readonly commands: CaptureCommand[] = []
  closed = false
  private listener: (data: unknown) => void = () => {}

  /** The shell's end, which the manager keeps. */
  readonly shell: CapturePort = {
    postMessage: (command) => void this.commands.push(command),
    onMessage: (listener) => {
      this.listener = listener
    },
    close: () => {
      this.closed = true
    }
  }

  /** Posts as the page does. A message that was on its way when the port closed arrives all the same. */
  say(data: unknown): void {
    this.listener(data)
  }

  frame(channel: 0 | 1, firstSample: number, length = FRAME): AudioFrame {
    const frame: AudioFrame = { channel, firstSample, samples: new Int16Array(length).fill(channel + 1) }
    this.say(frame)
    return frame
  }

  /** The page opened the microphone and says its capture runs. */
  start(): void {
    this.say({ status: "opened", source: "microphone" })
    this.say({ status: "started" })
  }
}

/** A capture window that records what was done to it, and goes when the test says so. */
class FakeWindow implements CaptureWindow<FakePage> {
  page: FakePage | null = null
  destroyed = false
  private listener: (reason: "renderer_gone" | "load_failed") => void = () => {}

  deliver(page: FakePage): void {
    this.page = page
  }
  onGone(listener: (reason: "renderer_gone" | "load_failed") => void): void {
    this.listener = listener
  }
  destroy(): void {
    this.destroyed = true
  }
  die(reason: "renderer_gone" | "load_failed" = "renderer_gone"): void {
    this.listener(reason)
  }
}

/** A manager on stand-ins: windows that the test kills, pages it speaks for, and a clock it moves. */
function setup() {
  let now = 0
  const timers: Array<{ due: number; fn: () => void }> = []
  const windows: FakeWindow[] = []
  const pages: FakePage[] = []
  const frames: AudioFrame[] = []
  const said: CaptureManagerStatus[] = []
  const logged: string[] = []
  const log = (level: string) => (scope: string, message: string, data?: unknown) =>
    void logged.push(`${level} [${scope}] ${message} ${JSON.stringify(data)}`)

  const manager = new CaptureManager<FakePage>({
    makeWindow: () => {
      const window = new FakeWindow()
      windows.push(window)
      return window
    },
    makeChannel: () => {
      const page = new FakePage()
      pages.push(page)
      return { shell: page.shell, page }
    },
    setTimer: (fn, ms) => {
      const timer = { due: now + ms, fn }
      timers.push(timer)
      return () => {
        if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1)
      }
    },
    sink: (frame) => void frames.push(frame),
    logger: { info: log("info"), warn: log("warn"), error: log("error") }
  })
  manager.onStatus((status) => said.push(status))

  /** Moves the clock on, running each timer when it falls due. */
  function pass(ms: number): void {
    const end = now + ms
    for (;;) {
      const next = timers.filter((timer) => timer.due <= end).sort((a, b) => a.due - b.due)[0]
      if (!next) break
      timers.splice(timers.indexOf(next), 1)
      now = next.due
      next.fn()
    }
    now = end
  }

  /** The window and the page of the capture as it stands: the ones made last. */
  const latest = (): { window: FakeWindow; page: FakePage } => ({ window: windows[windows.length - 1], page: pages[pages.length - 1] })
  /** What reached the sink, as "channel@firstSample". */
  const heard = (): string[] => frames.map(({ channel, firstSample }) => `${channel}@${firstSample}`)
  const statuses = (): string[] => said.map(({ status }) => status)

  /** A capture of the microphone whose page has said it runs. */
  function running() {
    manager.start({ source: "microphone", deviceId: "" })
    latest().page.start()
    return latest()
  }

  return { manager, windows, pages, frames, said, logged, pass, latest, heard, statuses, running }
}

describe("starting and stopping a capture", () => {
  it("makes a window, hands its page one end of a channel, and asks the page for what was asked for", () => {
    const { manager, windows, pages, said } = setup()
    expect(manager.state().stage).toBe("idle")

    manager.start({ source: "both", deviceId: "usb-microphone" })

    expect(windows).toHaveLength(1)
    expect(windows[0].page).toBe(pages[0])
    expect(pages[0].commands).toEqual([{ type: "start", source: "both", deviceId: "usb-microphone" }])
    expect(said).toEqual([{ status: "starting" }])
    expect(manager.state().stage).toBe("starting")
  })

  it("runs once the page says a source does, and passes on what the page says of each source, in order", () => {
    const { manager, latest, said } = setup()
    manager.start({ source: "both", deviceId: "" })

    latest().page.say({ status: "opened", source: "microphone" })
    latest().page.say({ status: "failed", source: "system", code: "denied", reopening: false })
    expect(manager.state().stage).toBe("starting")
    latest().page.say({ status: "started" })
    latest().page.say({ status: "swapped", source: "microphone", fellBack: true })
    latest().page.say({ status: "silent", source: "microphone" })
    latest().page.say({ status: "heard", source: "microphone" })

    expect(said).toEqual([
      { status: "starting" },
      { status: "opened", source: "microphone" },
      { status: "failed", source: "system", code: "denied", reopening: false },
      { status: "started" },
      { status: "swapped", source: "microphone", fellBack: true },
      { status: "silent", source: "microphone" },
      { status: "heard", source: "microphone" }
    ])
    expect(manager.state().stage).toBe("running")
  })

  it("tells a listener only after the state the status brings has been reached", () => {
    const { manager, latest } = setup()
    const stages: string[] = []
    manager.onStatus(({ status }) => stages.push(`${status}: ${manager.state().stage}`))

    manager.start({ source: "microphone", deviceId: "" })
    latest().page.start()
    manager.stop()

    expect(stages).toEqual(["starting: starting", "opened: starting", "started: running", "stopped: idle"])
  })

  it("stops by destroying the window and closing the channel, and says that it was asked to", () => {
    const { manager, running, said } = setup()
    const { window, page } = running()

    manager.stop()

    expect(window.destroyed).toBe(true)
    expect(page.closed).toBe(true)
    expect(said.at(-1)).toEqual({ status: "stopped", reason: "asked" })
    expect(manager.state().stage).toBe("idle")
  })

  it("does nothing when a capture is started while one runs, or stopped while none does", () => {
    const { manager, windows, pages, statuses } = setup()
    manager.stop()
    expect(statuses()).toEqual([])

    manager.start({ source: "microphone", deviceId: "" })
    manager.start({ source: "system", deviceId: "another" })
    expect(windows).toHaveLength(1)
    expect(pages[0].commands).toEqual([{ type: "start", source: "microphone", deviceId: "" }])

    manager.stop()
    manager.stop()
    expect(statuses()).toEqual(["starting", "stopped"])
  })

  it("starts the next capture in a window of its own", () => {
    const { manager, running, windows, latest } = setup()
    running()
    manager.stop()

    manager.start({ source: "system", deviceId: "" })

    expect(windows).toHaveLength(2)
    expect(windows[1].destroyed).toBe(false)
    expect(latest().page.commands).toEqual([{ type: "start", source: "system", deviceId: "" }])
    expect(manager.state().stage).toBe("starting")
  })

  // The page answers a start with `stopped` when it could open nothing, after saying why of each source.
  it("ends a capture whose page could open no source, and says so", () => {
    const { manager, latest, windows, said } = setup()
    manager.start({ source: "microphone", deviceId: "" })

    latest().page.say({ status: "failed", source: "microphone", code: "denied", reopening: false })
    latest().page.say({ status: "stopped" })

    expect(said).toEqual([
      { status: "starting" },
      { status: "failed", source: "microphone", code: "denied", reopening: false },
      { status: "stopped", reason: "no_source" }
    ])
    expect(windows[0].destroyed).toBe(true)
    expect(manager.state().stage).toBe("idle")
    // And is not made again: the capture is over.
    windows[0].die()
    expect(windows).toHaveLength(1)
  })

  it("takes nothing more from a window it has let go of: no frame, no status, and no word that it died", () => {
    const { manager, running, windows, frames, statuses } = setup()
    const { window, page } = running()
    manager.stop()

    page.frame(MICROPHONE, 0)
    page.say({ status: "silent", source: "microphone" })
    window.die()

    expect(frames).toEqual([])
    expect(statuses()).toEqual(["starting", "opened", "started", "stopped"])
    expect(windows).toHaveLength(1)
  })
})

describe("the frames of a capture", () => {
  it("reach the sink in the order they came, each with its channel, its place and its samples", () => {
    const { running, frames } = setup()
    const { page } = running()

    const sent = [page.frame(MICROPHONE, 0), page.frame(SYSTEM, 0), page.frame(MICROPHONE, FRAME), page.frame(SYSTEM, FRAME)]

    expect(frames).toEqual(sent)
    expect(frames.map(({ samples }) => samples)).toEqual(sent.map(({ samples }) => samples))
    expect(frames[1].samples).toBe(sent[1].samples)
  })

  // Until then the page's count of samples belongs to no clock the shell knows.
  it("are dropped until the page has said that its capture runs", () => {
    const { manager, latest, heard } = setup()
    manager.start({ source: "microphone", deviceId: "" })

    latest().page.frame(MICROPHONE, 0)
    latest().page.start()
    latest().page.frame(MICROPHONE, FRAME)

    expect(heard()).toEqual([`${MICROPHONE}@${FRAME}`])
  })

  it("never go back: a frame for samples that were passed on already is dropped, in part or in whole", () => {
    const { manager, running, heard } = setup()
    const { page } = running()

    page.frame(MICROPHONE, 0)
    page.frame(MICROPHONE, FRAME)
    page.frame(MICROPHONE, FRAME)
    page.frame(MICROPHONE, 2 * FRAME - 1)
    page.frame(MICROPHONE, 0)
    page.frame(MICROPHONE, 2 * FRAME)

    expect(heard()).toEqual(["0@0", "0@320", "0@640"])
    expect(manager.state().microphone).toEqual({ frames: 3, lastSample: 3 * FRAME - 1, gaps: 0 })
  })

  it("are passed on across a gap, which is counted for the channel it is in", () => {
    const { manager, running, heard } = setup()
    const { page } = running()

    page.frame(MICROPHONE, 0)
    page.frame(SYSTEM, 0)
    page.frame(MICROPHONE, FRAME + 1)
    page.frame(SYSTEM, FRAME)
    page.frame(MICROPHONE, 5 * FRAME)

    expect(heard()).toEqual(["0@0", "1@0", "0@321", "1@320", "0@1600"])
    expect(manager.state()).toEqual({
      stage: "running",
      microphone: { frames: 3, lastSample: 6 * FRAME - 1, gaps: 2 },
      system: { frames: 2, lastSample: 2 * FRAME - 1, gaps: 0 },
      restarts: 0
    })
  })

  // A channel's first frame lies wherever the page's clock had got to when its source opened.
  it("begin wherever a channel's first one lies, which is no gap", () => {
    const { manager, running } = setup()
    const { page } = running()

    page.frame(MICROPHONE, 1_234)
    page.frame(SYSTEM, 9_000)

    expect(manager.state().microphone).toEqual({ frames: 1, lastSample: 1_234 + FRAME - 1, gaps: 0 })
    expect(manager.state().system).toEqual({ frames: 1, lastSample: 9_000 + FRAME - 1, gaps: 0 })
  })

  it("are all that reaches the sink: what is neither a frame nor a status is dropped, and the capture goes on", () => {
    const { manager, running, frames, statuses, logged } = setup()
    const { page } = running()

    for (const planted of [
      null,
      undefined,
      "frame",
      7,
      {},
      [],
      { status: "exploded" },
      { channel: 2, firstSample: 0, samples: new Int16Array(FRAME) }
    ]) {
      page.say(planted)
    }
    page.frame(MICROPHONE, 0, 0)
    const kept = page.frame(MICROPHONE, 0)
    manager.stop()

    expect(frames).toEqual([kept])
    expect(statuses()).toEqual(["starting", "opened", "started", "stopped"])
    // The log says how many were dropped, and nothing of what they were.
    expect(logged.filter((line) => line.includes("counts"))).toEqual([
      'info [capture] counts {"microphoneFrames":1,"microphoneGaps":0,"systemFrames":0,"systemGaps":0,"restarts":0,"dropped":9}'
    ])
  })

  it("leave their counts when the capture stops, until the next capture starts them again from nothing", () => {
    const { manager, running, latest } = setup()
    running().page.frame(MICROPHONE, 0)
    manager.stop()
    expect(manager.state()).toMatchObject({ stage: "idle", microphone: { frames: 1, lastSample: FRAME - 1, gaps: 0 } })

    manager.start({ source: "microphone", deviceId: "" })

    expect(manager.state()).toEqual({
      stage: "starting",
      microphone: { frames: 0, lastSample: null, gaps: 0 },
      system: { frames: 0, lastSample: null, gaps: 0 },
      restarts: 0
    })
    expect(latest().page.closed).toBe(false)
  })

  // Each capture's page counts from nothing again, and whoever takes the frames is promised one clock.
  it("carry on in the next capture from where the clock had got to in the one before", () => {
    const { manager, running, latest, heard } = setup()
    const first = running().page
    first.frame(MICROPHONE, 0)
    first.frame(MICROPHONE, FRAME)
    manager.stop()

    manager.start({ source: "microphone", deviceId: "" })
    latest().page.start()
    latest().page.frame(MICROPHONE, 0)

    expect(heard()).toEqual(["0@0", "0@320", "0@640"])
    expect(manager.state().microphone).toEqual({ frames: 1, lastSample: 3 * FRAME - 1, gaps: 0 })
  })
})

describe("a capture window that dies", () => {
  it("is destroyed and made again, and the page of the new one is asked for the same capture", () => {
    const { manager, windows, pages, said } = setup()
    manager.start({ source: "both", deviceId: "usb-microphone" })
    pages[0].start()

    windows[0].die()

    expect(windows).toHaveLength(2)
    expect(windows[0].destroyed).toBe(true)
    expect(pages[0].closed).toBe(true)
    expect(windows[1].destroyed).toBe(false)
    expect(windows[1].page).toBe(pages[1])
    expect(pages[1].commands).toEqual([{ type: "start", source: "both", deviceId: "usb-microphone" }])
    expect(said.at(-1)).toEqual({ status: "restarting", reason: "renderer_gone" })
    expect(manager.state()).toMatchObject({ stage: "restarting", restarts: 1 })
  })

  // The new page counts from nothing. The shell's clock goes on from the end of the last frame it took, on either channel.
  it("has its frames carried on from the shell's own count of what it had heard, so that no index goes back", () => {
    const { manager, running, latest, heard } = setup()
    const { window, page } = running()
    page.frame(MICROPHONE, 0)
    page.frame(SYSTEM, 0)
    page.frame(MICROPHONE, FRAME)

    window.die()
    latest().page.frame(MICROPHONE, 0)
    latest().page.start()
    expect(manager.state().stage).toBe("running")
    latest().page.frame(MICROPHONE, 0)
    latest().page.frame(SYSTEM, 0)
    latest().page.frame(MICROPHONE, FRAME)

    expect(heard()).toEqual(["0@0", "1@0", "0@320", "0@640", "1@640", "0@960"])
    // The microphone goes on where it ended. The other channel had ended a frame earlier, and the break shows there.
    expect(manager.state()).toEqual({
      stage: "running",
      microphone: { frames: 4, lastSample: 4 * FRAME - 1, gaps: 0 },
      system: { frames: 2, lastSample: 3 * FRAME - 1, gaps: 1 },
      restarts: 1
    })
  })

  it("leaves a gap where the new page's own clock had run on before its first frame", () => {
    const { manager, running, latest, heard } = setup()
    const { window, page } = running()
    page.frame(MICROPHONE, 100)

    window.die()
    latest().page.start()
    latest().page.frame(MICROPHONE, 480)

    expect(heard()).toEqual(["0@100", `0@${100 + FRAME + 480}`])
    expect(manager.state().microphone).toEqual({ frames: 2, lastSample: 100 + FRAME + 480 + FRAME - 1, gaps: 1 })
  })

  it("is made again as well when its page did not load", () => {
    const { manager, windows, said } = setup()
    manager.start({ source: "microphone", deviceId: "" })

    windows[0].die("load_failed")

    expect(windows).toHaveLength(2)
    expect(said.at(-1)).toEqual({ status: "restarting", reason: "load_failed" })
  })

  it("is heard no more: what was still on its way from it is dropped, and its dying again changes nothing", () => {
    const { running, windows, pages, heard, statuses } = setup()
    const { window, page } = running()
    window.die()

    page.frame(MICROPHONE, 0)
    page.say({ status: "started" })
    window.die()

    expect(heard()).toEqual([])
    expect(statuses()).toEqual(["starting", "opened", "started", "restarting"])
    expect(windows).toHaveLength(2)
    expect(pages).toHaveLength(2)
  })

  it("is not made again once the capture is stopped while the new window starts: that one is destroyed and nothing follows", () => {
    const { manager, running, windows, latest, frames, said } = setup()
    running().window.die()
    const restarted = latest()
    expect(manager.state().stage).toBe("restarting")

    manager.stop()
    restarted.page.start()
    restarted.page.frame(MICROPHONE, 0)
    restarted.window.die()

    expect(restarted.window.destroyed).toBe(true)
    expect(restarted.page.closed).toBe(true)
    expect(windows).toHaveLength(2)
    expect(frames).toEqual([])
    expect(said.slice(-2)).toEqual([
      { status: "restarting", reason: "renderer_gone" },
      { status: "stopped", reason: "asked" }
    ])
    expect(manager.state()).toMatchObject({ stage: "idle", restarts: 1 })
  })

  it("ends the capture when the new window's page can open no source", () => {
    const { manager, running, latest, said } = setup()
    running().window.die()

    latest().page.say({ status: "failed", source: "microphone", code: "not_found", reopening: false })
    latest().page.say({ status: "stopped" })

    expect(said.slice(-2)).toEqual([
      { status: "failed", source: "microphone", code: "not_found", reopening: false },
      { status: "stopped", reason: "no_source" }
    ])
    expect(latest().window.destroyed).toBe(true)
    expect(manager.state()).toMatchObject({ stage: "idle", restarts: 1 })
  })

  // A page knows its own window alone, where every source is opened for the first time.
  it("has it said that a source the new window's page cannot open had run, when a frame of it was passed on before", () => {
    const { manager, latest, said } = setup()
    manager.start({ source: "both", deviceId: "" })
    latest().page.say({ status: "opened", source: "system" })
    latest().page.start()
    latest().page.frame(SYSTEM, 0)
    latest().window.die()

    latest().page.say({ status: "failed", source: "system", code: "denied", reopening: false })
    latest().page.say({ status: "failed", source: "microphone", code: "denied", reopening: false })

    expect(said.slice(-2)).toEqual([
      { status: "failed", source: "system", code: "denied", reopening: true },
      { status: "failed", source: "microphone", code: "denied", reopening: false }
    ])
  })

  it("has a source that ran in the capture before opened for the first time in the next one", () => {
    const { manager, latest, said } = setup()
    manager.start({ source: "system", deviceId: "" })
    latest().page.say({ status: "opened", source: "system" })
    latest().page.say({ status: "started" })
    latest().page.frame(SYSTEM, 0)
    manager.stop()
    manager.start({ source: "system", deviceId: "" })

    latest().page.say({ status: "failed", source: "system", code: "denied", reopening: false })

    expect(said.at(-1)).toEqual({ status: "failed", source: "system", code: "denied", reopening: false })
  })
})

describe("a capture window that stops answering", () => {
  it("is made again when it has said nothing for 5 seconds after its capture began to run", () => {
    const { manager, running, windows, said, pass } = setup()
    const { window } = running()

    pass(4_999)
    expect(windows).toHaveLength(1)
    pass(1)

    expect(windows).toHaveLength(2)
    expect(window.destroyed).toBe(true)
    expect(said.at(-1)).toEqual({ status: "restarting", reason: "not_answering" })
    expect(manager.state()).toMatchObject({ stage: "restarting", restarts: 1 })
  })

  // It is looked at every 5 seconds: a frame in the last moment before a look is an answer at that look.
  it("is left alone while frames come, and made again at the first look that finds none since the look before", () => {
    const { running, windows, pass } = setup()
    const { page } = running()

    pass(4_999)
    page.frame(MICROPHONE, 0)
    pass(1)
    expect(windows).toHaveLength(1)
    pass(4_999)
    expect(windows).toHaveLength(1)
    pass(1)

    expect(windows).toHaveLength(2)
  })

  it("is answering when it says something of a source, as when it sends a frame", () => {
    const { running, windows, pass } = setup()
    const { page } = running()

    pass(5_000 - 1)
    page.say({ status: "silent", source: "microphone" })
    pass(1)

    expect(windows).toHaveLength(1)
  })

  // Opening a source can wait on the user, who is asked by macOS the first time: a page that has not started is waited for.
  it("is not made again before its page has said that the capture runs, however long that takes", () => {
    const { manager, windows, pass } = setup()
    manager.start({ source: "microphone", deviceId: "" })

    pass(10 * 60_000)

    expect(windows).toHaveLength(1)
    expect(manager.state().stage).toBe("starting")
  })

  // Nothing tells such a page from one that waits on the user, so it is left as it is, and said to be waited for.
  it("is said to be waited for, each source it was asked for, when it does not run 10 seconds after it was asked to start", () => {
    const { manager, windows, said, pass } = setup()
    manager.start({ source: "both", deviceId: "" })

    pass(9_999)
    expect(said).toEqual([{ status: "starting" }])
    pass(1)

    expect(said).toEqual([{ status: "starting" }, { status: "waiting", source: "microphone" }, { status: "waiting", source: "system" }])
    expect(windows).toHaveLength(1)
    expect(windows[0].destroyed).toBe(false)
    expect(manager.state().stage).toBe("starting")
    pass(10 * 60_000)
    expect(said).toHaveLength(3)
  })

  it("is said to be waited for only for what it was asked for, and in the window that takes its place as well", () => {
    const { running, latest, said, pass } = setup()
    running().window.die()
    pass(9_999)
    expect(said.at(-1)).toEqual({ status: "restarting", reason: "renderer_gone" })
    pass(1)

    expect(said.slice(-2)).toEqual([
      { status: "restarting", reason: "renderer_gone" },
      { status: "waiting", source: "microphone" }
    ])
    // Once it runs it is timed as any capture that runs, and from that moment.
    latest().page.start()
    pass(4_999)
    expect(said.at(-1)).toEqual({ status: "started" })
  })

  // Of a source it still waits for a page says so itself, and why one failed.
  it("is not spoken for where it has said itself that a source failed or is waited for", () => {
    const { manager, latest, said, pass } = setup()
    manager.start({ source: "both", deviceId: "" })
    latest().page.say({ status: "waiting", source: "microphone" })
    latest().page.say({ status: "failed", source: "system", code: "denied", reopening: false })
    const before = said.length

    pass(10 * 60_000)

    expect(said).toHaveLength(before)
  })

  // A page whose audio thread is slow to open, or never opens, has opened its sources and hears nothing of them.
  it("is spoken for where a source it opened does not come to run, which is taken back once the capture runs", () => {
    const { manager, latest, said, pass } = setup()
    manager.start({ source: "both", deviceId: "" })
    latest().page.say({ status: "waiting", source: "microphone" })
    latest().page.say({ status: "opened", source: "system" })

    pass(10_000)
    expect(said.at(-1)).toEqual({ status: "waiting", source: "system" })
    expect(said.filter(({ status }) => status === "waiting")).toHaveLength(2)

    // The source is said to have opened once more, which is what takes back that it is waited for.
    latest().page.say({ status: "started" })
    expect(said.slice(-2)).toEqual([{ status: "started" }, { status: "opened", source: "system" }])
  })

  it("is spoken for where a source opened after the page had said that it is waited for", () => {
    const { manager, latest, said, pass } = setup()
    manager.start({ source: "microphone", deviceId: "" })
    latest().page.say({ status: "waiting", source: "microphone" })
    latest().page.say({ status: "opened", source: "microphone" })

    pass(10_000)

    expect(said.at(-1)).toEqual({ status: "waiting", source: "microphone" })
  })

  it("is not spoken for once its capture runs", () => {
    const { running, statuses, pass } = setup()
    const { page } = running()
    pass(4_999)
    page.frame(MICROPHONE, 0)
    pass(5_000)
    page.frame(MICROPHONE, FRAME)

    pass(1)

    expect(statuses()).toEqual(["starting", "opened", "started"])
  })

  it("is looked at no more once the capture is stopped", () => {
    const { manager, running, windows, statuses, pass } = setup()
    running()
    manager.stop()

    pass(60_000)

    expect(windows).toHaveLength(1)
    expect(statuses().at(-1)).toBe("stopped")
  })

  it("is timed afresh in the window that takes its place", () => {
    const { running, windows, latest, pass } = setup()
    running()
    pass(5_000)
    expect(windows).toHaveLength(2)

    pass(60_000)
    expect(windows).toHaveLength(2)
    latest().page.start()
    pass(4_999)
    expect(windows).toHaveLength(2)
    pass(1)

    expect(windows).toHaveLength(3)
  })
})

describe("a capture window that keeps having to be made again", () => {
  it("is made again four times in a row, and the fifth time the capture ends instead", () => {
    const { manager, windows, latest, said, logged } = setup()
    manager.start({ source: "microphone", deviceId: "" })

    for (let died = 1; died <= 4; died++) {
      latest().window.die()
      expect(windows).toHaveLength(died + 1)
    }
    latest().window.die()

    expect(windows).toHaveLength(5)
    expect(windows.every((window) => window.destroyed)).toBe(true)
    expect(said.slice(-2)).toEqual([
      { status: "restarting", reason: "renderer_gone" },
      { status: "stopped", reason: "window_failed" }
    ])
    expect(manager.state()).toMatchObject({ stage: "idle", restarts: 4 })
    expect(logged.filter((line) => line.startsWith("error"))).toEqual([
      'error [capture] the window kept failing {"reason":"renderer_gone","restarts":4}'
    ])
  })

  it("has its earlier restarts forgotten a minute after the last one, and not a moment before", () => {
    const { manager, windows, latest, statuses, pass } = setup()
    manager.start({ source: "microphone", deviceId: "" })
    for (let died = 1; died <= 4; died++) latest().window.die()

    pass(59_999)
    latest().window.die()
    expect(statuses().at(-1)).toBe("stopped")
    expect(windows).toHaveLength(5)

    manager.start({ source: "microphone", deviceId: "" })
    for (let died = 1; died <= 4; died++) latest().window.die()
    pass(60_000)
    for (let died = 1; died <= 4; died++) latest().window.die()

    expect(statuses().at(-1)).toBe("restarting")
    expect(windows).toHaveLength(6 + 8)
    latest().window.die()
    expect(statuses().at(-1)).toBe("stopped")
  })

  it("starts from nothing in the next capture: restarts of a capture that ended count for none after it", () => {
    const { manager, windows, latest, statuses } = setup()
    manager.start({ source: "microphone", deviceId: "" })
    for (let died = 1; died <= 4; died++) latest().window.die()
    manager.stop()

    manager.start({ source: "microphone", deviceId: "" })
    for (let died = 1; died <= 4; died++) latest().window.die()

    expect(statuses().at(-1)).toBe("restarting")
    expect(windows).toHaveLength(10)
    expect(manager.state().restarts).toBe(4)
  })
})

describe("what the capture manager logs", () => {
  it("is each thing it says, by its code, and the counts of a capture when it ends: nothing of the audio", () => {
    const { manager, running, latest, logged } = setup()
    const { window, page } = running()
    page.frame(MICROPHONE, 0)
    page.say({ status: "failed", source: "system", code: "no_audio", reopening: true })
    window.die()
    latest().page.start()
    latest().page.frame(MICROPHONE, 0)
    manager.stop()

    expect(logged).toEqual([
      "info [capture] starting undefined",
      'info [capture] opened {"source":"microphone"}',
      "info [capture] started undefined",
      'warn [capture] failed {"source":"system","code":"no_audio","reopening":true}',
      'warn [capture] restarting {"reason":"renderer_gone"}',
      'info [capture] opened {"source":"microphone"}',
      "info [capture] started undefined",
      'info [capture] counts {"microphoneFrames":2,"microphoneGaps":0,"systemFrames":0,"systemGaps":0,"restarts":1,"dropped":0}',
      'info [capture] stopped {"reason":"asked"}'
    ])
  })
})
