import { describe, expect, it } from "vitest"
import {
  NO_TRANSCRIPT,
  storedLines,
  toTurns,
  transcriptReducer,
  type Transcript,
  type TranscriptAction
} from "../src/renderer/lib/transcript"

type Said = Extract<TranscriptAction, { type: "said" }>["line"]
type Stored = Extract<TranscriptAction, { type: "loaded" }>["lines"][number]

/** The transcript of meeting m1 once a window has heard all of `actions`, oldest first. */
function after(...actions: TranscriptAction[]): Transcript {
  return actions.reduce(transcriptReducer, transcriptReducer(NO_TRANSCRIPT, { type: "opened", meetingId: "m1" }))
}

function partial(channel: Said["channel"], text: string, startMs: number, more: Partial<Said> = {}): TranscriptAction {
  return {
    type: "said",
    line: { meetingId: "m1", seq: null, channel, text, final: false, startMs, endMs: startMs + 500, echo: false, ...more }
  }
}

function final(seq: number, channel: Said["channel"], text: string, startMs: number, more: Partial<Said> = {}): TranscriptAction {
  return { type: "said", line: { meetingId: "m1", seq, channel, text, final: true, startMs, endMs: startMs + 1_000, echo: false, ...more } }
}

function stored(seq: number, channel: Stored["channel"], text: string, startMs: number, echo = false): Stored {
  return { seq, channel, text, startMs, endMs: startMs + 1_000, echo }
}

const texts = (transcript: Transcript): string[] => transcript.lines.map(({ side, text }) => `${side}: ${text}`)

describe("words in progress", () => {
  it("replace each other in place, each channel's by themselves", () => {
    const heard = after(partial("system", "who", 0), partial("microphone", "i", 100), partial("system", "who owns", 0))
    expect(heard.interim).toEqual({ them: { text: "who owns", at: 0 }, you: { text: "i", at: 100 } })
    expect(heard.lines).toEqual([])
  })

  it("are replaced by the finished line of the same words", () => {
    const heard = after(partial("system", "who owns", 0), final(1, "system", "who owns the runbook", 0))
    expect(heard.interim.them).toBeUndefined()
    expect(texts(heard)).toEqual(["them: who owns the runbook"])
  })

  // A line of the microphone is told of a second late, when the user may be well into the next sentence.
  it("stay when they began after the finished line ended: they belong to the next one", () => {
    const heard = after(partial("microphone", "and then", 1_500), final(1, "microphone", "i do", 0))
    expect(heard.interim.you).toEqual({ text: "and then", at: 1_500 })
    expect(texts(heard)).toEqual(["you: i do"])
  })

  it("are kept off screen while they look like an echo", () => {
    const heard = after(partial("microphone", "who owns", 0), partial("microphone", "who owns the", 0, { echo: true }))
    expect(heard.interim.you).toBeUndefined()
  })
})

describe("finished lines", () => {
  it("are appended with their speaker: the microphone is you, system audio is them", () => {
    const heard = after(final(1, "system", "who owns the runbook", 0), final(2, "microphone", "i do", 1_200))
    expect(heard.lines).toEqual([
      { seq: 1, text: "who owns the runbook", side: "them", at: 0, echo: false },
      { seq: 2, text: "i do", side: "you", at: 1_200, echo: false }
    ])
  })

  it("stand in the order they were said, whichever was told of first", () => {
    const heard = after(final(2, "system", "good", 2_000), final(1, "microphone", "i do", 1_200))
    expect(texts(heard)).toEqual(["you: i do", "them: good"])
  })

  it("are not shown when they are an echo, and take the words in progress with them", () => {
    const heard = after(
      final(1, "system", "who owns the runbook", 0),
      partial("microphone", "who owns", 100),
      final(2, "microphone", "who owns the runbook", 100, { echo: true })
    )
    expect(texts(heard)).toEqual(["them: who owns the runbook"])
    expect(heard.interim.you).toBeUndefined()
  })

  it("are shown once when the same line is told of twice", () => {
    expect(texts(after(final(1, "system", "good", 0), final(1, "system", "good", 0)))).toEqual(["them: good"])
  })
})

describe("the lines a meeting held when the window asked for them", () => {
  const earlier = [stored(1, "system", "who owns the runbook", 0), stored(2, "microphone", "who owns the runbook", 100, true)]

  it("are shown without the echoes, and followed by the live ones", () => {
    const heard = after({ type: "loaded", meetingId: "m1", lines: earlier }, final(3, "microphone", "i do", 1_200))
    expect(texts(heard)).toEqual(["them: who owns the runbook", "you: i do"])
  })

  // The answer can come after events of lines it holds too, and before events of lines it holds already.
  it("are merged with the live ones, each line once, whichever came first", () => {
    const all = [...earlier, stored(3, "microphone", "i do", 1_200)]
    const eventFirst = after(final(3, "microphone", "i do", 1_200), { type: "loaded", meetingId: "m1", lines: all })
    const answerFirst = after({ type: "loaded", meetingId: "m1", lines: all }, final(3, "microphone", "i do", 1_200))
    for (const heard of [eventFirst, answerFirst]) expect(texts(heard)).toEqual(["them: who owns the runbook", "you: i do"])
  })

  it("stand in the order they were said, and lines of the same moment in the order the core numbered them", () => {
    const lines = [stored(1, "system", "one", 0), stored(3, "system", "three", 2_000), stored(2, "microphone", "two", 0)]
    const heard = after({ type: "loaded", meetingId: "m1", lines: [...lines, stored(3, "system", "three", 2_000)] })
    expect(texts(heard)).toEqual(["them: one", "you: two", "them: three"])
  })

  it("leave the words in progress as they are", () => {
    const heard = after(partial("system", "good", 2_000), { type: "loaded", meetingId: "m1", lines: earlier })
    expect(heard.interim.them).toEqual({ text: "good", at: 2_000 })
  })
})

describe("a transcript", () => {
  it("takes nothing that is said of another meeting than the one in session", () => {
    const other = { meetingId: "m0" }
    const heard = after(final(1, "system", "an old line", 0, other), partial("system", "old", 0, other), {
      type: "loaded",
      meetingId: "m0",
      lines: [stored(1, "system", "an old line", 0)]
    })
    expect(heard).toEqual({ meetingId: "m1", lines: [], interim: {} })
    expect(transcriptReducer(NO_TRANSCRIPT, final(1, "system", "nobody listens", 0))).toEqual(NO_TRANSCRIPT)
  })

  it("is empty again once the meeting in session is another, or none", () => {
    const heard = after(final(1, "system", "good", 0), partial("microphone", "i", 1_200))
    expect(transcriptReducer(heard, { type: "opened", meetingId: "m2" })).toEqual({ meetingId: "m2", lines: [], interim: {} })
    expect(transcriptReducer(heard, { type: "opened", meetingId: null })).toEqual(NO_TRANSCRIPT)
    // Told again of the meeting it shows, it keeps what it has.
    expect(transcriptReducer(heard, { type: "opened", meetingId: "m1" })).toBe(heard)
  })
})

describe("rows to read", () => {
  it("are one for consecutive lines of the same side", () => {
    const { lines } = after(
      final(1, "system", "who owns the runbook", 0),
      final(2, "system", "anyone", 1_000),
      final(3, "microphone", "i do", 2_000)
    )
    expect(toTurns(lines)).toEqual([
      { side: "them", echo: false, texts: ["who owns the runbook", "anyone"] },
      { side: "you", echo: false, texts: ["i do"] }
    ])
  })

  // The settings window shows a stored meeting whole: an echo is marked there, and is no part of what the user said.
  it("keep an echo of a stored meeting apart from what its side said", () => {
    const lines = storedLines([
      stored(2, "microphone", "who owns the runbook", 100, true),
      stored(1, "system", "who owns the runbook", 0),
      stored(3, "microphone", "i do", 1_200)
    ])
    expect(toTurns(lines)).toEqual([
      { side: "them", echo: false, texts: ["who owns the runbook"] },
      { side: "you", echo: true, texts: ["who owns the runbook"] },
      { side: "you", echo: false, texts: ["i do"] }
    ])
  })
})
