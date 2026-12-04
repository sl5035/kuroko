import { beforeAll, describe, expect, it, vi } from "vitest"
import type { RendererApi } from "../src/shared/ipc"

// The preload exposes `window.api`; these stand-ins capture it and record what reaches the main process.
const bridge = vi.hoisted(() => ({ api: null as unknown, sent: [] as unknown[][] }))
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: (_name: string, api: unknown) => (bridge.api = api) },
  ipcRenderer: {
    send: (...args: unknown[]) => bridge.sent.push(args),
    invoke: async () => undefined,
    on: () => {},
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
    expect(() => send("session:start", undefined)).toThrow("Unknown IPC channel")
    expect(bridge.sent.length).toBe(before)
  })
})
