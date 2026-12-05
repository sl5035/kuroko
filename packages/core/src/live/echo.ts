import type { MeetingChannel, MeetingWord } from "../store/meetings"

/** Share of a microphone line's words that must reappear, in the same order, in what the system channel said around it. */
export const ECHO_MATCH = 0.7
/** The fewest words an echo holds: a word or two of the user's own, such as a short answer, repeat the other side's by chance. */
export const ECHO_MIN_WORDS = 3
/** How far before and after a microphone line to look for system speech, on the audio clock both channels share. */
export const ECHO_WINDOW_MS = 500
/** How long a finished microphone line waits, at the least, for system speech of the same moment that is still on its way. */
export const ECHO_HOLD_MS = 1000
/** How far behind the newest system speech finished system lines are kept to compare against. */
const SYSTEM_MEMORY_MS = 10_000

/** What the filter reads of a line; the times are the line's own, in milliseconds on the audio clock. */
export interface EchoLine {
  channel: MeetingChannel
  text: string
  final: boolean
  startMs: number
  endMs: number
  /** The line's words, each with its own times; null when whoever heard the line gave none. */
  words: MeetingWord[] | null
}

/** A held microphone line, judged. */
export interface EchoVerdict<Line extends EchoLine> {
  line: Line
  echo: boolean
}

/** Words the system channel said and when: one word of a line whose words came with times, or else a whole line. */
interface Span {
  words: string[]
  startMs: number
  endMs: number
}

/** A system line as it is compared against: its words by their own times, and where the line itself ends. */
interface SystemLine {
  spans: Span[]
  endMs: number
}

/** A finished microphone line that waits to be judged, with when it arrived. */
interface Held<Line> {
  line: Line
  at: number
}

/**
 * Spots microphone lines that are the other side's voice coming back from the speakers into the microphone.
 * Such a line repeats, mostly in order, system speech that overlaps it on the audio clock.
 */
export class EchoFilter<Line extends EchoLine = EchoLine> {
  private systemLines: SystemLine[] = []
  private systemLive: SystemLine | null = null
  /** The microphone's words in progress as last heard: the line they belong to is still being said. */
  private microphoneLive: Line | null = null
  private readonly held: Held<Line>[] = []

  /**
   * `systemBehind` says how many milliseconds after a line was said the system channel's stream can have heard that moment:
   * none unless that stream runs behind, and Infinity while nobody can say. Left out, the stream never runs behind.
   */
  constructor(private readonly systemBehind: (line: Line) => number = () => 0) {}

  /**
   * Records the line; `now` is when it arrived. A finished microphone line is held, since the system speech it echoes can
   * arrive after it. Returns whether microphone words in progress already look like an echo, to keep them off screen.
   */
  feed(line: Line, now: number): boolean {
    if (line.channel === "system") {
      this.hearSystem(line)
      return false
    }
    if (!line.final) {
      this.microphoneLive = line
      return this.repeatsSystem(line)
    }
    this.microphoneLive = null
    this.held.push({ line, at: now })
    return false
  }

  /**
   * Hands `store` the held microphone lines whose wait is over (all of them when `all`), oldest first, each with its verdict.
   * A line that `store` throws for stays held, with those after it: it leaves the filter only once it has been stored.
   */
  release(now: number, all: boolean, store: (verdict: EchoVerdict<Line>) => void): void {
    for (let oldest = this.held[0]; oldest !== undefined && (all || this.dueAt(oldest) <= now); oldest = this.held[0]) {
      // Taken out before it is handed over, so that whatever `store` sets off finds only the lines still to come.
      this.held.shift()
      try {
        store({ line: oldest.line, echo: this.repeatsSystem(oldest.line) })
      } catch (err) {
        this.held.unshift(oldest)
        throw err
      }
    }
  }

  /** The held microphone lines, oldest first: finished, and not yet handed on. */
  waiting(): readonly Line[] {
    return this.held.map((held) => held.line)
  }

  /** When the oldest held line can be judged: Infinity while nobody can say, and null when none is held. */
  nextRelease(): number | null {
    const oldest = this.held[0]
    return oldest === undefined ? null : this.dueAt(oldest)
  }

  /** A line waits ECHO_HOLD_MS from its arrival, and as much longer as the system channel's stream runs behind what it said. */
  private dueAt({ line, at }: Held<Line>): number {
    return at + this.systemBehind(line) + ECHO_HOLD_MS
  }

  private hearSystem(line: Line): void {
    const heard = { spans: spansOf(line), endMs: line.endMs }
    if (line.final) {
      this.systemLines.push(heard)
      this.systemLive = null
    } else {
      this.systemLive = heard
    }
    // A microphone line that waits, or is still being said, is compared with what was said around it, however far the
    // system has gone on since. One whose words in progress stopped coming ten seconds of system speech ago was given up.
    const live = this.microphoneLive
    const underWay = live !== null && line.endMs - live.endMs <= SYSTEM_MEMORY_MS ? [live.startMs] : []
    const needed = Math.min(...this.held.map((waiting) => waiting.line.startMs), ...underWay) - ECHO_WINDOW_MS
    this.systemLines = this.systemLines.filter((kept) => line.endMs - kept.endMs <= SYSTEM_MEMORY_MS || kept.endMs >= needed)
  }

  private repeatsSystem(line: EchoLine): boolean {
    return repeats(wordsOf(line.text), this.systemWordsAround(line))
  }

  private systemWordsAround({ startMs, endMs }: EchoLine): string[] {
    const lines = this.systemLive === null ? this.systemLines : [...this.systemLines, this.systemLive]
    return lines
      .flatMap((line) => line.spans)
      .filter((span) => span.endMs >= startMs - ECHO_WINDOW_MS && span.startMs <= endMs + ECHO_WINDOW_MS)
      .flatMap((span) => span.words)
  }
}

/** Words as compared for echoes: lowercased, without punctuation or apostrophes. */
export function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

/** A line's words by when they were said: each word at its own time, or all of them at the line's when it brings no word times. */
function spansOf(line: EchoLine): Span[] {
  if (line.words === null) return [{ words: wordsOf(line.text), startMs: line.startMs, endMs: line.endMs }]
  return line.words.map((word) => ({ words: wordsOf(word.text), startMs: word.startMs, endMs: word.endMs }))
}

function repeats(microphone: string[], system: string[]): boolean {
  return microphone.length >= ECHO_MIN_WORDS && commonInOrder(microphone, system) / microphone.length >= ECHO_MATCH
}

/** Length of the longest common subsequence of two word lists. */
function commonInOrder(a: string[], b: string[]): number {
  let previous = new Array<number>(b.length + 1).fill(0)
  for (const word of a) {
    const current = [0]
    for (let j = 1; j <= b.length; j++) {
      current[j] = word === b[j - 1] ? (previous[j - 1] ?? 0) + 1 : Math.max(previous[j] ?? 0, current[j - 1] ?? 0)
    }
    previous = current
  }
  return previous[b.length] ?? 0
}
