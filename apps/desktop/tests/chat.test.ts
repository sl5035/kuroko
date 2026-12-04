import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { buildMessages, gateDecision, SKIP_TOKEN, SYSTEM_PROMPT } from "../src/main/services/chat"
import { Llm, type LlmMessage } from "../src/main/services/llm"
import { formatTranscript } from "../src/main/services/session"
import { SettingsStore } from "../src/main/services/settings"
import { ANSWER_FORMAT, ANSWER_INSTRUCTIONS, type ChatMessage } from "../src/shared/types"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const msg = (role: ChatMessage["role"], text: string, kind: ChatMessage["kind"] = "text"): ChatMessage => ({
  id: text,
  role,
  kind,
  text,
  timestamp: 0
})

describe("buildMessages", () => {
  it("puts the system prompt first, then transcript, then history", () => {
    const out = buildMessages({
      system: "SYS",
      transcript: "we talked about kafka",
      history: [msg("user", "hi"), msg("assistant", "hello")]
    })
    expect(out[0]).toEqual({ role: "system", content: "SYS" })
    expect(out[1].role).toBe("system")
    expect(out[1].content).toContain("we talked about kafka")
    expect(out.slice(2)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" }
    ])
  })

  it("skips the transcript block when empty, drops errors, labels screenshots and heard turns", () => {
    const out = buildMessages({
      system: "SYS",
      transcript: "   ",
      history: [msg("assistant", "boom", "error"), msg("assistant", "seen", "screenshot"), msg("user", "what is kafka", "auto")]
    })
    expect(out).toHaveLength(3)
    expect(out[1].content).toBe("[Screenshot analysis]\nseen")
    expect(out[2].content).toBe("[Heard in the meeting] what is kafka")
  })

  it("keeps only the most recent history and the tail of a long transcript", () => {
    const history = Array.from({ length: 30 }, (_, i) => msg(i % 2 ? "assistant" : "user", `m${i}`))
    const out = buildMessages({ system: "S", transcript: "x".repeat(10000), history })
    expect(out.filter((m) => m.role !== "system")).toHaveLength(12)
    expect(out.at(-1)?.content).toBe("m29")
    expect(out[1].content.length).toBeLessThan(4200)
  })
})

describe("the instructions every request starts with", () => {
  it("are the assistant's own, then the catch-point layout, the length rule and the language", () => {
    expect(SYSTEM_PROMPT.startsWith(ANSWER_INSTRUCTIONS)).toBe(true)
    expect(SYSTEM_PROMPT).toContain(ANSWER_FORMAT)
    expect(SYSTEM_PROMPT).toContain("Usually stop after the catch points")
    expect(SYSTEM_PROMPT.endsWith("Respond in English.")).toBe(true)
  })

  // A settings file could once name another prompt, notes, a length and a language, and none had a control.
  it("are the same whatever a settings file holds, and what is heard is still answered only when it asks", async () => {
    const { ChatService } = await import("../src/main/services/chat")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-chat-"))
    dirs.push(dir)
    const file = path.join(dir, "settings.json")
    const saved = {
      outputLanguage: "ru",
      answerLength: "short",
      autoAnswer: "always",
      prompts: [{ id: "mine", title: "Mine", content: "Answer like a pirate.", notes: "Planted notes." }],
      activePromptId: "mine"
    }
    fs.writeFileSync(file, JSON.stringify(saved))
    const settings = new SettingsStore(file)
    const llm = new Llm(settings)
    const sent: LlmMessage[][] = []
    vi.spyOn(llm, "chat").mockImplementation(async (messages) => {
      sent.push(messages)
      return { text: "Kafka is a distributed log.", tokens: 0 }
    })
    const chat = new ChatService({ settings, llm, session: { transcriptText: () => "" } as never, capture: async () => ({}) as never })

    await chat.send("What is Kafka?")
    expect(sent[0][0]).toEqual({ role: "system", content: SYSTEM_PROMPT })
    await chat.autoAnswer({ text: "We moved the standup to Thursday.", speaker: null, channel: "them", timestamp: Date.now() })
    expect(sent).toHaveLength(1)
    settings.update({ autoAnswer: "questions" })
    await chat.autoAnswer({ text: "We moved the standup to Thursday.", speaker: null, channel: "them", timestamp: Date.now() })
    expect(sent[1].at(-1)?.content).toContain(SKIP_TOKEN)
  })
})

describe("gateDecision", () => {
  it("waits while the reply could still be the skip marker", () => {
    expect(gateDecision("")).toBe("wait")
    expect(gateDecision("  ")).toBe("wait")
    expect(gateDecision("[")).toBe("wait")
    expect(gateDecision("[no-ans")).toBe("wait")
  })
  it("skips on the marker, answers on anything else", () => {
    expect(gateDecision(SKIP_TOKEN)).toBe("skip")
    expect(
      gateDecision(` ${SKIP_TOKEN}
`)
    ).toBe("skip")
    expect(gateDecision("Kafka is a distributed log")).toBe("answer")
    expect(gateDecision("Kafka — это распределённый лог")).toBe("answer")
    expect(gateDecision("[1] first point")).toBe("answer")
  })
  it("sees through markdown around the marker, since answers open in bold", () => {
    expect(gateDecision("**")).toBe("wait")
    expect(gateDecision("**[no-")).toBe("wait")
    expect(gateDecision(`**${SKIP_TOKEN}**`)).toBe("skip")
    expect(gateDecision(`_${SKIP_TOKEN}_`)).toBe("skip")
    expect(gateDecision("**Kafka is a distributed log.**")).toBe("answer")
  })
})

describe("formatTranscript", () => {
  const seg = (text: string, speaker: number | null) => ({ text, timestamp: 0, confidence: 1, speaker })
  it("joins plain segments with spaces when there is no diarization", () => {
    expect(formatTranscript([seg("hello", null), seg("world", null)])).toBe("hello world")
  })
  it("labels speaker changes and merges consecutive turns", () => {
    const out = formatTranscript([seg("hi", 0), seg("there", 0), seg("hello", 1), seg("back", 0)])
    expect(out).toBe("Speaker 1: hi there\nSpeaker 2: hello\nSpeaker 1: back")
  })
})

describe("ChatService priorities", () => {
  it("a screen analysis is not blocked by an auto-answer check still deciding", async () => {
    const { ChatService, SKIP_TOKEN } = await import("../src/main/services/chat")
    let finishCheck = (): void => {
      throw new Error("the auto-answer check has not reached the model")
    }
    const llm = {
      // The auto-answer check streams nothing for a while, then declines.
      chat: (_m: unknown, onChunk?: (d: string) => void) =>
        new Promise<{ text: string }>((resolve) => {
          finishCheck = () => {
            onChunk?.(SKIP_TOKEN)
            resolve({ text: SKIP_TOKEN })
          }
        }),
      vision: async () => ({ text: "A code editor with a failing test.", tokens: 10 })
    }
    const chat = new ChatService({
      settings: { get: () => ({ autoAnswer: "questions" }) } as never,
      llm: llm as never,
      session: { transcriptText: () => "", getLastUtterance: () => null } as never,
      capture: async () => ({ base64: "x", width: 10, height: 10 }) as never
    })
    const check = chat.autoAnswer({ text: "We moved the standup to Thursday.", speaker: null, channel: "them", timestamp: Date.now() })
    const shot = await chat.screenshot()
    expect(shot.text).toContain("code editor")
    finishCheck()
    await check
    const kinds = chat.getHistory().map((m) => m.kind)
    expect(kinds).toEqual(["screenshot"])
  })

  it("never auto-answers the user's own microphone", async () => {
    const { ChatService } = await import("../src/main/services/chat")
    let calls = 0
    const chat = new ChatService({
      settings: { get: () => ({ autoAnswer: "questions" }) } as never,
      llm: {
        chat: async () => {
          calls++
          return { text: "x" }
        }
      } as never,
      session: { transcriptText: () => "" } as never,
      capture: async () => ({}) as never
    })
    await chat.autoAnswer({ text: "What is Kafka, I would say it is a log", speaker: null, channel: "you", timestamp: Date.now() })
    expect(calls).toBe(0)
  })
  it("Answer replies to the words the user picked, not the last utterance that closed", async () => {
    const { ChatService } = await import("../src/main/services/chat")
    const asked: string[] = []
    const chat = new ChatService({
      settings: { get: () => ({ autoAnswer: "off" }) } as never,
      llm: {
        chat: async (messages: { content: string }[]) => {
          asked.push(messages[messages.length - 1].content)
          return { text: "Shard by merchant." }
        }
      } as never,
      // The session's last closed utterance is the user's own, older line.
      session: { transcriptText: () => "", getLastUtterance: () => ({ text: "I think we ship Friday.", channel: "you" }) } as never,
      capture: async () => ({}) as never
    })
    expect(await chat.answer("  How would you scale the database?  ")).toBe(true)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain("How would you scale the database?")
    expect(asked[0]).not.toContain("ship Friday")
    expect(chat.getHistory().map((m) => [m.role, m.text])).toEqual([
      ["user", "How would you scale the database?"],
      ["assistant", "Shard by merchant."]
    ])
  })

  it("Answer quotes the end of a long row instead of refusing it", async () => {
    const { ChatService } = await import("../src/main/services/chat")
    const asked: string[] = []
    const chat = new ChatService({
      settings: { get: () => ({ autoAnswer: "off" }) } as never,
      llm: {
        chat: async (messages: { content: string }[]) => {
          asked.push(messages[messages.length - 1].content)
          return { text: "Start with the slow queries." }
        }
      } as never,
      session: { transcriptText: () => "", getLastUtterance: () => null } as never,
      capture: async () => ({}) as never
    })
    const row = `${"We moved the whole billing stack last quarter and it was a long story. ".repeat(80)}So how would you scale the database?`
    expect(row.length).toBeGreaterThan(4000)
    expect(await chat.answer(row)).toBe(true)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toContain("So how would you scale the database?")
    const heard = chat.getHistory()[0].text
    expect(heard.length).toBeLessThanOrEqual(1001)
    expect(heard.startsWith("…")).toBe(true)
    expect(row.endsWith(heard.slice(1))).toBe(true)
  })

  it("asks nothing while auto-answer is not available (no own key)", async () => {
    const { ChatService } = await import("../src/main/services/chat")
    let calls = 0
    let allowed = false
    const chat = new ChatService({
      settings: { get: () => ({ autoAnswer: "questions" }) } as never,
      llm: {
        chat: async () => {
          calls++
          return { text: SKIP_TOKEN }
        }
      } as never,
      session: { transcriptText: () => "" } as never,
      capture: async () => ({}) as never,
      canAutoAnswer: () => allowed
    })
    const heard = { text: "So, what is Kafka used for?", speaker: null, channel: "them" as const, timestamp: Date.now() }
    await chat.autoAnswer(heard)
    expect(calls).toBe(0)
    allowed = true
    await chat.autoAnswer(heard)
    expect(calls).toBe(1)
  })
})

describe("ChatService logs", () => {
  it("logs a declined auto-answer by length, never the words heard", async () => {
    const { ChatService, SKIP_TOKEN } = await import("../src/main/services/chat")
    const chat = new ChatService({
      settings: { get: () => ({ autoAnswer: "questions" }) } as never,
      llm: {
        chat: async (_m: unknown, onChunk?: (d: string) => void) => {
          onChunk?.(SKIP_TOKEN)
          return { text: SKIP_TOKEN }
        }
      } as never,
      session: { transcriptText: () => "", getLastUtterance: () => null } as never,
      capture: async () => ({}) as never
    })
    const heard = "We moved the standup to Thursday."
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    await chat.autoAnswer({ text: heard, speaker: null, channel: "them", timestamp: Date.now() })
    const calls = [...info.mock.calls]
    info.mockRestore()
    expect(calls).toContainEqual(["[auto-answer] no answer needed", { chars: heard.length }])
    expect(JSON.stringify(calls)).not.toContain("standup")
  })
})
