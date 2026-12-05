import { describe, expect, test } from "vitest"
import { ECHO_HOLD_MS, EchoFilter, wordsOf, type EchoLine, type EchoVerdict } from "../../src/live/echo"
import { timed } from "./support"

type Side = EchoLine["channel"]

/**
 * One line as a stream says it: when it arrived, who said it, the words, their own times on the audio clock, whether it is
 * finished, and whether each word comes with a time of its own.
 */
type Said = [arrived: number, channel: Side, text: string, times: [startMs: number, endMs: number], final?: boolean, wordTimes?: boolean]

/** A line as the filter is fed it; with `wordTimes` each word has its own time, the line's shared out evenly among them. */
function line(channel: Side, text: string, [startMs, endMs]: [number, number], final = false, wordTimes = false): EchoLine {
  return { channel, text, final, startMs, endMs, words: wordTimes ? timed(text, startMs, endMs) : null }
}

/** The verdicts a filter lets go of: those of the lines whose wait is over at `now`, or of every line it holds when `all`. */
function released<Line extends EchoLine>(filter: EchoFilter<Line>, now: number, all = false): EchoVerdict<Line>[] {
  const verdicts: EchoVerdict<Line>[] = []
  filter.release(now, all, (verdict) => void verdicts.push(verdict))
  return verdicts
}

/** Feeds a timeline, then lets every held microphone line be judged. */
function run(timeline: Said[]): [string, boolean][] {
  const filter = new EchoFilter()
  for (const [arrived, channel, text, times, final, wordTimes] of timeline) {
    filter.feed(line(channel, text, times, final, wordTimes), arrived)
  }
  return released(filter, Number.MAX_SAFE_INTEGER).map(({ line: judged, echo }) => [judged.text, echo])
}

describe("wordsOf", () => {
  test("compares words without case or punctuation", () => {
    expect(wordsOf("So, what's Kafka FOR?")).toEqual(["so", "whats", "kafka", "for"])
  })
})

describe("the echo filter", () => {
  test("marks a line that repeats the other side while they speak, even when the microphone mishears a word", () => {
    const verdicts = run([
      [1_000, "system", "So what is", [400, 900]],
      [1_500, "system", "So what is Kafka used for", [400, 1_400]],
      [1_800, "microphone", "so what is calf ka used for", [450, 1_500], true],
      [2_200, "system", "So what is Kafka used for in your team?", [400, 2_100], true]
    ])

    expect(verdicts).toEqual([["so what is calf ka used for", true]])
  })

  test("waits for their words that arrive just after the microphone's line", () => {
    // The two channels are transcribed apart, so the other side's last words can come a moment after the microphone's.
    const filter = new EchoFilter()
    filter.feed(line("system", "Yeah", [800, 950]), 1_000)
    filter.feed(line("microphone", "yeah exactly right", [820, 1_300], true), 1_300)
    const beforeTheirs = released(filter, 1_300 + ECHO_HOLD_MS - 1)
    filter.feed(line("system", "Yeah, exactly right.", [800, 1_280], true), 1_350)

    expect(beforeTheirs).toEqual([])
    expect(released(filter, 1_300 + ECHO_HOLD_MS).map(({ line: judged, echo }) => [judged.text, echo])).toEqual([
      ["yeah exactly right", true]
    ])
  })

  test("holds a finished microphone line for a second from its arrival, in order", () => {
    const filter = new EchoFilter()
    filter.feed(line("microphone", "first line", [200, 900], true), 1_000)
    filter.feed(line("microphone", "second line", [950, 1_300], true), 1_400)

    expect(filter.nextRelease()).toBe(2_000)
    expect(released(filter, 1_999)).toEqual([])
    expect(released(filter, 2_000).map(({ line: judged }) => judged.text)).toEqual(["first line"])
    expect(released(filter, 0, true).map(({ line: judged }) => judged.text)).toEqual(["second line"])
    expect(filter.nextRelease()).toBeNull()
  })

  test("keeps a line that could not be stored, and the lines after it, for the next time it is asked", () => {
    const filter = new EchoFilter()
    for (const [text, startMs] of [
      ["first line here", 200],
      ["second line here", 1_000],
      ["third line here", 1_800]
    ] as const) {
      filter.feed(line("microphone", text, [startMs, startMs + 700], true), 2_000)
    }
    const stored: string[] = []
    const refusingTheSecond = ({ line: judged }: EchoVerdict<EchoLine>): void => {
      if (judged.text.startsWith("second")) throw new Error("the database is full")
      stored.push(judged.text)
    }

    expect(() => filter.release(0, true, refusingTheSecond)).toThrow("the database is full")
    const leftWaiting = filter.waiting().map((waiting) => waiting.text)

    expect(stored).toEqual(["first line here"])
    expect(leftWaiting).toEqual(["second line here", "third line here"])
    expect(filter.nextRelease()).toBe(2_000 + ECHO_HOLD_MS)
    expect(released(filter, 0, true).map(({ line: judged }) => judged.text)).toEqual(["second line here", "third line here"])
    expect(filter.waiting()).toEqual([])
  })

  test("has let go of a line by the time it hands it over: whatever that sets off finds only the lines still to come", () => {
    const filter = new EchoFilter()
    filter.feed(line("microphone", "first line here", [200, 900], true), 1_000)
    filter.feed(line("microphone", "second line here", [1_000, 1_700], true), 1_000)
    const seen: string[][] = []

    filter.release(0, true, () => void seen.push(filter.waiting().map((waiting) => waiting.text)))

    expect(seen).toEqual([["second line here"], []])
  })

  test("hands back the very line it was fed, so whatever else the line carries comes through the wait", () => {
    const filter = new EchoFilter<EchoLine & { tag: string }>()
    const fed = { ...line("microphone", "we ship on Monday", [0, 900], true), tag: "carried" }
    filter.feed(fed, 1_000)

    expect(released(filter, 0, true)[0]?.line).toBe(fed)
  })

  test("says at once when the microphone's words in progress already look like an echo", () => {
    const filter = new EchoFilter()
    filter.feed(line("system", "So what is Kafka", [400, 1_000]), 1_000)

    expect(filter.feed(line("microphone", "so what is", [450, 900]), 1_200)).toBe(true)
    expect(filter.feed(line("microphone", "so what is my team doing", [450, 1_300]), 1_300)).toBe(false)
  })

  test("never calls the other side's own words an echo, in progress or finished", () => {
    const filter = new EchoFilter()
    filter.feed(line("system", "Our deadline is Friday", [400, 1_000], true), 1_000)

    expect(filter.feed(line("system", "Our deadline is Friday", [400, 1_000]), 1_100)).toBe(false)
    expect(filter.feed(line("system", "Our deadline is Friday", [400, 1_000], true), 1_200)).toBe(false)
    expect(released(filter, 0, true)).toEqual([])
  })

  test("keeps what the microphone hears over them when the words differ", () => {
    const verdicts = run([
      [1_000, "system", "So what is Kafka used for in your team?", [300, 1_900]],
      [1_400, "microphone", "we mostly use it for billing events", [600, 1_350], true]
    ])

    expect(verdicts).toEqual([["we mostly use it for billing events", false]])
  })

  test("keeps a repeat said after they finished", () => {
    const verdicts = run([
      [1_000, "system", "What is Kafka used for", [200, 900]],
      [2_000, "system", "What is Kafka used for", [200, 1_600], true],
      [5_000, "microphone", "what is kafka used for", [3_800, 4_900], true]
    ])

    expect(verdicts).toEqual([["what is kafka used for", false]])
  })

  test("needs the words in the same order", () => {
    const verdicts = run([
      [1_000, "system", "billing events go through Kafka first", [200, 950]],
      [1_300, "microphone", "first kafka through go events billing", [250, 1_250], true]
    ])

    expect(verdicts).toEqual([["first kafka through go events billing", false]])
  })

  test("marks a line of three words only when every one of them matches", () => {
    const verdicts = run([
      [1_000, "system", "Yeah, exactly right", [700, 1_300]],
      [1_400, "microphone", "yeah exactly right", [720, 1_350], true],
      [1_500, "microphone", "yeah exactly wrong", [1_360, 1_480], true]
    ])

    expect(verdicts).toEqual([
      ["yeah exactly right", true],
      ["yeah exactly wrong", false]
    ])
  })

  // A short answer is made of the question's own words, and comes right after it: with headphones on, no echo exists at all.
  test("never calls a line of one or two words an echo, however exactly it repeats theirs: the user's own short answer stays the user's", () => {
    const verdicts = run([
      [3_600, "system", "Are we still shipping the migration on Friday?", [1_000, 3_000], true],
      [4_400, "microphone", "Friday.", [3_300, 3_800], true],
      [5_000, "system", "Yeah, exactly", [4_700, 5_000], true],
      [5_100, "microphone", "yeah exactly", [4_720, 5_050], true],
      [30_600, "system", "Yes, I looked at the numbers last night and nobody needs to stay late.", [10_000, 30_000], true],
      [31_100, "microphone", "Yes.", [30_200, 30_500], true]
    ])

    expect(verdicts).toEqual([
      ["Friday.", false],
      ["yeah exactly", false],
      ["Yes.", false]
    ])
  })

  test("judges each microphone line from its own start", () => {
    const verdicts = run([
      [1_000, "system", "Our deadline is Friday", [300, 950], true],
      [1_200, "microphone", "our deadline is friday", [330, 1_000], true],
      [6_000, "microphone", "our deadline is friday", [5_200, 5_900], true]
    ])

    expect(verdicts.map(([, echo]) => echo)).toEqual([true, false])
  })
})

describe("the echo filter on the audio clock", () => {
  test("goes by when a line was said, not by when it arrived: their words that arrive seconds late still mark the echo of them", () => {
    const verdicts = run([
      [1_300, "microphone", "the rollout starts on Monday", [300, 1_250], true],
      [4_000, "system", "The rollout starts on Monday.", [280, 1_200], true]
    ])

    expect(verdicts).toEqual([["the rollout starts on Monday", true]])
  })

  test("keeps a line that arrives together with their words when it was said well after them", () => {
    const verdicts = run([
      [5_000, "system", "The rollout starts on Monday.", [280, 1_200], true],
      [5_000, "microphone", "the rollout starts on Monday", [3_000, 3_900], true]
    ])

    expect(verdicts).toEqual([["the rollout starts on Monday", false]])
  })

  test("looks for their words no further than half a second before and after a line", () => {
    const repeat = (startMs: number, endMs: number): boolean | undefined =>
      run([
        [9_000, "system", "Our deadline is Friday", [2_000, 3_000], true],
        [9_000, "microphone", "our deadline is friday", [startMs, endMs], true]
      ])[0]?.[1]

    expect(repeat(3_500, 4_400)).toBe(true)
    expect(repeat(3_501, 4_400)).toBe(false)
    expect(repeat(900, 1_500)).toBe(true)
    expect(repeat(900, 1_499)).toBe(false)
  })

  test("compares with their words in progress as far as those have come", () => {
    const filter = new EchoFilter()
    filter.feed(line("system", "Our deadline", [2_000, 2_600]), 3_000)
    filter.feed(line("microphone", "our deadline is friday", [2_050, 3_100], true), 3_200)
    const early = released(filter, 0, true).map(({ echo }) => echo)
    filter.feed(line("system", "Our deadline is Friday", [2_000, 3_050]), 3_300)
    filter.feed(line("microphone", "our deadline is friday", [2_050, 3_100], true), 3_400)

    expect(early).toEqual([false])
    expect(released(filter, 0, true).map(({ echo }) => echo)).toEqual([true])
  })

  test("forgets their finished lines once they lie ten seconds behind what they said last", () => {
    const verdicts = run([
      [1_000, "system", "Our deadline is Friday", [300, 950], true],
      [12_000, "system", "Moving on to the budget", [10_951, 11_900], true],
      [12_100, "microphone", "our deadline is friday", [330, 1_000], true]
    ])

    expect(verdicts).toEqual([["our deadline is friday", false]])
  })

  // The other side goes on speaking: their next words have come by the time the microphone's echo of a line is finished.
  test("keeps their finished lines while they go on speaking: an echo that is finished after their next words began is still marked", () => {
    const verdicts = run([
      [1_000, "system", "Our deadline is Friday", [300, 950], true],
      [2_600, "system", "Moving on to", [1_800, 2_500]],
      [2_700, "microphone", "our deadline is friday", [330, 1_000], true]
    ])

    expect(verdicts).toEqual([["our deadline is friday", true]])
  })

  test("keeps their finished lines for ten seconds of what they say after them, and not a millisecond longer", () => {
    const echoOfTheirFirst = (theirLatestEndMs: number): boolean | undefined =>
      run([
        [1_000, "system", "Our deadline is Friday", [300, 950], true],
        [12_000, "system", "Moving on to the budget", [10_000, theirLatestEndMs]],
        [12_100, "microphone", "our deadline is friday", [330, 1_000], true]
      ])[0]?.[1]

    expect(echoOfTheirFirst(10_950)).toBe(true)
    expect(echoOfTheirFirst(10_951)).toBe(false)
  })

  // A recording played at once delivers a whole meeting before any wait is over: each line is still judged by its own moment.
  test("keeps their lines for as long as a microphone line said around them still waits, however far they have gone on since", () => {
    const verdicts = run([
      [1_000, "system", "Our deadline is Friday", [300, 950], true],
      [1_000, "microphone", "our deadline is friday", [330, 1_000], true],
      [1_000, "system", "Moving on to the budget", [10_951, 11_900], true],
      [1_000, "system", "Nobody has counted the herons", [30_000, 31_000], true],
      [1_000, "microphone", "moving on to the budget", [40_000, 41_000], true]
    ])

    expect(verdicts).toEqual([
      ["our deadline is friday", true],
      ["moving on to the budget", false]
    ])
  })
})

// A stream gives each word a time of its own. A client that sends the words it heard itself may give none.
describe("the echo filter on the times of their words", () => {
  const LONG = "Yes I looked at the numbers last night and nobody needs to stay late"

  test("compares a line with the words they said around it, not with all of a long line of theirs that ends near it", () => {
    const verdicts = run([
      [30_600, "system", LONG, [10_000, 30_000], true, true],
      [32_000, "microphone", "I looked at the numbers", [30_200, 31_400], true]
    ])

    expect(verdicts).toEqual([["I looked at the numbers", false]])
  })

  test("marks the echo of words that lie in the middle of a long line of theirs, by when those words were said", () => {
    // Of the fourteen words, "I looked at the numbers" are the second to the sixth: said from 11.4 to 18.6 s.
    const verdicts = run([
      [30_600, "system", LONG, [10_000, 30_000], true, true],
      [30_700, "microphone", "i looked at the numbers", [11_500, 18_700], true]
    ])

    expect(verdicts).toEqual([["i looked at the numbers", true]])
  })

  test("goes by the whole line of theirs when its words came without times", () => {
    const verdicts = run([
      [30_600, "system", LONG, [10_000, 30_000], true],
      [32_000, "microphone", "I looked at the numbers", [30_200, 31_400], true]
    ])

    expect(verdicts).toEqual([["I looked at the numbers", true]])
  })

  test("takes a word of theirs that their provider wrote as two for both", () => {
    const filter = new EchoFilter()
    const theirs = [
      { text: "The", startMs: 1_000, endMs: 1_200 },
      { text: "read-only", startMs: 1_250, endMs: 1_900 },
      { text: "window", startMs: 1_950, endMs: 2_400 }
    ]
    filter.feed({ ...line("system", "The read-only window", [1_000, 2_400], true), words: theirs }, 3_000)
    filter.feed(line("microphone", "the read only window", [1_050, 2_450], true), 3_100)

    expect(released(filter, 0, true).map(({ echo }) => echo)).toEqual([true])
  })
})

describe("the echo filter and a microphone line that is still being said", () => {
  const FIRST = "The read-only window starts at ten in the evening on the twenty-first"
  const SECOND = "and the final backfill runs right after it so that nobody has to stay late"
  // What the microphone makes of the two, in one line: every word of theirs, as its own provider writes them.
  const BOTH = `${wordsOf(FIRST).join(" ")} ${SECOND}`

  // One line of the microphone can take in several of theirs: a provider that ends a line with the speaker's turn gives such lines.
  test("keeps their lines from the start of that line on, however far they have gone on since: a long line that repeats several of theirs is marked", () => {
    const filter = new EchoFilter()
    filter.feed(line("microphone", "the read only", [100, 1_900]), 2_000)
    filter.feed(line("system", FIRST, [0, 8_000], true), 8_600)
    filter.feed(line("microphone", "the read only window starts at ten in the evening on the twenty first", [100, 8_100]), 8_700)
    filter.feed(line("system", "and the final backfill runs right after it", [9_000, 15_000]), 15_100)
    filter.feed(line("microphone", `${wordsOf(FIRST).join(" ")} and the final backfill runs right`, [100, 14_000]), 15_200)
    // Their second line has now gone on more than ten seconds past the end of their first.
    filter.feed(line("system", "and the final backfill runs right after it so that nobody", [9_000, 18_500]), 18_600)
    filter.feed(line("system", SECOND, [9_000, 20_000], true), 20_600)
    filter.feed(line("microphone", BOTH, [100, 20_100], true), 20_700)

    expect(released(filter, 0, true).map(({ line: judged, echo }) => [judged.text, echo])).toEqual([[BOTH, true]])
  })

  test("keeps them no longer once they have gone on ten seconds past the last that was heard of that line", () => {
    const verdicts = run([
      [900, "microphone", "our deadline", [330, 800]],
      [1_000, "system", "Our deadline is Friday", [300, 950], true],
      [12_000, "system", "Moving on to the budget", [10_951, 11_900], true],
      [12_100, "microphone", "our deadline is friday", [330, 1_000], true]
    ])

    expect(verdicts).toEqual([["our deadline is friday", false]])
  })
})

// A stream that is reopened hears its channel's last seconds again, and takes them little faster than they were said.
describe("the echo filter while the other side's stream runs behind", () => {
  test("holds a line its usual wait and as much longer as their stream is behind: their late words still mark the echo", () => {
    const filter = new EchoFilter(() => 3_600)
    filter.feed(line("microphone", "the heron budget is approved", [9_050, 10_550], true), 11_000)

    const atItsUsualTime = released(filter, 11_000 + ECHO_HOLD_MS)
    filter.feed(line("system", "The heron budget is approved.", [9_000, 10_500], true), 14_000)
    const justBefore = released(filter, 11_000 + 3_600 + ECHO_HOLD_MS - 1)

    expect(filter.nextRelease()).toBe(11_000 + 3_600 + ECHO_HOLD_MS)
    expect([atItsUsualTime, justBefore]).toEqual([[], []])
    expect(released(filter, 11_000 + 3_600 + ECHO_HOLD_MS).map(({ line: judged, echo }) => [judged.text, echo])).toEqual([
      ["the heron budget is approved", true]
    ])
  })

  test("asks how far behind their stream is for each line by itself, and goes by a line's own arrival once it has caught up", () => {
    const filter = new EchoFilter((said) => (said.endMs < 20_000 ? 3_600 : 0))
    filter.feed(line("microphone", "we ship on Monday", [39_000, 40_000], true), 40_400)

    expect(filter.nextRelease()).toBe(40_400 + ECHO_HOLD_MS)
    expect(released(filter, 40_400 + ECHO_HOLD_MS)).toHaveLength(1)
  })

  test("holds every line while nobody can say when their stream will hear again, until it is told to let all of them go", () => {
    const filter = new EchoFilter(() => Infinity)
    filter.feed(line("microphone", "we ship on Monday", [200, 900], true), 1_000)

    expect(filter.nextRelease()).toBe(Infinity)
    expect(released(filter, Number.MAX_SAFE_INTEGER)).toEqual([])
    expect(released(filter, 0, true).map(({ line: judged }) => judged.text)).toEqual(["we ship on Monday"])
  })
})
