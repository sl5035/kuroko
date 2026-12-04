import { afterEach, describe, expect, it, vi } from "vitest"
import { DISCARD_PROMPT_MS, DiscardPrompt } from "../src/renderer/lib/discard"

afterEach(() => vi.useRealTimers())

function prompt() {
  const states: boolean[] = []
  return { prompt: new DiscardPrompt((asking) => states.push(asking)), states }
}

describe("the discard prompt", () => {
  it("asks, then goes back to normal after 5 seconds if nothing is chosen", () => {
    vi.useFakeTimers()
    const { prompt: discard, states } = prompt()
    discard.ask()
    expect(states).toEqual([true])
    vi.advanceTimersByTime(DISCARD_PROMPT_MS - 1)
    expect(states).toEqual([true])
    vi.advanceTimersByTime(1)
    expect(states).toEqual([true, false])
    expect(DISCARD_PROMPT_MS).toBe(5_000)
  })

  it("closes at once on Keep, and its timer never fires later", () => {
    vi.useFakeTimers()
    const { prompt: discard, states } = prompt()
    discard.ask()
    discard.close()
    vi.advanceTimersByTime(DISCARD_PROMPT_MS * 2)
    expect(states).toEqual([true, false])
  })

  it("gives a fresh 5 seconds when asked again", () => {
    vi.useFakeTimers()
    const { prompt: discard, states } = prompt()
    discard.ask()
    vi.advanceTimersByTime(4_000)
    discard.ask()
    vi.advanceTimersByTime(4_000)
    expect(states).toEqual([true, true])
    vi.advanceTimersByTime(1_000)
    expect(states).toEqual([true, true, false])
  })
})
