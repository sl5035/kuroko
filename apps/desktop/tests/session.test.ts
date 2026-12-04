import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RecordingSession, titleFromTranscript } from "../src/main/services/session"
import type { Meeting, SessionState, TranscriptEvent, Utterance } from "../src/shared/types"

afterEach(() => {
  vi.useRealTimers()
})

/** An engine whose start the test finishes (or fails) when it chooses. */
class FakeSocket extends EventEmitter {
  isOpen = false
  private settle: { resolve: () => void; reject: (err: Error) => void } | null = null
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.settle = {
        resolve: () => {
          this.isOpen = true
          resolve()
        },
        reject
      }
    })
  }
  ready(): void {
    this.settle?.resolve()
  }
  fail(err: Error): void {
    this.settle?.reject(err)
  }
  sendAudio(): void {}
  close(): void {
    this.isOpen = false
  }
}

function makeSession(...sockets: EventEmitter[]) {
  const saved: Meeting[] = []
  const states: SessionState[] = []
  const session = new RecordingSession({
    settings: { get: () => ({ audioSource: "both", audioDeviceId: "" }) } as never,
    meetings: { save: (m: Meeting) => saved.push(m) } as never,
    // No engine handed in means none is set up.
    createSocket: sockets.length > 0 ? () => sockets.shift() as never : undefined
  })
  session.on("state", (s: SessionState) => states.push(s))
  return { session, saved, states }
}

const final = (text: string): TranscriptEvent => ({ text, isFinal: true, speechFinal: true, confidence: 1, speaker: null, channel: "them" })
const partial = (text: string): TranscriptEvent => ({ ...final(text), isFinal: false, speechFinal: false })
const mine = (text: string, isFinal = true): TranscriptEvent => ({ ...final(text), isFinal, speechFinal: isFinal, channel: "you" })

describe("starting with no speech-to-text engine set up", () => {
  it("fails with one message for the user and leaves the session idle", async () => {
    vi.useFakeTimers()
    const message = "Speech-to-text is not set up yet, so listening can't start."
    const { session, saved, states } = makeSession()

    await expect(session.start()).rejects.toThrow(message)
    expect(session.state()).toEqual({
      status: "idle",
      startedAt: null,
      notice: message,
      connected: false,
      audioSource: "both",
      audioDeviceId: ""
    })
    expect(states.map((s) => s.status)).toEqual(["connecting", "idle"])
    // Nothing is left running: no retry is pending, quitting does not wait, and Stop has nothing to save.
    expect(vi.getTimerCount()).toBe(0)
    expect(session.hasUnsavedSession()).toBe(false)
    await expect(session.finish()).resolves.toBeNull()
    expect(saved).toEqual([])
  })
})

describe("Stop", () => {
  it("keeps the line the speech engine flushes on its way out", async () => {
    const engine = new FakeSocket()
    const { session, saved } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    engine.emit("transcript", final("We ship on Friday."))

    const finishing = session.finish()
    expect(engine.isOpen).toBe(false)
    // What an engine does when it is closed: flush the line it was still hearing, then say it closed.
    engine.emit("transcript", final("Any questions?"))
    engine.emit("close", 1000, "", true)

    const meeting = await finishing
    expect(meeting?.transcript.map((s) => s.text)).toEqual(["We ship on Friday.", "Any questions?"])
    expect(saved).toHaveLength(1)
  })

  // The panel clears its transcript at Stop; a line sent after that would open the next session's transcript.
  it("saves the flushed line without sending it to the panel", async () => {
    const engine = new FakeSocket()
    const { session, saved } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    const shown: TranscriptEvent[] = []
    session.on("transcript", (event: TranscriptEvent) => shown.push(event))

    const finishing = session.finish()
    engine.emit("transcript", final("Any questions?"))
    engine.emit("close", 1000, "", true)
    await finishing
    expect(shown).toEqual([])
    expect(saved[0]?.transcript.map((s) => s.text)).toEqual(["Any questions?"])
  })

  it("saves what it has when the engine never says it closed", async () => {
    vi.useFakeTimers()
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    engine.emit("transcript", final("We ship on Friday."))

    const finishing = session.finish()
    expect(session.state().status).toBe("idle")
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await finishing)?.transcript.map((s) => s.text)).toEqual(["We ship on Friday."])
  })
})

describe("a second Stop, or quitting, during a Stop", () => {
  it("waits for the save already under way and gets the same meeting", async () => {
    const engine = new FakeSocket()
    const { session, saved } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    engine.emit("transcript", final("We ship on Friday."))

    const first = session.finish()
    let secondDone = false
    const second = session.finish().finally(() => (secondDone = true))
    await new Promise((resolve) => setImmediate(resolve))
    expect(secondDone).toBe(false)
    expect(saved).toHaveLength(0)

    engine.emit("close", 1000, "", true)
    const [meeting, again] = await Promise.all([first, second])
    expect(again).toBe(meeting)
    expect(meeting?.transcript.map((s) => s.text)).toEqual(["We ship on Friday."])
    expect(saved).toHaveLength(1)
  })
})

describe("echo from laptop speakers", () => {
  it("keeps echoed lines of yours out of the meeting, the panel and answering", async () => {
    vi.useFakeTimers()
    const engine = new FakeSocket()
    const { session, saved } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    const shown: TranscriptEvent[] = []
    const heard: Utterance[] = []
    session.on("transcript", (event: TranscriptEvent) => shown.push(event))
    session.on("utterance", (utterance: Utterance) => heard.push(utterance))
    const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)

    engine.emit("transcript", partial("What is Kafka used for"))
    engine.emit("transcript", mine("what is kafka", false))
    await later(50)
    engine.emit("transcript", mine("what is kafka used for"))
    await later(50)
    engine.emit("transcript", final("What is Kafka used for?"))
    await later(50)
    engine.emit("transcript", mine("we use it for billing"))
    // Your finished lines wait out the echo check before they count.
    expect(heard.map((u) => u.channel)).toEqual(["them"])
    await later(1_000)
    expect(heard.map((u) => u.channel)).toEqual(["them", "you"])

    const finishing = session.finish()
    engine.emit("transcript", mine("we use it for billing events"))
    await later(50)
    engine.emit("transcript", final("Billing events, nice."))
    await later(50)
    // A last echo flushed as Stop closes the engine, with their words coming in just before.
    engine.emit("transcript", mine("billing events nice"))
    engine.emit("close", 1000, "", true)
    await finishing

    expect(saved[0]?.transcript.map((s) => [s.channel, s.text])).toEqual([
      ["them", "What is Kafka used for?"],
      ["you", "we use it for billing"],
      ["you", "we use it for billing events"],
      ["them", "Billing events, nice."]
    ])
    // The echo's words in progress are cleared from the panel rather than shown.
    expect(shown.filter((e) => e.channel === "you").map((e) => [e.text, e.isFinal])).toEqual([
      ["", false],
      ["", false],
      ["we use it for billing", true]
    ])
  })

  it("keeps your newer words on screen when an older line of yours is decided", async () => {
    vi.useFakeTimers()
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    const shown: TranscriptEvent[] = []
    session.on("transcript", (event: TranscriptEvent) => shown.push(event))
    const mineShown = () => shown.filter((e) => e.channel === "you").map((e) => [e.text, e.isFinal])

    engine.emit("transcript", mine("first thing I said"))
    engine.emit("transcript", mine("and now", false))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mineShown()).toContainEqual(["first thing I said", true])
    expect(mineShown().at(-1)).toEqual(["and now", false])

    // The same when the older line turns out to be an echo.
    engine.emit("transcript", partial("So what is Kafka used for"))
    engine.emit("transcript", mine("and now we use it"))
    engine.emit("transcript", mine("so what is kafka used for"))
    engine.emit("transcript", mine("billing", false))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mineShown().at(-1)).toEqual(["billing", false])
  })

  it("tells the panel when a released line of yours was said", async () => {
    vi.useFakeTimers()
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    const shown: TranscriptEvent[] = []
    session.on("transcript", (event: TranscriptEvent) => shown.push(event))

    const saidAt = Date.now()
    engine.emit("transcript", mine("we ship on friday"))
    await vi.advanceTimersByTimeAsync(300)
    engine.emit("transcript", final("Great, thanks."))
    await vi.advanceTimersByTimeAsync(1_000)
    const finals = shown.filter((e) => e.isFinal)
    expect(finals.map((e) => [e.text, e.at])).toEqual([
      ["Great, thanks.", saidAt + 300],
      ["we ship on friday", saidAt]
    ])
  })

  it("still ends your line when the next one is an echo", async () => {
    vi.useFakeTimers()
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    const heard: Utterance[] = []
    session.on("utterance", (utterance: Utterance) => heard.push(utterance))

    // A long line of yours cut at the length limit carries no end of speech; the echo after it does.
    engine.emit("transcript", { ...mine("we run three clusters"), speechFinal: false })
    await vi.advanceTimersByTimeAsync(1_000)
    engine.emit("transcript", partial("So what is Kafka used for"))
    engine.emit("transcript", mine("so what is kafka used for"))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(heard.map((u) => [u.channel, u.text])).toEqual([["you", "we run three clusters"]])
  })

  it("drops an echo of yours whose matching words from them arrive just after it", async () => {
    vi.useFakeTimers()
    const engine = new FakeSocket()
    const { session, saved } = makeSession(engine)
    const started = session.start()
    engine.ready()
    await started
    engine.emit("transcript", partial("Yeah"))
    engine.emit("transcript", mine("yeah exactly"))
    engine.emit("transcript", final("Yeah, exactly."))
    await vi.advanceTimersByTimeAsync(1_000)
    const finishing = session.finish()
    engine.emit("close", 1000, "", true)
    await finishing
    expect(saved[0]?.transcript.map((s) => s.text)).toEqual(["Yeah, exactly."])
  })
})

describe("unsaved session", () => {
  it("is reported while recording and until Stop has saved, so quitting knows to wait", async () => {
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    expect(session.hasUnsavedSession()).toBe(false)
    const started = session.start()
    engine.ready()
    await started
    expect(session.hasUnsavedSession()).toBe(true)
    const finishing = session.finish()
    expect(session.hasUnsavedSession()).toBe(true)
    engine.emit("close", 1000, "", true)
    await finishing
    expect(session.hasUnsavedSession()).toBe(false)
  })
})

describe("stopping while the speech engine starts", () => {
  it("ends idle when the engine finishes starting after Stop", async () => {
    const engine = new FakeSocket()
    const { session, states } = makeSession(engine)
    const started = session.start()
    expect(session.state().status).toBe("connecting")
    await session.finish()
    engine.ready()
    await started
    expect(session.state()).toMatchObject({ status: "idle", notice: null })
    expect(states.at(-1)?.status).toBe("idle")
  })

  it("ends idle, without an error, when the engine gives up because it was stopped", async () => {
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    const started = session.start()
    await session.finish()
    engine.fail(new Error("stopped"))
    await expect(started).resolves.toMatchObject({ status: "idle", notice: null })
  })

  it("leaves the next session alone when the stopped engine starts late", async () => {
    const first = new FakeSocket()
    const second = new FakeSocket()
    const { session } = makeSession(first, second)
    const stale = session.start()
    await session.finish()
    const fresh = session.start()
    second.ready()
    await fresh
    first.fail(new Error("speech recognition failed"))
    await stale
    expect(session.state()).toMatchObject({ status: "recording", notice: null })
  })

  it("does the same when Stop comes while resuming reloads the engine", async () => {
    const first = new FakeSocket()
    const second = new FakeSocket()
    const { session } = makeSession(first, second)
    const started = session.start()
    first.ready()
    await started
    session.pause()
    first.isOpen = false
    session.resume()
    expect(session.state().status).toBe("connecting")
    await session.finish()
    second.ready()
    await new Promise((resolve) => setImmediate(resolve))
    expect(session.state()).toMatchObject({ status: "idle", notice: null })
  })

  it("records again when Resume comes before a pending reconnect", async () => {
    vi.useFakeTimers()
    const first = new FakeSocket()
    const second = new FakeSocket()
    const third = new FakeSocket()
    const { session } = makeSession(first, second, third)
    const started = session.start()
    first.ready()
    await started
    session.pause()
    first.isOpen = false
    first.emit("close", 1006, "engine exited", false)

    session.resume()
    expect(session.state().status).toBe("connecting")
    await vi.advanceTimersByTimeAsync(2_000)
    second.ready()
    third.ready()
    await vi.advanceTimersByTimeAsync(10)
    expect(session.state()).toMatchObject({ status: "recording", connected: true })
  })

  it("ignores an engine error that arrives after Stop", async () => {
    const engine = new FakeSocket()
    const { session } = makeSession(engine)
    const started = session.start()
    await session.finish()
    expect(() => engine.emit("error", new Error("could not start"))).not.toThrow()
    engine.fail(new Error("could not start"))
    await expect(started).resolves.toMatchObject({ status: "idle" })
  })
})

describe("losing the speech engine while recording", () => {
  async function recordingWith(...engines: FakeSocket[]) {
    const { session } = makeSession(...engines)
    const started = session.start()
    engines[0].ready()
    await started
    engines[0].isOpen = false
    engines[0].emit("close", 1006, "engine exited", false)
    return session
  }

  it("opens a new engine after a moment and carries on", async () => {
    vi.useFakeTimers()
    const second = new FakeSocket()
    const session = await recordingWith(new FakeSocket(), second)
    expect(session.state()).toMatchObject({ status: "recording", connected: false, notice: "Connection lost, reconnecting (1/5)…" })

    await vi.advanceTimersByTimeAsync(1_000)
    second.ready()
    await vi.advanceTimersByTimeAsync(0)
    expect(session.state()).toMatchObject({ status: "recording", connected: true, notice: null })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("tries again when the new engine fails to start, waiting twice as long each time, and pauses after five tries", async () => {
    vi.useFakeTimers()
    const retries = Array.from({ length: 5 }, () => new FakeSocket())
    const session = await recordingWith(new FakeSocket(), ...retries)

    for (const [index, engine] of retries.entries()) {
      expect(session.state().notice).toBe(`Connection lost, reconnecting (${index + 1}/5)…`)
      await vi.advanceTimersByTimeAsync(1_000 * 2 ** index - 1)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      engine.fail(new Error("could not start"))
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(session.state()).toMatchObject({ status: "paused", notice: "Connection lost. Press resume to reconnect." })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("titleFromTranscript", () => {
  it("uses the first sentence when it is a sensible length", () => {
    expect(titleFromTranscript("Let us talk about the migration plan. Then budgets.")).toBe("Let us talk about the migration plan")
  })
  it("truncates long openers and falls back when empty", () => {
    expect(titleFromTranscript("a".repeat(100))).toHaveLength(58)
    expect(titleFromTranscript("   ")).toBe("Untitled meeting")
  })
})
