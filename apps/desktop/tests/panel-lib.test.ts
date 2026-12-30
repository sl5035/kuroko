import { METHODS } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { plainError } from "../src/renderer/lib/errors"
import { liveMeetingId, meetingReducer, NO_MEETING, type MeetingAction } from "../src/renderer/lib/meetingState"
import { boxAfterAsk, boxQuestion, insertByTime } from "../src/renderer/lib/panel"
import { followedTop } from "../src/renderer/lib/scroll"

describe("what the question box asks the core", () => {
  const QUESTION = "what did we decide about the cutover"
  const said = (state: "starting" | "live" | "paused" | "finishing" | "idle", meetingId = "m1"): MeetingAction => {
    return { type: "said", state, meetingId, at: 1_000 }
  }
  /** What the box sends once a window has heard all of `heard` of the meeting, oldest first. */
  const sentAfter = (...heard: MeetingAction[]): unknown => boxQuestion(QUESTION, liveMeetingId(heard.reduce(meetingReducer, NO_MEETING)))

  it("is the question alone while no meeting is live", () => {
    expect(sentAfter()).toEqual({ question: QUESTION })
    expect(sentAfter(said("starting"))).toEqual({ question: QUESTION })
    expect(sentAfter(said("live"), said("paused"))).toEqual({ question: QUESTION })
    expect(sentAfter(said("live"), said("finishing"))).toEqual({ question: QUESTION })
    expect(sentAfter(said("live"), said("idle"))).toEqual({ question: QUESTION })
    expect(sentAfter(said("live"), { type: "ended" })).toEqual({ question: QUESTION })
  })

  it("is the question with the id of the meeting that is live, and of no meeting before it", () => {
    expect(sentAfter(said("live"))).toEqual({ question: QUESTION, meetingId: "m1" })
    expect(sentAfter(said("live"), said("paused"), said("live"))).toEqual({ question: QUESTION, meetingId: "m1" })
    expect(sentAfter(said("live"), said("idle"), said("live", "m2"))).toEqual({ question: QUESTION, meetingId: "m2" })
  })

  it("is a call the protocol takes either way, and never one that leaves the question to the core", () => {
    const params = METHODS["answer.ask"].params

    for (const sent of [sentAfter(), sentAfter(said("live"))]) {
      expect(params.safeParse(sent).success).toBe(true)
      expect(sent).toHaveProperty("question", QUESTION)
    }
  })
})

describe("the box a question is typed in, once the core has answered for the question sent from it", () => {
  const QUESTION = "what did we decide about the cutover"

  it("is empty when the core took the question", () => {
    expect(boxAfterAsk(QUESTION, QUESTION, true)).toBe("")
  })

  // A core that is being started again takes no question: the words are still there to send once it runs.
  it("still holds the question when the core did not take it", () => {
    expect(boxAfterAsk(QUESTION, QUESTION, false)).toBe(QUESTION)
  })

  it("keeps what was typed since the question was sent, whether the core took the question or not", () => {
    expect(boxAfterAsk("and who owns it", QUESTION, true)).toBe("and who owns it")
    expect(boxAfterAsk("and who owns it", QUESTION, false)).toBe("and who owns it")
    expect(boxAfterAsk("", QUESTION, false)).toBe("")
  })
})

describe("transcript lines on screen", () => {
  const line = (text: string, at: number) => ({ text, at })

  it("go in by when they were said, so a line of yours released late sits above their reply", () => {
    const shown = insertByTime([line("you: first", 1_000), line("them: reply", 1_400)], line("you: second", 1_200))
    expect(shown.map((l) => l.text)).toEqual(["you: first", "you: second", "them: reply"])
  })

  it("keep arrival order for lines said at the same moment", () => {
    expect(insertByTime([line("a", 1_000)], line("b", 1_000)).map((l) => l.text)).toEqual(["a", "b"])
  })
})

describe("plain error text", () => {
  it("drops Electron's remote-method wrapper", () => {
    expect(plainError(new Error("Error invoking remote method 'answers:ids': Error: Untrusted IPC sender"))).toBe("Untrusted IPC sender")
    expect(plainError(new Error("Error invoking remote method 'meeting:start': Microphone is busy"))).toBe("Microphone is busy")
  })

  it("keeps other messages as they are", () => {
    expect(plainError(new Error("Something broke"))).toBe("Something broke")
    expect(plainError("not an error")).toBe("not an error")
  })
})

describe("where a list that follows its newest content stands", () => {
  it("is on its end, and at its top while all of it is in view", () => {
    expect(followedTop({ scrollHeight: 1_000, clientHeight: 400 })).toBe(600)
    expect(followedTop({ scrollHeight: 300, clientHeight: 400 })).toBe(0)
  })

  it("is never past the start of its newest item, so that one taller than the list is read from its top", () => {
    expect(followedTop({ scrollHeight: 1_000, clientHeight: 400 }, 150)).toBe(150)
    expect(followedTop({ scrollHeight: 1_000, clientHeight: 400 }, 700)).toBe(600)
    expect(followedTop({ scrollHeight: 1_000, clientHeight: 400 }, -12)).toBe(0)
  })
})
