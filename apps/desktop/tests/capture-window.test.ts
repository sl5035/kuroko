import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"

// Electron's message channel, reduced to two ports that record what was done to them.
const fake = vi.hoisted(() => {
  class FakePort {
    readonly posted: unknown[] = []
    started = false
    closed = false
    private listener: (event: { data: unknown }) => void = () => {}
    postMessage(message: unknown): void {
      this.posted.push(message)
    }
    on(_event: "message", listener: (event: { data: unknown }) => void): this {
      this.listener = listener
      return this
    }
    start(): void {
      this.started = true
    }
    close(): void {
      this.closed = true
    }
    /** A message arrives from the other end. */
    receive(data: unknown): void {
      this.listener({ data })
    }
  }
  class FakeChannel {
    readonly port1 = new FakePort()
    readonly port2 = new FakePort()
  }
  return { FakeChannel, channels: [] as FakeChannel[] }
})
vi.mock("electron", () => ({
  MessageChannelMain: class extends fake.FakeChannel {
    constructor() {
      super()
      fake.channels.push(this)
    }
  }
}))

import { captureChannel, captureWindow } from "../src/main/capture/window"

/** A window as the window manager hands one over: its contents raise Electron's events and record what they are sent. */
function madeWindow() {
  const contents = Object.assign(new EventEmitter(), {
    posted: [] as unknown[][],
    postMessage: (...args: unknown[]) => void posted.push(args)
  })
  const posted = contents.posted
  const window = {
    webContents: contents,
    destroyed: 0,
    isDestroyed: () => window.destroyed > 0,
    destroy: () => void (window.destroyed += 1)
  }
  return { window, contents, capture: captureWindow(window as never) }
}

describe("the capture window, as the capture manager uses it", () => {
  // The page takes the port from a message posted into its window, which nobody hears before its script has run.
  it("hands the page its port once the page has loaded, and not before", () => {
    const { contents, capture } = madeWindow()
    const port = { name: "the page's end" }

    capture.deliver(port as never)
    expect(contents.posted).toEqual([])
    contents.emit("did-finish-load")

    expect(contents.posted).toEqual([["capture:port", null, [port]]])
    contents.emit("did-finish-load")
    expect(contents.posted).toHaveLength(1)
  })

  it("says that the window is gone when its process goes, however it went", () => {
    const { contents, capture } = madeWindow()
    const gone = vi.fn()
    capture.onGone(gone)

    contents.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 })
    contents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 })

    expect(gone.mock.calls).toEqual([["renderer_gone"], ["renderer_gone"]])
  })

  it("says that the window is gone when its page does not load, and nothing when a frame inside the page does not", () => {
    const { contents, capture } = madeWindow()
    const gone = vi.fn()
    capture.onGone(gone)

    contents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///app/out/renderer/inner.html", false)
    expect(gone).not.toHaveBeenCalled()
    contents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", "file:///app/out/renderer/capture.html", true)

    expect(gone.mock.calls).toEqual([["load_failed"]])
  })

  it("destroys the window, and leaves one that is destroyed already alone", () => {
    const { window, capture } = madeWindow()
    capture.destroy()
    capture.destroy()
    expect(window.destroyed).toBe(1)
  })
})

describe("the channel to a capture page", () => {
  it("has an end for the shell, which sends commands and hears what the page posts, and the other end for the page", () => {
    const { shell, page } = captureChannel()
    const [{ port1, port2 }] = fake.channels.slice(-1)
    expect(page).toBe(port2)

    shell.postMessage({ type: "start", source: "microphone", deviceId: "" })
    expect(port1.posted).toEqual([{ type: "start", source: "microphone", deviceId: "" }])
    expect(port2.posted).toEqual([])

    // A port keeps what it is sent until it is started, so nothing is lost before the shell listens.
    expect(port1.started).toBe(false)
    const heard = vi.fn()
    shell.onMessage(heard)
    expect(port1.started).toBe(true)
    port1.receive({ status: "started" })
    expect(heard.mock.calls).toEqual([[{ status: "started" }]])

    shell.close()
    expect(port1.closed).toBe(true)
    expect(port2.closed).toBe(false)
  })
})
