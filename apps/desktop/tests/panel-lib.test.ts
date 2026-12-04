import { describe, expect, it } from "vitest"
import { plainError } from "../src/lib/errors"
import { answerRow, composerChips, insertByTime, toExchanges } from "../src/lib/panel"

describe("composer chips", () => {
  it("are hidden until there is a conversation to act on", () => {
    expect(composerChips(false, true, [{ id: "q1", text: "What is sharding?" }])).toEqual([])
  })

  it("offer the quick actions while listening", () => {
    expect(composerChips(true, true, []).map((c) => c.id)).toEqual(["say", "ask", "recap"])
  })

  it("add only the top suggested question, after the quick actions", () => {
    const chips = composerChips(true, true, [
      { id: "q1", text: "What is sharding?" },
      { id: "q2", text: "Why replicas?" }
    ])
    expect(chips.map((c) => c.id)).toEqual(["say", "ask", "recap", "q1"])
    expect(chips.map((c) => c.suggestion)).toEqual([false, false, false, true])
    expect(chips[3].label).toBe("What is sharding?")
  })

  it("drop the suggested question when suggestions are off, keeping the quick actions", () => {
    expect(composerChips(true, false, [{ id: "q1", text: "What is sharding?" }]).map((c) => c.id)).toEqual(["say", "ask", "recap"])
  })
})

describe("exchanges", () => {
  const user = (id: string) => ({ id, role: "user" as const })
  const reply = (id: string) => ({ id, role: "assistant" as const })

  it("pair each question with its answer, oldest first", () => {
    expect(toExchanges([user("1"), reply("2"), user("3"), reply("4")])).toEqual([
      { question: user("1"), replies: [reply("2")] },
      { question: user("3"), replies: [reply("4")] }
    ])
  })

  it("keep an answer with no question on its own", () => {
    expect(toExchanges([reply("1")])).toEqual([{ question: null, replies: [reply("1")] }])
  })

  it("start a new exchange for a second answer to an answered question", () => {
    expect(toExchanges([user("1"), reply("2"), reply("3")])).toEqual([
      { question: user("1"), replies: [reply("2")] },
      { question: null, replies: [reply("3")] }
    ])
  })

  it("leave a question waiting for its answer open", () => {
    expect(toExchanges([user("1"), user("2")])).toEqual([
      { question: user("1"), replies: [] },
      { question: user("2"), replies: [] }
    ])
  })
})

describe("the transcript's Answer button", () => {
  const turn = (side: "you" | "them" | "other") => ({ side, label: "", texts: ["…"] })

  it("sits on the last thing the other side said, while listening", () => {
    expect(answerRow([turn("them"), turn("you"), turn("them")], true)).toBe(2)
    expect(answerRow([turn("you"), turn("other")], true)).toBe(1)
  })

  it("is not offered for your own words, an empty transcript, or after listening stops", () => {
    expect(answerRow([turn("them"), turn("you")], true)).toBe(-1)
    expect(answerRow([], true)).toBe(-1)
    expect(answerRow([turn("them")], false)).toBe(-1)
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
    expect(plainError(new Error("Error invoking remote method 'chat:send': Error: Add your own API key first."))).toBe("Add your own API key first.")
    expect(plainError(new Error("Error invoking remote method 'session:start': Microphone is busy"))).toBe("Microphone is busy")
  })

  it("keeps other messages as they are", () => {
    expect(plainError(new Error("Something broke"))).toBe("Something broke")
    expect(plainError("not an error")).toBe("not an error")
  })
})
