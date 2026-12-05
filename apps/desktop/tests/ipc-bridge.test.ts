import { beforeAll, describe, expect, it, vi } from "vitest"
import type { RendererApi } from "../src/shared/ipc"

// The preload exposes `window.api`; these stand-ins capture it and record what reaches the main process.
const bridge = vi.hoisted(() => ({
  api: null as unknown,
  sent: [] as unknown[][],
  invoked: [] as unknown[][],
  /** What the preload listens for from the main process, by channel. */
  listeners: new Map<string, (event: unknown, payload?: unknown) => void>(),
  /** What the main process answers the next request with. */
  answer: undefined as unknown
}))
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => (bridge.api = api) },
  ipcRenderer: {
    send: (...args: unknown[]) => bridge.sent.push(args),
    invoke: async (...args: unknown[]) => {
      bridge.invoked.push(args)
      return bridge.answer
    },
    on: (channel: string, listener: (event: unknown, payload?: unknown) => void) => void bridge.listeners.set(channel, listener),
    removeListener: () => {}
  }
}))

let api: RendererApi
beforeAll(async () => {
  await import("../src/preload")
  api = bridge.api as RendererApi
})

describe("one-way messages from a window", () => {
  it("reach the main process on the drag channel", () => {
    api.send("windows:drag", { phase: "move", dx: 3, dy: 4 })
    expect(bridge.sent.at(-1)).toEqual(["windows:drag", { phase: "move", dx: 3, dy: 4 }])
  })

  it("are refused on any other channel", () => {
    const before = bridge.sent.length
    const send = api.send as (channel: string, payload: unknown) => void
    expect(() => send("meeting:start", { keep: true })).toThrow("Unknown IPC channel")
    expect(bridge.sent.length).toBe(before)
  })
})

describe("a window's call to the core", () => {
  it("reaches the main process on the core:call channel, with the method and its params, and resolves to the answer", async () => {
    bridge.answer = { ok: true, result: { status: "ok" } }

    expect(await api.core.call("health", {})).toEqual({ ok: true, result: { status: "ok" } })

    expect(bridge.invoked.at(-1)).toEqual(["core:call", "health", {}])
  })

  // The core has no channel but the listed ones: nothing a window names becomes a channel of its own.
  it("has no other way in: a request on a channel the contract does not list is refused", async () => {
    const before = bridge.invoked.length
    const invoke = api.invoke as (channel: string, ...args: unknown[]) => Promise<unknown>

    await expect(invoke("core:shutdown")).rejects.toThrow("Unknown IPC channel")
    await expect(invoke("shutdown", {})).rejects.toThrow("Unknown IPC channel")

    expect(bridge.invoked.length).toBe(before)
  })
})

describe("what the core tells a window", () => {
  it("is heard on the two channels the contract lists for it, and on no other", () => {
    const listened = vi.fn()
    expect(api.on("core:event", listened)).toBeTypeOf("function")
    expect(api.on("core:state", listened)).toBeTypeOf("function")

    const on = api.on as (channel: string, listener: () => void) => unknown
    expect(() => on("core.status", listened)).toThrow("Unknown IPC event")
    expect(() => on("core:call", listened)).toThrow("Unknown IPC event")
  })
})

describe("the port the shell sends the capture window", () => {
  // A port cannot cross the bridge as a value. The capture page takes it from a message posted into its own window.
  it("is posted into the page's own window, with the message the capture page waits for", () => {
    const posted: unknown[][] = []
    vi.stubGlobal("window", { postMessage: (...args: unknown[]) => void posted.push(args) })
    const port = { name: "the page's end of the channel" }

    bridge.listeners.get("capture:port")?.({ ports: [port] })

    expect(posted).toEqual([["kuroko:capture-port", "*", [port]]])
    vi.unstubAllGlobals()
  })

  it("comes on a channel no page can listen on or send to", async () => {
    const on = api.on as (channel: string, listener: () => void) => unknown
    const send = api.send as (channel: string, payload: unknown) => void
    const invoke = api.invoke as (channel: string, ...args: unknown[]) => Promise<unknown>
    expect(() => on("capture:port", () => {})).toThrow("Unknown IPC event")
    expect(() => send("capture:port", undefined)).toThrow("Unknown IPC channel")
    await expect(invoke("capture:port")).rejects.toThrow("Unknown IPC channel")
  })
})
