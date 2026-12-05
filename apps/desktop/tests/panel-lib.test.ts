import { describe, expect, it } from "vitest"
import { plainError } from "../src/renderer/lib/errors"
import { boxAfterAsk, insertByTime } from "../src/renderer/lib/panel"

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
