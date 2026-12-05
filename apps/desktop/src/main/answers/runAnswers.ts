/** A source as the core tells of it with an answer, as much of it as the shell keeps. */
export interface CitedSource {
  /** The number the answer's lines cite it by. */
  n: number
  /** Its address at its source, or null when it has none. */
  url: string | null
}

/**
 * How many answers the app asked for are kept, and how many it only heard of. One more of a kind takes the place of
 * the one of that kind heard of longest ago, so the answers of the core's other clients never push out the app's own.
 */
const MOST_ASKED = 100
const MOST_HEARD = 20

interface Kept {
  /** Whether this app asked for it: the core tells of the answers its other clients ask for as well. */
  asked: boolean
  /** The address of each source it cites, by the source's number. */
  urls: Map<number, string>
}

/**
 * The answers of this run of the app: which ones it asked for, and the address of each source the core said one
 * cites. The last hundred it asked for are kept, in memory and nowhere else, so a window that is made again can ask for them.
 */
export class RunAnswers {
  /** By the answer's id. A Map lists its keys in the order they were added, so the first was heard of longest ago. */
  private readonly answers = new Map<string, Kept>()

  /** Notes an answer this app asked for, under the id the core gave it. */
  asked(answerId: string): void {
    this.kept(answerId).asked = true
    this.dropOldest(true, MOST_ASKED)
  }

  /** Keeps the addresses of the sources the core says an answer cites. */
  cited(answerId: string, citations: readonly CitedSource[]): void {
    const { urls } = this.kept(answerId)
    for (const { n, url } of citations) if (url !== null) urls.set(n, url)
    this.dropOldest(false, MOST_HEARD)
  }

  /** Lets go of an answer the core no longer has: it is listed no more, and no source of it is opened. */
  forget(answerId: string): void {
    this.answers.delete(answerId)
  }

  /** Those of the ids that are answers this app asked for. */
  askedAmong(answerIds: readonly string[]): string[] {
    return answerIds.filter((answerId) => this.answers.get(answerId)?.asked === true)
  }

  /** The ids of the answers this app asked for, the oldest first. */
  ids(): string[] {
    return [...this.answers].filter(([, { asked }]) => asked).map(([answerId]) => answerId)
  }

  /** The address of the source an answer of this app's cites under a number, or null when the core told of none. */
  sourceOf(answerId: string, n: number): string | null {
    const answer = this.answers.get(answerId)
    return answer?.asked ? (answer.urls.get(n) ?? null) : null
  }

  private kept(answerId: string): Kept {
    const known = this.answers.get(answerId)
    if (known !== undefined) return known
    const answer: Kept = { asked: false, urls: new Map() }
    this.answers.set(answerId, answer)
    return answer
  }

  /** Lets go of the answers of one kind, asked for or only heard of, that were heard of before the last `most` of that kind. */
  private dropOldest(asked: boolean, most: number): void {
    const ofKind = [...this.answers].filter(([, answer]) => answer.asked === asked).map(([answerId]) => answerId)
    for (const answerId of ofKind.slice(0, Math.max(0, ofKind.length - most))) this.answers.delete(answerId)
  }
}
