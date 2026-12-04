import type { TranscriptEvent } from "../../shared/types"

/** Share of a "you" line's words that must reappear, in the same order, in what "them" said around it. */
export const ECHO_MATCH = 0.7
/** How far before and after a "you" line to look for "them" speech; both are arrival times, not audio times. */
export const ECHO_WINDOW_MS = 1000
/** How long finished "them" lines are kept to compare against. */
const THEM_MEMORY_MS = 10_000

interface Span {
  words: string[]
  start: number
  end: number
}

/** A finished "you" line waiting for "them" speech said at the same time to arrive. */
interface Held {
  event: TranscriptEvent
  start: number
  end: number
}

/** A held "you" line, judged; `at` is when it ended. */
export interface Verdict {
  event: TranscriptEvent
  echo: boolean
  at: number
}

/**
 * Spots "you" lines that are the other side's voice coming back from the speakers into the mic.
 * Such a line repeats, mostly in order, "them" speech that overlaps it in time.
 */
export class EchoFilter {
  /** Finished "you" lines judged, and how many of them were echoes; counts only, for the log. */
  youLines = 0
  dropped = 0
  private themLines: Span[] = []
  private themLive: Span | null = null
  private youStart: number | null = null
  private held: Held[] = []

  /**
   * Records the event. A finished "you" line is held for ECHO_WINDOW_MS, since the "them" speech it echoes
   * can arrive after it. Returns whether "you" words in progress already look like an echo, to keep them off screen.
   */
  feed(event: TranscriptEvent, now = Date.now()): boolean {
    if (event.channel === "them") {
      this.hearThem(event, now)
      return false
    }
    if (event.channel !== "you") return false
    const start = (this.youStart ??= now)
    if (!event.isFinal) return repeats(wordsOf(event.text), this.themWordsAround(start, now))
    this.youStart = null
    this.held.push({ event, start, end: now })
    return false
  }

  /** The held "you" lines whose wait is over (all of them when `all`), oldest first. */
  release(now = Date.now(), all = false): Verdict[] {
    const due = all ? this.held.length : this.held.findIndex((h) => h.end + ECHO_WINDOW_MS > now)
    const taken = this.held.splice(0, due === -1 ? this.held.length : due)
    return taken.map((h) => {
      const echo = repeats(wordsOf(h.event.text), this.themWordsAround(h.start, h.end))
      this.youLines++
      if (echo) this.dropped++
      return { event: h.event, echo, at: h.end }
    })
  }

  /** When the oldest held line can be judged, or null when none is held. */
  nextRelease(): number | null {
    return this.held.length > 0 ? this.held[0].end + ECHO_WINDOW_MS : null
  }

  private hearThem(event: TranscriptEvent, now: number): void {
    const span = { words: wordsOf(event.text), start: this.themLive?.start ?? now, end: now }
    if (event.isFinal) {
      this.themLines.push(span)
      this.themLive = null
    } else {
      this.themLive = span
    }
    this.themLines = this.themLines.filter((line) => now - line.end <= THEM_MEMORY_MS)
  }

  private themWordsAround(start: number, end: number): string[] {
    const spans = this.themLive ? [...this.themLines, this.themLive] : this.themLines
    return spans.filter((s) => s.end >= start - ECHO_WINDOW_MS && s.start <= end + ECHO_WINDOW_MS).flatMap((s) => s.words)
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

function repeats(you: string[], them: string[]): boolean {
  return you.length > 0 && commonInOrder(you, them) / you.length >= ECHO_MATCH
}

/** Length of the longest common subsequence of two word lists. */
function commonInOrder(a: string[], b: string[]): number {
  let previous = new Array<number>(b.length + 1).fill(0)
  for (const word of a) {
    const current = [0]
    for (let j = 1; j <= b.length; j++) current[j] = word === b[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1])
    previous = current
  }
  return previous[b.length]
}
