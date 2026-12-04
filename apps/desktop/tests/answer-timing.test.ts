import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ChatService, describeTiming, SKIP_TOKEN, type AnswerTiming } from "../electron/services/chat"
import { RecordingSession } from "../electron/services/session"
import { DEFAULT_PROMPT, type TranscriptEvent, type Utterance } from "../shared/types"

// The on-device engine runs in an Electron utility process; these stand-ins record what it forks.
const fork = vi.hoisted(() => ({ children: [] as EventEmitter[] }))
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    app: { isPackaged: false, getAppPath: () => "/app" },
    utilityProcess: {
      fork: () => {
        const child = Object.assign(new EventEmitter(), { postMessage: () => {}, kill: () => {} })
        fork.children.push(child)
        return child
      }
    }
  }
})

afterEach(() => vi.useRealTimers())

/** A model that streams each delta at the given wall-clock time, then finishes at `doneAt`. */
function streamingLlm(steps: Array<[at: number, delta: string]>, doneAt: number) {
  return {
    chat: async (_messages: unknown, onChunk?: (delta: string) => void) => {
      for (const [at, delta] of steps) {
        vi.setSystemTime(at)
        onChunk?.(delta)
      }
      vi.setSystemTime(doneAt)
      return { text: steps.map(([, delta]) => delta).join("") }
    },
    languageInstruction: () => ""
  }
}

function timedChat(llm: unknown): { chat: ChatService; timings: AnswerTiming[] } {
  const chat = new ChatService({
    settings: { get: () => ({ autoAnswer: "questions", answerLength: "auto" }), activePrompt: () => DEFAULT_PROMPT } as never,
    llm: llm as never,
    session: { transcriptText: () => "", getLastUtterance: () => null } as never,
    capture: async () => ({}) as never
  })
  const timings: AnswerTiming[] = []
  chat.on("timing", (timing: AnswerTiming) => timings.push(timing))
  return { chat, timings }
}

describe("answer timing", () => {
  it("times a hands-free answer from the last word heard to the first word shown", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    // The opening "**" alone could still become the skip marker, so the gate holds it back until the next delta.
    const { chat, timings } = timedChat(streamingLlm([[11_000, "**"], [11_200, "Kafka is a distributed log.**"]], 12_500))
    vi.setSystemTime(9_710)
    await chat.autoAnswer({ text: "So, what is Kafka used for?", speaker: null, channel: "them", timestamp: 9_700, heardAt: 9_000 })
    expect(timings).toEqual([{ outcome: "answer", heardAt: 9_000, closedAt: 9_700, sentAt: 9_710, firstTokenAt: 11_000, shownAt: 11_200, doneAt: 12_500 }])
    expect(describeTiming(timings[0])).toBe(
      "auto-answer: first word 2.20 s after the last word was heard (endpoint 0.70 s, queue 0.01 s, model 1.29 s, gate 0.20 s), complete 3.50 s"
    )
  })

  it("times a declined check too, so its cost shows in the log", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const { chat, timings } = timedChat(streamingLlm([[10_500, SKIP_TOKEN]], 10_600))
    vi.setSystemTime(9_710)
    await chat.autoAnswer({ text: "We moved the standup to Thursday.", speaker: null, channel: "them", timestamp: 9_700, heardAt: 9_000 })
    expect(timings).toEqual([{ outcome: "skip", heardAt: 9_000, closedAt: 9_700, sentAt: 9_710, firstTokenAt: 10_500, doneAt: 10_600 }])
    expect(describeTiming(timings[0])).toBe(
      "auto-answer: no answer, decided 1.60 s after the last word was heard (endpoint 0.70 s, queue 0.01 s, model 0.79 s)"
    )
  })

  it("times a typed question from the moment it was asked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const { chat, timings } = timedChat(streamingLlm([[1_300, "Kafka is a distributed log."]], 2_000))
    vi.setSystemTime(1_000)
    await chat.send("What is Kafka?")
    expect(timings).toEqual([{ outcome: "answer", sentAt: 1_000, firstTokenAt: 1_300, shownAt: 1_300, doneAt: 2_000 }])
    expect(describeTiming(timings[0])).toBe("answer: first word 0.30 s after asking, complete 1.00 s")
  })

  it("starts from the end of the utterance when the engine cannot say when it last heard a word", () => {
    const timing: AnswerTiming = { outcome: "error", closedAt: 5_000, sentAt: 5_002, doneAt: 6_500 }
    expect(describeTiming(timing)).toBe("auto-answer: failed 1.50 s after the utterance ended (queue 0.00 s)")
  })
})

describe("when the last word was heard", () => {
  it("the on-device engine passes it on with each finished utterance", async () => {
    const { LocalAsrSocket } = await import("../electron/services/localAsr")
    const model = { ensure: async () => "/models/asr.gguf", on: () => {}, off: () => {} }
    const socket = new LocalAsrSocket({ language: "en-US", model: model as never })
    const events: TranscriptEvent[] = []
    socket.on("transcript", (event: TranscriptEvent) => events.push(event))
    const connected = socket.connect()
    await vi.waitFor(() => expect(fork.children).toHaveLength(1))
    const child = fork.children[0]
    child.emit("message", { type: "ready" })
    await connected
    child.emit("message", { type: "final", channel: 1, text: "What is Kafka?", speechFinal: true, heardAt: 1_234 })
    expect(events).toEqual([expect.objectContaining({ text: "What is Kafka?", channel: "them", speechFinal: true, heardAt: 1_234 })])
  })

  it("the session keeps it on the utterance it hands to chat", async () => {
    const socket = Object.assign(new EventEmitter(), { isOpen: true, stereo: true, connect: async () => {}, sendAudio: () => {}, close: () => {} })
    const session = new RecordingSession({
      settings: {
        get: () => ({ audioLanguage: "en", transcriptionEngine: "local", ownKey: null, cloud: null, audioSource: "both", audioDeviceId: "" }),
        deviceId: () => "device"
      } as never,
      meetings: {} as never,
      reports: {} as never,
      createSocket: () => socket as never
    })
    const utterances: Utterance[] = []
    session.on("utterance", (u: Utterance) => utterances.push(u))
    await session.start()
    const final: TranscriptEvent = { text: "What is Kafka?", isFinal: true, speechFinal: true, confidence: 1, speaker: null, channel: "them", heardAt: 1_234 }
    socket.emit("transcript", final)
    expect(utterances).toEqual([expect.objectContaining({ text: "What is Kafka?", channel: "them", heardAt: 1_234 })])
  })
})
