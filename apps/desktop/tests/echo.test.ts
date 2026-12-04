import { describe, expect, it } from "vitest"
import { ECHO_WINDOW_MS, EchoFilter, wordsOf } from "../src/main/services/echo"
import type { Channel, TranscriptEvent } from "../src/shared/types"

const event = (channel: Channel, text: string, isFinal: boolean): TranscriptEvent => ({
  text,
  isFinal,
  speechFinal: isFinal,
  confidence: 1,
  speaker: null,
  channel
})

/** Feeds a timeline of [ms, side, text, final?], then lets every held "you" line be judged. */
function run(timeline: Array<[number, Channel, string, boolean?]>): Array<[string, boolean]> {
  const filter = new EchoFilter()
  const verdicts: Array<[string, boolean]> = []
  for (const [at, side, text, final = false] of timeline) filter.feed(event(side, text, final), at)
  for (const { event: line, echo } of filter.release(Number.MAX_SAFE_INTEGER)) verdicts.push([line.text, echo])
  return verdicts
}

describe("echo filter", () => {
  it("compares words without case or punctuation", () => {
    expect(wordsOf("So, what's Kafka FOR?")).toEqual(["so", "whats", "kafka", "for"])
  })

  it("drops a line that repeats the other side while they speak, even when the mic mishears a word", () => {
    const verdicts = run([
      [1_000, "them", "So what is"],
      [1_500, "them", "So what is Kafka used for"],
      [1_800, "you", "so what is calf ka used for", true],
      [2_200, "them", "So what is Kafka used for in your team?", true]
    ])
    expect(verdicts).toEqual([["so what is calf ka used for", true]])
  })

  it("waits for their words that arrive just after your line ends", () => {
    // The two sides are transcribed apart, so the other side's last words can come a moment after yours.
    const verdicts = run([
      [1_000, "them", "Yeah"],
      [1_100, "you", "yeah exactly", true],
      [1_150, "them", "Yeah, exactly.", true]
    ])
    expect(verdicts).toEqual([["yeah exactly", true]])
  })

  it("holds your finished line until the window has passed, in order", () => {
    const filter = new EchoFilter()
    filter.feed(event("you", "first line", true), 1_000)
    filter.feed(event("you", "second line", true), 1_400)
    expect(filter.nextRelease()).toBe(1_000 + ECHO_WINDOW_MS)
    expect(filter.release(1_000 + ECHO_WINDOW_MS - 1)).toEqual([])
    expect(filter.release(1_000 + ECHO_WINDOW_MS).map((r) => r.event.text)).toEqual(["first line"])
    expect(filter.release(0, true).map((r) => r.event.text)).toEqual(["second line"])
    expect(filter.nextRelease()).toBeNull()
  })

  it("says at once when your words in progress already look like an echo", () => {
    const filter = new EchoFilter()
    filter.feed(event("them", "So what is Kafka", false), 1_000)
    expect(filter.feed(event("you", "so what is", false), 1_200)).toBe(true)
    expect(filter.feed(event("you", "so what is my team doing", false), 1_300)).toBe(false)
  })

  it("keeps what you say over them when the words differ", () => {
    const verdicts = run([
      [1_000, "them", "So what is Kafka used for in your team?"],
      [1_400, "you", "we mostly use it for billing events", true]
    ])
    expect(verdicts).toEqual([["we mostly use it for billing events", false]])
  })

  it("keeps a repeat you say after they finished", () => {
    const verdicts = run([
      [1_000, "them", "What is Kafka used for"],
      [2_000, "them", "What is Kafka used for", true],
      [5_000, "you", "what is kafka used for", true]
    ])
    expect(verdicts).toEqual([["what is kafka used for", false]])
  })

  it("needs the words in the same order", () => {
    const verdicts = run([
      [1_000, "them", "billing events go through Kafka first"],
      [1_300, "you", "first kafka through go events billing", true]
    ])
    expect(verdicts).toEqual([["first kafka through go events billing", false]])
  })

  it("drops a short line only when every word matches", () => {
    const verdicts = run([
      [1_000, "them", "Yeah, exactly"],
      [1_100, "you", "yeah exactly", true],
      [1_200, "you", "yeah right", true]
    ])
    expect(verdicts).toEqual([
      ["yeah exactly", true],
      ["yeah right", false]
    ])
  })

  it("judges each of your lines from its own start", () => {
    const verdicts = run([
      [1_000, "them", "Our deadline is Friday", true],
      [1_200, "you", "our deadline is friday", true],
      [6_000, "you", "our deadline is friday", true]
    ])
    expect(verdicts.map(([, echo]) => echo)).toEqual([true, false])
  })
})
