import { describe, expect, it, vi } from "vitest"
import { SwapGate } from "../src/renderer/lib/swap-gate"

function deferred() {
  let resolve = (): void => {}
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

describe("swapping one source at a time", () => {
  it("checks again after a swap when another request came in during it", async () => {
    const gate = new SwapGate()
    const opening = deferred()
    const recheck = vi.fn(async () => {})
    const first = gate.run(() => opening.promise, recheck)
    const second = vi.fn(async () => {})
    await gate.run(second, recheck)
    expect(gate.swapping).toBe(true)
    expect(second).not.toHaveBeenCalled()

    opening.resolve()
    await first
    expect(recheck).toHaveBeenCalledOnce()
    expect(gate.swapping).toBe(false)
  })

  it("doesn't check again when nothing came in meanwhile", async () => {
    const gate = new SwapGate()
    const recheck = vi.fn(async () => {})
    await gate.run(async () => {}, recheck)
    expect(recheck).not.toHaveBeenCalled()
  })

  it("checks again even when the swap failed", async () => {
    const gate = new SwapGate()
    const opening = deferred()
    const recheck = vi.fn(async () => {})
    const first = gate.run(() => opening.promise.then(() => Promise.reject(new Error("device gone"))), recheck)
    await gate.run(async () => {}, recheck)
    opening.resolve()
    await expect(first).rejects.toThrow("device gone")
    expect(recheck).toHaveBeenCalledOnce()
  })
})
