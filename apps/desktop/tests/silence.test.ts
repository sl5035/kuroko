import { describe, expect, it } from "vitest"
import { MicWatchdog } from "../src/renderer/lib/silence"

const BUFFER_MS = 256
const silence = () => new Float32Array(4096)
/** A live mic in a quiet room: faint noise, well above digital silence. */
const quietRoom = () => new Float32Array(4096).map((_, i) => (i % 2 ? 1 : -1) * 0.001)

function watch() {
  const calls: string[] = []
  const watchdog = new MicWatchdog({
    reopen: () => calls.push("reopen"),
    dead: () => calls.push("dead"),
    recovered: () => calls.push("recovered")
  })
  const feed = (samples: () => Float32Array, ms: number) => {
    for (let t = 0; t < ms; t += BUFFER_MS) watchdog.feed(samples(), BUFFER_MS)
  }
  return { calls, feed }
}

describe("dead-mic watchdog", () => {
  it("reopens a mic that sends only digital silence for 2 s, then says so if it stays silent", () => {
    const { calls, feed } = watch()
    feed(silence, 1_700)
    expect(calls).toEqual([])
    feed(silence, 400)
    expect(calls).toEqual(["reopen"])
    feed(silence, 2_100)
    expect(calls).toEqual(["reopen", "dead"])
    feed(silence, 10_000)
    expect(calls).toEqual(["reopen", "dead"])
  })

  it("never treats a quiet but working mic as dead", () => {
    const { calls, feed } = watch()
    feed(quietRoom, 60_000)
    expect(calls).toEqual([])
  })

  it("clears its notice once sound comes back, and starts over", () => {
    const { calls, feed } = watch()
    feed(silence, 4_400)
    feed(quietRoom, 300)
    expect(calls).toEqual(["reopen", "dead", "recovered"])
    feed(silence, 2_100)
    expect(calls).toEqual(["reopen", "dead", "recovered", "reopen"])
  })

  it("starts over without a notice when sound comes back after the reopen", () => {
    const { calls, feed } = watch()
    feed(silence, 2_100)
    feed(quietRoom, 300)
    feed(silence, 2_100)
    expect(calls).toEqual(["reopen", "reopen"])
  })
})
