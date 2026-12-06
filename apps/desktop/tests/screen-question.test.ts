import { METHODS, type MethodParams } from "@kuroko/protocol"
import { describe, expect, it, vi } from "vitest"
import { screenQuestions, ScreenReplies } from "../src/main/answers/screen"
import { ScreenCaptureError } from "../src/main/services/capture"
import type { CoreCallReply, ScreenAskReply } from "../src/shared/ipc"

/** The first bytes of a JPEG, as the capture hands a picture on: base64. */
const PICTURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")
const QUESTION = "What does this error mean?"

/** What asks about the screen, over a capture and a core that do as the test says. `did` is what happened, in order. */
function asking({
  capture = async () => ({ base64: PICTURE }),
  reply = { ok: true, result: { answerId: "a1" } }
}: { capture?: () => Promise<{ base64: string }>; reply?: CoreCallReply<"answer.ask"> } = {}) {
  const did: string[] = []
  const ask = vi.fn(async (_params: MethodParams<"answer.ask">) => {
    did.push("ask")
    return reply
  })
  const warn = vi.fn()
  const askAboutScreen = screenQuestions({
    capture: () => {
      did.push("capture")
      return capture()
    },
    hideForCapture: () => {
      did.push("hide")
      return () => void did.push("restore")
    },
    ask,
    logger: { warn }
  })
  return { askAboutScreen, ask, warn, did }
}

describe("a question about the screen", () => {
  it("is put to the core with a picture of the screen as its image, and answered with the id the core gave the answer", async () => {
    const { askAboutScreen, ask } = asking()

    expect(await askAboutScreen(QUESTION)).toEqual({ ok: true, answerId: "a1" })

    expect(ask).toHaveBeenCalledExactlyOnceWith({ question: QUESTION, image: { mediaType: "image/jpeg", base64: PICTURE } })
  })

  // The core refuses a picture that is not what it is said to be, so what is sent has to be what the protocol takes.
  it("sends what the protocol takes as a question with an image", async () => {
    const { askAboutScreen, ask } = asking()

    await askAboutScreen(QUESTION)

    expect(METHODS["answer.ask"].params.safeParse(ask.mock.calls[0][0]).success).toBe(true)
  })

  it("takes the app's own windows out of the picture, and puts them back before it asks", async () => {
    const { askAboutScreen, did } = asking()

    await askAboutScreen(QUESTION)

    expect(did).toEqual(["hide", "capture", "restore", "ask"])
  })

  it("asks nothing when the screen could not be captured, and says so in words for the user", async () => {
    const { askAboutScreen, ask, did } = asking({ capture: () => Promise.reject(new ScreenCaptureError("empty_image")) })

    const reply = await askAboutScreen(QUESTION)

    expect(reply).toEqual({
      ok: false,
      message: expect.stringMatching(/^Kuroko could not capture your screen, so nothing was asked\. Allow Kuroko /)
    })
    expect(ask).not.toHaveBeenCalled()
    // The windows that were taken out of the picture are back all the same.
    expect(did).toEqual(["hide", "capture", "restore"])
  })

  it("logs why the screen gave no picture, by the capture's own code", async () => {
    const { askAboutScreen, warn } = asking({ capture: () => Promise.reject(new ScreenCaptureError("empty_image")) })

    await askAboutScreen(QUESTION)

    expect(warn).toHaveBeenCalledExactlyOnceWith("answers", "screen not captured", { error: "empty_image" })
  })

  it("logs a failed capture by the error's name, and neither the error's words nor the question", async () => {
    const { askAboutScreen, warn } = asking({ capture: () => Promise.reject(new RangeError("made-up reason with a quokka in it")) })

    await askAboutScreen("Where is the quokka?")

    expect(warn).toHaveBeenCalledExactlyOnceWith("answers", "screen not captured", { error: "RangeError" })
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/quokka/)
  })

  it("is answered with the core's own code when the core does not take the question", async () => {
    const { askAboutScreen, warn } = asking({ reply: { ok: false, error: { code: "unavailable" } } })

    expect(await askAboutScreen(QUESTION)).toEqual({ ok: false, error: { code: "unavailable" } })

    expect(warn).not.toHaveBeenCalled()
  })
})

describe("what came of the questions about the screen that the shell asked by itself", () => {
  const FOLLOWED: ScreenAskReply = { ok: true, answerId: "a1" }
  const NOT_CAPTURED: ScreenAskReply = { ok: false, message: "Kuroko could not capture your screen." }

  it("waits until the panel takes it, and the panel is told each time that something does", () => {
    const tellPanel = vi.fn()
    const replies = new ScreenReplies({ tellPanel })
    expect(replies.take()).toEqual([])

    replies.keep(FOLLOWED)
    expect(tellPanel).toHaveBeenCalledOnce()
    replies.keep(NOT_CAPTURED)
    expect(tellPanel).toHaveBeenCalledTimes(2)

    expect(replies.take()).toEqual([FOLLOWED, NOT_CAPTURED])
  })

  // A panel that is made again long after must not be told of a question that was answered for the one before it.
  it("is handed over once: whoever asks next is handed nothing", () => {
    const replies = new ScreenReplies({ tellPanel: () => {} })
    replies.keep(NOT_CAPTURED)

    expect(replies.take()).toEqual([NOT_CAPTURED])
    expect(replies.take()).toEqual([])
  })

  // The shortcut that asks can be what made the panel's window: its page is then not there to hear that anything waits.
  it("is still there for a panel whose page was not there to be told, once that page asks", () => {
    const page = { listens: false, took: [] as ScreenAskReply[] }
    const replies = new ScreenReplies({
      tellPanel: () => {
        if (page.listens) page.took.push(...replies.take())
      }
    })

    replies.keep(NOT_CAPTURED)
    expect(page.took).toEqual([])
    // The page is made: it listens from now on, and asks for what waited.
    page.listens = true
    page.took.push(...replies.take())
    replies.keep(FOLLOWED)

    expect(page.took).toEqual([NOT_CAPTURED, FOLLOWED])
  })
})
