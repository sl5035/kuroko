import { describe, expect, it, vi } from "vitest"

const fake = vi.hoisted(() => ({
  /** What the Mac answers when it is asked for its screens: the ones it names, or a failure. */
  sources: (): Promise<unknown[]> => Promise.resolve([])
}))

vi.mock("electron", () => ({
  screen: { getPrimaryDisplay: () => ({ id: 7, scaleFactor: 2, size: { width: 1512, height: 982 } }) },
  desktopCapturer: { getSources: () => fake.sources() }
}))

import { captureScreen, ScreenCaptureError } from "../src/main/services/capture"

/** A picture as Electron hands one over, no larger than a model is sent: its JPEG is made-up bytes that name the quality asked for. */
function picture({ empty = false } = {}) {
  const toJPEG = vi.fn((quality: number) => Buffer.from(`a made-up JPEG at quality ${quality}`))
  return { isEmpty: () => empty, getSize: () => ({ width: 1280, height: 800 }), toJPEG }
}

/** What a capture failed with: nothing when it gave a picture. */
function failureOf(capture: Promise<unknown>): Promise<unknown> {
  return capture.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("a capture of the screen", () => {
  it("comes back as base64, from the picture's JPEG at quality 70", async () => {
    const thumbnail = picture()
    fake.sources = () => Promise.resolve([{ display_id: "7", thumbnail }])

    expect(await captureScreen()).toEqual({ base64: Buffer.from("a made-up JPEG at quality 70").toString("base64") })
    expect(thumbnail.toJPEG).toHaveBeenCalledExactlyOnceWith(70)
  })

  it("fails as sources_failed when the Mac could not be asked for its screens, and keeps what went wrong as its cause alone", async () => {
    const refusal = new Error("a made-up failure of the capturer")
    fake.sources = () => Promise.reject(refusal)

    const failure = await failureOf(captureScreen())

    expect(failure).toBeInstanceOf(ScreenCaptureError)
    expect(failure).toMatchObject({ code: "sources_failed" })
    expect((failure as ScreenCaptureError).cause).toBe(refusal)
    // A log that held this error whole would hold its name and its message: they say which failure it was, and no more.
    expect(failure).toMatchObject({ name: "ScreenCaptureError", message: "the screen was not captured: sources_failed" })
  })

  it("fails as no_source when the Mac names no screen", async () => {
    fake.sources = () => Promise.resolve([])

    const failure = await failureOf(captureScreen())

    expect(failure).toBeInstanceOf(ScreenCaptureError)
    expect(failure).toMatchObject({ code: "no_source" })
  })

  it("fails as empty_image when the picture is empty, which is what macOS gives where it has not allowed the capture", async () => {
    fake.sources = () => Promise.resolve([{ display_id: "7", thumbnail: picture({ empty: true }) }])

    const failure = await failureOf(captureScreen())

    expect(failure).toBeInstanceOf(ScreenCaptureError)
    expect(failure).toMatchObject({ code: "empty_image" })
  })
})
