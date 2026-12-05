import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { ScriptedStt, ScriptedSttStream, type ScriptedLine } from "../../src/testing/index"
import { audio, listening, settle } from "../live/stt/support"

// Five words over two seconds of audio, so each takes 6,400 samples, which is 400 ms.
const QUESTION: ScriptedLine = { fromSample: 16_000, toSample: 48_000, text: "who owns the billing migration", turnEnd: true }
const QUESTION_WORDS = [
  { text: "who", startMs: 1000, endMs: 1400 },
  { text: "owns", startMs: 1400, endMs: 1800 },
  { text: "the", startMs: 1800, endMs: 2200 },
  { text: "billing", startMs: 2200, endMs: 2600 },
  { text: "migration", startMs: 2600, endMs: 3000 }
]
const ANSWER: ScriptedLine = { fromSample: 64_000, toSample: 67_200, text: "Priya does" }

/** What the listener should hear when the first `count` words of the question have passed. */
function question(count: number) {
  const words = QUESTION_WORDS.slice(0, count)
  return { text: words.map((word) => word.text).join(" "), startMs: 1000, endMs: words.at(-1)?.endMs, words }
}

/** A provider with one script, and the stream that plays it. */
function scripted(...lines: ScriptedLine[]) {
  const stt = new ScriptedStt({ scripts: [lines] })
  const { listener, heard } = listening()
  const stream = stt.open({ keyterms: ["Priya Raman"], listener })
  return { stt, stream, heard }
}

/** A stream that plays the question, has heard its first two words, and stays open when it is asked to finish. */
function heldAtFinish() {
  const stt = new ScriptedStt({ scripts: [[QUESTION]], holdFinish: true })
  const { listener, heard } = listening()
  const stream = stt.open({ keyterms: [], listener })
  stream.send(audio(0, 30_000))
  return { stream, heard }
}

describe("ScriptedStt", () => {
  test("passes for AssemblyAI with no limit on a stream's life, unless it is told otherwise", () => {
    const plain = new ScriptedStt()
    const told = new ScriptedStt({ name: "deepgram", maxStreamMs: 60_000 })

    expect([plain.name, plain.maxStreamMs]).toEqual(["assemblyai", undefined])
    expect([told.name, told.maxStreamMs]).toEqual(["deepgram", 60_000])
  })

  test("hands out a stream for each open and keeps them for the test, oldest first", () => {
    const stt = new ScriptedStt()
    const first = stt.open({ keyterms: ["Priya Raman"], listener: listening().listener })
    const second = stt.open({ keyterms: [], listener: listening().listener })

    expect(first).toBeInstanceOf(ScriptedSttStream)
    expect(stt.streams).toEqual([first, second])
    expect(stt.last()).toBe(second)
    expect([first.keyterms, second.keyterms]).toEqual([["Priya Raman"], []])
  })

  test("last throws while the code under test has opened no stream", () => {
    expect(() => new ScriptedStt().last()).toThrow("the code under test has not opened a stream")
  })

  test("hands back the stream of a number, counted from 0 in the order of opening, and throws for a number it has opened none under", () => {
    const stt = new ScriptedStt()
    const first = stt.open({ keyterms: [], listener: listening().listener })
    const second = stt.open({ keyterms: [], listener: listening().listener })

    expect([stt.stream(0), stt.stream(1)]).toEqual([first, second])
    expect(stt.stream(1)).toBe(second)
    expect(() => stt.stream(2)).toThrow("the code under test has opened 2 streams, so there is no stream 2")
    expect(() => stt.stream(-1)).toThrow(KurokoError)
  })

  test("throws from open the error the test has it refuse with, for as long as the test says, and counts no stream for it", () => {
    const stt = new ScriptedStt()
    const refusal = new TypeError("the request could not be made")
    stt.refuseWith(refusal)

    const thrown = [1, 2].map(() => {
      try {
        return stt.open({ keyterms: [], listener: listening().listener })
      } catch (err) {
        return err
      }
    })
    const whileRefusing = stt.streams.length
    stt.refuseWith(null)
    const opened = stt.open({ keyterms: [], listener: listening().listener })

    expect(thrown).toEqual([refusal, refusal])
    expect(thrown[0]).toBe(refusal)
    expect(whileRefusing).toBe(0)
    expect(stt.streams).toEqual([opened])
  })

  test("gives each stream the script of its place in the order of opening, and nothing to a stream past the last script", async () => {
    const stt = new ScriptedStt({ scripts: [[], [QUESTION]] })
    const microphone = listening()
    const system = listening()
    const reopened = listening()
    for (const { listener } of [microphone, system, reopened]) stt.open({ keyterms: [], listener }).send(audio(0, 48_000))
    await settle()

    expect(microphone.heard).toEqual([])
    expect(system.heard).toEqual([
      ["final", question(5)],
      ["turnEnd", 3000]
    ])
    expect(reopened.heard).toEqual([])
  })

  test.each([
    ["ends before it starts", [{ fromSample: 3_200, toSample: 3_200, text: "who" }]],
    ["starts before the audio does", [{ fromSample: -160, toSample: 3_200, text: "who" }]],
    ["has no words", [{ fromSample: 0, toSample: 3_200, text: "  " }]],
    ["starts before the line before it has ended", [QUESTION, { fromSample: 47_999, toSample: 50_000, text: "Priya does" }]]
  ])("refuses a script with a line that %s", (_label, script) => {
    expect(() => new ScriptedStt({ scripts: [script] })).toThrow(KurokoError)
    expect(() => new ScriptedStt({ scripts: [[], script] })).toThrow(/^scripted line \d cannot be played: samples \[/)
  })
})

describe("ScriptedSttStream", () => {
  test("plays its lines in step with the audio: a partial as each word passes, then the final line and its turn end", async () => {
    const { stream, heard } = scripted(QUESTION, ANSWER)
    for (let frame = 0; frame < 210; frame++) stream.send(audio(frame * 320, 320))
    await settle()

    const priya = { text: "Priya", startMs: 4000, endMs: 4100 }
    expect(heard).toEqual([
      ["partial", question(1)],
      ["partial", question(2)],
      ["partial", question(3)],
      ["partial", question(4)],
      ["final", question(5)],
      ["turnEnd", 3000],
      ["partial", { text: "Priya", startMs: 4000, endMs: 4100, words: [priya] }],
      ["final", { text: "Priya does", startMs: 4000, endMs: 4200, words: [priya, { text: "does", startMs: 4100, endMs: 4200 }] }]
    ])
  })

  test("says nothing of a word until its last sample has been sent, nor of a line until its own has", async () => {
    const { stream, heard } = scripted(QUESTION)
    stream.send(audio(0, 22_399))
    await settle()
    const beforeTheFirstWordEnds = [...heard]
    stream.send(audio(22_399, 1))
    await settle()
    const afterTheFirstWord = [...heard]
    stream.send(audio(22_400, 25_599))
    await settle()
    const beforeTheLineEnds = heard.map(([call]) => call)
    stream.send(audio(47_999, 1))
    await settle()

    expect(beforeTheFirstWordEnds).toEqual([])
    expect(afterTheFirstWord).toEqual([["partial", question(1)]])
    expect(beforeTheLineEnds).toEqual(["partial", "partial"])
    expect(heard.slice(2)).toEqual([
      ["final", question(5)],
      ["turnEnd", 3000]
    ])
  })

  test("never calls the listener from inside send, as no real stream does", async () => {
    const { stream, heard } = scripted(QUESTION)
    stream.send(audio(0, 48_000))
    const insideTheCall = [...heard]
    await settle()

    expect(insideTheCall).toEqual([])
    expect(heard).toHaveLength(2)
  })

  test("gives one partial for the words that one stretch of audio passes, and a line's final alone when it passes the whole", async () => {
    const { stream, heard } = scripted(QUESTION, ANSWER)
    stream.send(audio(0, 36_000))
    stream.send(audio(36_000, 34_000))
    await settle()

    expect(heard).toEqual([
      ["partial", question(3)],
      ["final", question(5)],
      ["turnEnd", 3000],
      [
        "final",
        {
          text: "Priya does",
          startMs: 4000,
          endMs: 4200,
          words: [
            { text: "Priya", startMs: 4000, endMs: 4100 },
            { text: "does", startMs: 4100, endMs: 4200 }
          ]
        }
      ]
    ])
  })

  test("keeps every sample it was sent, in order, in copies of its own", () => {
    const { stream } = scripted(QUESTION)
    const buffer = audio(0, 320)
    stream.send(buffer)
    buffer.fill(7)
    stream.send(audio(320, 500))
    stream.send(new Int16Array(0))
    stream.send(audio(820, 180))

    expect(Array.from(stream.samples)).toEqual(Array.from(audio(0, 1_000)))
  })

  test("keeps the key terms it was opened with until they are replaced", () => {
    const { stream } = scripted()
    const atFirst = stream.keyterms
    stream.updateKeyterms(["Tomas Lindqvist", "billing migration"])

    expect(atFirst).toEqual(["Priya Raman"])
    expect(stream.keyterms).toEqual(["Tomas Lindqvist", "billing migration"])
  })

  test("finish makes the words heard of a line under way its last words, then closes; it resolves once closed was heard", async () => {
    const { stream, heard } = scripted(QUESTION)
    stream.send(audio(0, 30_000))
    const finished = stream.finish()
    const insideTheCall = [...heard]
    await finished

    expect(insideTheCall).toEqual([])
    expect(heard).toEqual([["partial", question(2)], ["final", question(2)], ["closed"]])
    expect(stream.state).toBe("finished")
  })

  test("finish with no line under way closes with nothing more said", async () => {
    const { stream, heard } = scripted(QUESTION, ANSWER)
    stream.send(audio(0, 50_000))
    await stream.finish()

    expect(heard.map(([call]) => call)).toEqual(["final", "turnEnd", "closed"])
  })

  test("abort closes once the call has returned, with no last words and nothing of what the audio had just earned", async () => {
    const { stream, heard } = scripted(QUESTION)
    stream.send(audio(0, 30_000))
    stream.abort()
    stream.abort()
    const insideTheCall = [...heard]
    await settle()

    expect(insideTheCall).toEqual([])
    expect(heard).toEqual([["closed"]])
    expect(stream.state).toBe("aborted")
  })

  test("abort while it finishes ends it there, and the finish resolves", async () => {
    const { stream, heard } = scripted(QUESTION)
    stream.send(audio(0, 30_000))
    const finished = stream.finish()
    stream.abort()
    await finished

    expect(heard).toEqual([["closed"]])
    expect(stream.state).toBe("aborted")
  })

  test("a finish that is held stays open until the test closes the stream: then its last words, and closed", async () => {
    const { stream, heard } = heldAtFinish()
    let resolved = false
    const finished = stream.finish().then(() => {
      resolved = true
    })
    await settle()
    const whileHeld = { heard: heard.map(([call]) => call), resolved, state: stream.state }
    stream.send(audio(30_000, 18_000))
    stream.close()
    const atTheClose = [...heard]
    await finished

    expect(whileHeld).toEqual({ heard: ["partial"], resolved: false, state: "finished" })
    expect(atTheClose).toEqual([["partial", question(2)], ["final", question(2)], ["closed"]])
    expect([heard.length, stream.samples.length]).toEqual([3, 30_000])
  })

  test("a failure while a stream finishes closes it with no error and no last words, as a real stream's does", async () => {
    const { stream, heard } = heldAtFinish()
    const finished = stream.finish()
    await settle()
    stream.fail("rate_limited", 429)
    await finished

    expect(heard).toEqual([["partial", question(2)], ["closed"]])
    expect(stream.state).toBe("finished")
  })

  test("a held finish can still be aborted, which closes the stream with no last words", async () => {
    const { stream, heard } = heldAtFinish()
    const finished = stream.finish()
    await settle()
    stream.abort()
    await finished

    expect(heard).toEqual([["partial", question(2)], ["closed"]])
    expect(stream.state).toBe("aborted")
  })

  test("close fails an open stream as unavailable at once, as a connection that drops does", () => {
    const { stream, heard } = scripted(QUESTION)
    stream.send(audio(0, 30_000))
    stream.close()

    expect(heard).toEqual([
      ["closed", { failure: "unavailable", code: undefined, message: "assemblyai speech-to-text failed: unavailable" }]
    ])
    expect(stream.state).toBe("failed")
  })

  test("fail ends the stream at once with the failure the test chose, and as unavailable when it chose none", () => {
    const refused = scripted(QUESTION)
    refused.stream.fail("auth", 401)
    const stt = new ScriptedStt({ name: "deepgram" })
    const dropped = listening()
    stt.open({ keyterms: [], listener: dropped.listener }).fail()

    expect(refused.heard).toEqual([["closed", { failure: "auth", code: 401, message: "assemblyai speech-to-text failed: auth (401)" }]])
    expect(dropped.heard).toEqual([
      ["closed", { failure: "unavailable", code: undefined, message: "deepgram speech-to-text failed: unavailable" }]
    ])
    expect(refused.stream.state).toBe("failed")
  })

  test("a stream that is over takes nothing more: no audio, no key terms, no second closed, whatever ended it", async () => {
    const failed = scripted(QUESTION)
    failed.stream.send(audio(0, 30_000))
    failed.stream.fail()
    const finished = scripted(QUESTION)
    await finished.stream.finish()
    const aborted = scripted(QUESTION)
    aborted.stream.abort()
    for (const { stream } of [failed, finished, aborted]) {
      stream.send(audio(0, 48_000))
      stream.updateKeyterms(["Tomas Lindqvist"])
      stream.abort()
      await stream.finish()
    }
    await settle()

    expect([failed, finished, aborted].map(({ heard }) => heard.map(([call]) => call))).toEqual([["closed"], ["closed"], ["closed"]])
    expect([failed, finished, aborted].map(({ stream }) => [stream.samples.length, stream.keyterms, stream.state])).toEqual([
      [30_000, ["Priya Raman"], "failed"],
      [0, ["Priya Raman"], "finished"],
      [0, ["Priya Raman"], "aborted"]
    ])
  })

  test("refuses to close or fail a stream that is already over, or that the code under test aborted", async () => {
    const finished = scripted(QUESTION)
    void finished.stream.finish()
    const failed = scripted(QUESTION)
    failed.stream.fail()
    await settle()
    const aborted = scripted(QUESTION)
    aborted.stream.abort()

    expect(() => finished.stream.fail()).toThrow("the stream is finished, so the provider cannot fail it")
    expect(() => finished.stream.close()).toThrow("the stream is finished, so the provider cannot close it")
    expect(() => failed.stream.close()).toThrow("the stream is failed, so the provider cannot close it")
    expect(() => aborted.stream.fail("auth")).toThrow("the stream is aborted, so the provider cannot fail it")
    expect(() => aborted.stream.close()).toThrow("the stream is aborted, so the provider cannot close it")
  })
})

describe("a ScriptedSttStream that the test has say something at once", () => {
  /** A stream with no script that has been sent three seconds of audio. */
  function sentThreeSeconds(holdFinish = false) {
    const stt = new ScriptedStt({ holdFinish })
    const { listener, heard } = listening()
    const stream = stt.open({ keyterms: [], listener })
    stream.send(audio(0, 48_000))
    return { stream, heard }
  }

  test("says words in progress and a finished line, each word timed by its even share of the span", () => {
    const { stream, heard } = sentThreeSeconds()

    stream.partial("who owns the", 1_000, 1_100)
    stream.final("who  owns the billing\nmigration", 1_000, 3_000)

    expect(heard).toEqual([
      [
        "partial",
        {
          text: "who owns the",
          startMs: 1000,
          endMs: 1100,
          words: [
            { text: "who", startMs: 1000, endMs: 1033 },
            { text: "owns", startMs: 1033, endMs: 1067 },
            { text: "the", startMs: 1067, endMs: 1100 }
          ]
        }
      ],
      ["final", { ...question(5), text: "who  owns the billing\nmigration" }]
    ])
  })

  test("takes the times of the words from the test when it gives them, and gives none for a provider that gives none", () => {
    const { stream, heard } = sentThreeSeconds()
    const words = [
      { text: "Who", startMs: 1010, endMs: 1390 },
      { text: "owns?", startMs: 1420, endMs: 1800 }
    ]

    stream.final("Who owns?", 1_000, 1_800, words)
    stream.partial("the billing migration", 1_800, 3_000, [])

    expect(heard).toEqual([
      ["final", { text: "Who owns?", startMs: 1000, endMs: 1800, words }],
      ["partial", { text: "the billing migration", startMs: 1800, endMs: 3000, words: [] }]
    ])
  })

  test("says the end of a turn, and how much of the audio it was sent it let go of while its connection was made", () => {
    const { stream, heard } = sentThreeSeconds()

    stream.dropped(16_000)
    stream.turnEnd(3_000)

    expect(heard).toEqual([
      ["dropped", 16_000],
      ["turnEnd", 3000]
    ])
  })

  test("refuses what it cannot have heard: a span that ends after the audio it was sent, begins before it, or runs backwards", () => {
    const { stream, heard } = sentThreeSeconds()
    const lateWord = [{ text: "who", startMs: 0, endMs: 3_200 }]

    expect(() => stream.final("who owns", 2_500, 3_001)).toThrow(
      "the stream was sent 3000 ms of audio, so the provider cannot say a line from 2500 to 3001 ms"
    )
    expect(() => stream.partial("who owns", -1, 400)).toThrow(
      "the stream was sent 3000 ms of audio, so the provider cannot say words from -1 to 400 ms"
    )
    expect(() => stream.partial("who owns", 600, 500)).toThrow(KurokoError)
    expect(() => stream.final("who owns", 0, 900, lateWord)).toThrow(
      "the stream was sent 3000 ms of audio, so the provider cannot say a line from 0 to 3200 ms"
    )
    expect(() => stream.turnEnd(3_001)).toThrow("the stream was sent 3000 ms of audio, so the provider cannot end a turn at 3001 ms")
    expect(() => stream.dropped(48_001)).toThrow(KurokoError)
    expect(heard).toEqual([])
  })

  test("says its last words while it finishes, held or not, and nothing once it has closed", async () => {
    const held = sentThreeSeconds(true)
    void held.stream.finish()
    await settle()
    held.stream.final("who owns", 1_000, 1_800)
    held.stream.close()
    const closing = sentThreeSeconds()
    const finished = closing.stream.finish()
    closing.stream.final("who owns", 1_000, 1_800)
    await finished

    expect(held.heard.map(([call]) => call)).toEqual(["final", "closed"])
    expect(closing.heard.map(([call]) => call)).toEqual(["final", "closed"])
    expect(() => held.stream.final("the billing migration", 1_800, 3_000)).toThrow(
      "the stream is finished, so the provider cannot say a line on it"
    )
    expect(() => closing.stream.turnEnd(3_000)).toThrow("the stream is finished, so the provider cannot end a turn on it")
  })

  test("says nothing once it has failed, or the code under test has aborted it", async () => {
    const failed = sentThreeSeconds()
    failed.stream.fail()
    const aborted = sentThreeSeconds()
    aborted.stream.abort()

    expect(() => failed.stream.partial("who owns", 1_000, 1_800)).toThrow("the stream is failed, so the provider cannot say words on it")
    expect(() => aborted.stream.final("who owns", 1_000, 1_800)).toThrow("the stream is aborted, so the provider cannot say a line on it")
    expect(() => aborted.stream.dropped(16_000)).toThrow("the stream is aborted, so the provider cannot let go of audio on it")
    await settle()
    expect([failed.heard, aborted.heard].map((heard) => heard.map(([call]) => call))).toEqual([["closed"], ["closed"]])
  })
})
