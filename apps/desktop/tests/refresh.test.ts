import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { refreshWhileVisible } from "../src/renderer/lib/refresh"

const EVERY_MS = 5_000

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

/** A page that is in sight or not as the test says, and tells whoever listens when that changes. */
function page(visibilityState: "visible" | "hidden" = "visible") {
  const listeners = new Set<() => void>()
  const made = {
    visibilityState,
    addEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.add(listener),
    removeEventListener: (_type: "visibilitychange", listener: () => void) => void listeners.delete(listener),
    become(next: "visible" | "hidden"): void {
      made.visibilityState = next
      for (const listener of listeners) listener()
    },
    listeners
  }
  return made
}

describe("what a window shows of something that changes", () => {
  it("is asked for again at each interval while the window is in sight, and not sooner", () => {
    const refresh = vi.fn()
    refreshWhileVisible(page(), refresh, EVERY_MS)

    vi.advanceTimersByTime(EVERY_MS - 1)
    expect(refresh).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(refresh).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(3 * EVERY_MS)
    expect(refresh).toHaveBeenCalledTimes(4)
  })

  it("is not asked for while the window is out of sight", () => {
    const refresh = vi.fn()
    const shown = page()
    refreshWhileVisible(shown, refresh, EVERY_MS)

    shown.become("hidden")
    vi.advanceTimersByTime(10 * EVERY_MS)

    expect(refresh).not.toHaveBeenCalled()
  })

  it("is asked for at once when the window comes back into sight, and at each interval from then", () => {
    const refresh = vi.fn()
    const shown = page()
    refreshWhileVisible(shown, refresh, EVERY_MS)
    shown.become("hidden")
    vi.advanceTimersByTime(3 * EVERY_MS + 1_234)

    shown.become("visible")
    expect(refresh).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(EVERY_MS - 1)
    expect(refresh).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it("is not asked for by a window that starts out of sight, until it is seen", () => {
    const refresh = vi.fn()
    const shown = page("hidden")
    refreshWhileVisible(shown, refresh, EVERY_MS)

    vi.advanceTimersByTime(2 * EVERY_MS)
    expect(refresh).not.toHaveBeenCalled()

    shown.become("visible")
    expect(refresh).toHaveBeenCalledOnce()
  })

  it("is no longer asked for once stopped: no timer is left and the page is not listened to", () => {
    const refresh = vi.fn()
    const shown = page()
    const stop = refreshWhileVisible(shown, refresh, EVERY_MS)

    stop()
    vi.advanceTimersByTime(2 * EVERY_MS)
    shown.become("hidden")
    shown.become("visible")
    vi.advanceTimersByTime(2 * EVERY_MS)

    expect(refresh).not.toHaveBeenCalled()
    expect(shown.listeners.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  // Each time it comes into sight a new timer starts, so the one before must have gone.
  it("keeps one timer, however often the window goes out of sight and comes back", () => {
    const refresh = vi.fn()
    const shown = page()
    refreshWhileVisible(shown, refresh, EVERY_MS)

    for (let i = 0; i < 3; i++) {
      shown.become("hidden")
      shown.become("visible")
    }

    expect(vi.getTimerCount()).toBe(1)
  })
})
