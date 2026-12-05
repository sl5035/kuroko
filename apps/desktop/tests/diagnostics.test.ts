import { describe, expect, it } from "vitest"
import { captureStageInWords, channelCountsInWords, coreStateInWords, counted, uptimeInWords } from "../src/renderer/lib/diagnostics"
import type { CoreState, CoreStateReason } from "../src/shared/types"

const SECOND = 1_000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

describe("uptime in words", () => {
  it.each([
    [0, "0 seconds"],
    [999, "0 seconds"],
    [1 * SECOND, "1 second"],
    [42 * SECOND + 500, "42 seconds"],
    [59 * SECOND + 999, "59 seconds"]
  ])("is whole seconds under a minute: %i ms is %s", (uptimeMs, words) => {
    expect(uptimeInWords(uptimeMs)).toBe(words)
  })

  it.each([
    [1 * MINUTE, "1 minute"],
    [1 * MINUTE + 59 * SECOND, "1 minute"],
    [5 * MINUTE + 12 * SECOND, "5 minutes"],
    [59 * MINUTE + 59 * SECOND, "59 minutes"]
  ])("is whole minutes under an hour, with no seconds: %i ms is %s", (uptimeMs, words) => {
    expect(uptimeInWords(uptimeMs)).toBe(words)
  })

  it.each([
    [1 * HOUR, "1 hour"],
    [1 * HOUR + 59 * SECOND, "1 hour"],
    [1 * HOUR + 1 * MINUTE, "1 hour 1 minute"],
    [2 * HOUR + 5 * MINUTE + 30 * SECOND, "2 hours 5 minutes"],
    [23 * HOUR + 59 * MINUTE, "23 hours 59 minutes"]
  ])("is hours with the minutes left over under a day: %i ms is %s", (uptimeMs, words) => {
    expect(uptimeInWords(uptimeMs)).toBe(words)
  })

  it.each([
    [1 * DAY, "1 day"],
    [1 * DAY + 59 * MINUTE, "1 day"],
    [1 * DAY + 1 * HOUR, "1 day 1 hour"],
    [3 * DAY + 4 * HOUR + 50 * MINUTE, "3 days 4 hours"],
    [400 * DAY, "400 days"]
  ])("is days with the hours left over from then on, with no minutes: %i ms is %s", (uptimeMs, words) => {
    expect(uptimeInWords(uptimeMs)).toBe(words)
  })

  // The protocol's schema takes any number for it.
  it("is no time at all for a number below zero", () => {
    expect(uptimeInWords(-5 * SECOND)).toBe("0 seconds")
  })
})

describe("the core's state in words", () => {
  it("is starting, with nothing to add", () => {
    expect(coreStateInWords({ state: "starting", reason: "start_requested" })).toEqual({ title: "Starting…", detail: null })
    expect(coreStateInWords({ state: "starting", reason: "restart_due" })).toEqual({ title: "Starting…", detail: null })
  })

  it("is running, with nothing to add", () => {
    expect(coreStateInWords({ state: "ready", reason: "connected" })).toEqual({ title: "Running", detail: null })
  })

  it.each<[CoreStateReason, string]>([
    ["process_exited", "The core stopped unexpectedly. Kuroko is starting it again."],
    ["start_timed_out", "The core took too long to start. Kuroko stopped it and is starting it again."],
    ["spawn_failed", "The core could not be started. Kuroko is trying again."]
  ])("is restarting, with the reason: %s", (reason, detail) => {
    expect(coreStateInWords({ state: "restarting", reason })).toEqual({ title: "Restarting", detail })
  })

  // A restart comes with one of the three reasons above. Anything else is given no cause it may not have had.
  it.each<[CoreStateReason | null]>([[null], ["connected"]])("is restarting with no cause claimed for the reason %s", (reason) => {
    expect(coreStateInWords({ state: "restarting", reason })).toEqual({ title: "Restarting", detail: "Kuroko is starting the core again." })
  })

  it("is stopped after failing repeatedly, with what to do: the logs, then Kuroko started again", () => {
    const { title, detail } = coreStateInWords({ state: "failed", reason: "too_many_exits" })
    expect(title).toBe("Stopped")
    expect(detail).toBe(
      "The core kept stopping, so Kuroko no longer starts it again. Open the logs to see why, then quit Kuroko and start it again."
    )
  })

  it.each<[CoreStateReason | null]>([["stop_requested"], [null]])("is stopped with what to do: Kuroko started again (%s)", (reason) => {
    expect(coreStateInWords({ state: "stopped", reason })).toEqual({
      title: "Stopped",
      detail: "Kuroko has stopped the core. Quit Kuroko and start it again to bring the core back."
    })
  })

  it("has words for every state, and says what to do in every state the core does not leave by itself", () => {
    const states: CoreState[] = ["starting", "ready", "restarting", "failed", "stopped"]
    for (const state of states) expect(coreStateInWords({ state, reason: null }).title).not.toBe("")
    for (const state of ["failed", "stopped"] as const) expect(coreStateInWords({ state, reason: null }).detail).toMatch(/start it again/)
  })
})

describe("the audio capture in words", () => {
  it("says where a capture that is under way stands", () => {
    expect(captureStageInWords("starting")).toBe("Starting…")
    expect(captureStageInWords("running")).toBe("Running")
    expect(captureStageInWords("restarting")).toBe("Restarting")
  })

  it("says of a channel how many frames it has passed on, up to which sample, and with how many gaps", () => {
    expect(channelCountsInWords({ frames: 1, lastSample: 319, gaps: 0 })).toBe("Frames 1, last sample 319, gaps 0")
    expect(channelCountsInWords({ frames: 180_000, lastSample: 57_601_279, gaps: 2 })).toBe(
      "Frames 180,000, last sample 57,601,279, gaps 2"
    )
  })

  // The channel of a source that is not listened to, or has not opened yet.
  it("says of a channel that has passed on nothing that there are no frames yet", () => {
    expect(channelCountsInWords({ frames: 0, lastSample: null, gaps: 0 })).toBe("No frames yet")
  })
})

describe("a count as a person reads it", () => {
  it("has its thousands set apart, and nothing added to a count below a thousand", () => {
    expect([0, 7, 999, 1_000, 4_096, 57_601_279].map(counted)).toEqual(["0", "7", "999", "1,000", "4,096", "57,601,279"])
  })
})
