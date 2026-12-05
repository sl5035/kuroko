import { describe, expect, it } from "vitest"
import { captureMessage } from "../src/main/capture/messages"

const SAMPLES = new Int16Array([1, -2, 3])

describe("what a capture page posted", () => {
  it("is read as a frame when it has a channel, a place on the clock and samples", () => {
    expect(captureMessage({ channel: 0, firstSample: 0, samples: SAMPLES })).toEqual({ channel: 0, firstSample: 0, samples: SAMPLES })
    const system = captureMessage({ channel: 1, firstSample: Number.MAX_SAFE_INTEGER, samples: SAMPLES })
    expect(system).toEqual({ channel: 1, firstSample: Number.MAX_SAFE_INTEGER, samples: SAMPLES })
    // The samples are handed on as they came, not copied.
    expect(system && "samples" in system && system.samples).toBe(SAMPLES)
  })

  it.each([
    { status: "opened", source: "microphone" },
    { status: "opened", source: "system" },
    { status: "failed", source: "microphone", code: "denied", reopening: false },
    { status: "failed", source: "system", code: "not_found", reopening: false },
    { status: "failed", source: "system", code: "unreadable", reopening: true },
    { status: "failed", source: "system", code: "no_audio", reopening: false },
    { status: "failed", source: "microphone", code: "failed", reopening: true },
    { status: "started" },
    { status: "swapped", source: "microphone", fellBack: false },
    { status: "swapped", source: "microphone", fellBack: true },
    { status: "waiting", source: "microphone" },
    { status: "waiting", source: "system" },
    { status: "silent", source: "system" },
    { status: "heard", source: "microphone" },
    { status: "stopped" }
  ])("is read as the status %j", (status) => {
    expect(captureMessage(status)).toEqual(status)
  })

  // A status is logged, and told to windows: nothing a page added to one, such as a device's name, goes with it.
  it("is read as the status alone: whatever else it holds is left behind", () => {
    const label = "MacBook Pro Microphone (Built-in)"
    expect(captureMessage({ status: "opened", source: "microphone", label })).toEqual({ status: "opened", source: "microphone" })
    expect(captureMessage({ status: "started", label })).toEqual({ status: "started" })
    expect(captureMessage({ status: "failed", source: "system", code: "denied", reopening: true, message: label })).toEqual({
      status: "failed",
      source: "system",
      code: "denied",
      reopening: true
    })
    expect(captureMessage({ status: "swapped", source: "microphone", fellBack: true, to: label })).toEqual({
      status: "swapped",
      source: "microphone",
      fellBack: true
    })
    expect(captureMessage({ channel: 0, firstSample: 0, samples: SAMPLES, label })).toEqual({
      channel: 0,
      firstSample: 0,
      samples: SAMPLES
    })
  })

  it.each([
    ["nothing", null],
    ["nothing at all", undefined],
    ["text", "started"],
    ["a number", 7],
    ["an empty object", {}],
    ["a list", [{ status: "started" }]],
    ["a status it does not know", { status: "exploded" }],
    ["a status that is no text", { status: 1 }],
    ["a status of a source that names none", { status: "opened" }],
    ["a status of a source it does not know", { status: "opened", source: "camera" }],
    ["a failure with no code", { status: "failed", source: "microphone", reopening: false }],
    ["a failure with a code it does not know", { status: "failed", source: "microphone", code: "Planted text.", reopening: false }],
    ["a failure that does not say whether the source was open", { status: "failed", source: "system", code: "denied" }],
    ["a failure that says it in words", { status: "failed", source: "system", code: "denied", reopening: "yes" }],
    ["a swap that does not say whether it fell back", { status: "swapped", source: "microphone" }],
    ["a swap that says it in words", { status: "swapped", source: "microphone", fellBack: "yes" }],
    ["a frame of a third channel", { channel: 2, firstSample: 0, samples: SAMPLES }],
    ["a frame whose channel is text", { channel: "0", firstSample: 0, samples: SAMPLES }],
    ["a frame with no place", { channel: 0, samples: SAMPLES }],
    ["a frame placed before the clock began", { channel: 0, firstSample: -1, samples: SAMPLES }],
    ["a frame placed between two samples", { channel: 0, firstSample: 0.5, samples: SAMPLES }],
    ["a frame placed beyond what a number holds exactly", { channel: 0, firstSample: Number.MAX_SAFE_INTEGER + 1, samples: SAMPLES }],
    ["a frame placed nowhere", { channel: 0, firstSample: Number.NaN, samples: SAMPLES }],
    ["a frame whose place is text", { channel: 0, firstSample: "0", samples: SAMPLES }],
    ["a frame with no samples", { channel: 0, firstSample: 0 }],
    ["a frame with none in it", { channel: 0, firstSample: 0, samples: new Int16Array(0) }],
    ["a frame whose samples are a plain list", { channel: 0, firstSample: 0, samples: [1, 2, 3] }],
    ["a frame whose samples are of another size", { channel: 0, firstSample: 0, samples: new Float32Array(3) }],
    ["a frame whose buffer did not come along", { channel: 0, firstSample: 0, samples: null }]
  ])("is nothing when it is %s", (_what, data) => {
    expect(captureMessage(data)).toBeNull()
  })
})
