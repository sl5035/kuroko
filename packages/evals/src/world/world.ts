import type { StatusCategory } from "@kuroko/core/events"
import type { Happening } from "./timeline"

/** The sources that know a person by an id of their own; a meeting knows none: its channel is the speaker. */
export const PEOPLE_SOURCES = ["slack", "linear", "github", "gdrive"] as const
export type PeopleSource = (typeof PEOPLE_SOURCES)[number]

export interface Person {
  id: string
  name: string
  /** The other names the text calls this person by. */
  aliases: string[]
  /** The word the chat, the tracker and the documents know the person by, until one of them gives them another. */
  handle: string
  /** The login GitHub knows the person by, where that is not their handle: GitHub's names are its own. */
  login?: string
  /** The person's address at work, which a source shows only if it vouches for addresses. */
  email: string
  /** The id each source that knows the person has for them: every source hands out its own, so no two are alike. */
  ids: Partial<Record<PeopleSource, string>>
}

/** A place where chat messages are posted. */
export interface Channel {
  id: string
  /** As the chat itself keeps it, without the # people write before it; null for a direct conversation, which has no name. */
  name: string | null
  visibility: "public" | "private" | "dm"
}

/** A state the tracker keeps tasks in, under the tracker's own id for it, with the one of the five categories it counts as. */
export interface TaskState {
  id: string
  name: string
  category: StatusCategory
}

export interface Question {
  id: string
  /** Whether the answer has always been the same, replaced an earlier one, held earlier and no longer does, or is nowhere in the world. */
  kind: "unchanged" | "changed" | "history" | "unanswerable"
  /** Where the truth of the answer is kept: in a field of a tracker item, or only in what people wrote or said; null when it is nowhere. */
  basis: "tracker" | "conversation" | null
  question: string
  /** The gold answer; null when the world cannot answer the question. */
  answer: string | null
  /** The value a changed answer replaced; null for the other kinds, also for an earlier value, which is the answer itself. */
  previous: string | null
  /**
   * For a changed answer, every value that held before the one it replaced, oldest first and each once; a value that
   * came back as the answer or as the one it replaced is not listed. Empty for the other kinds.
   */
  earlier: string[]
  /**
   * What supports the answer: a task's key, a pull request as "#214", the id of a comment, document or message, or a
   * transcript line as "<meeting id>/<line number>".
   */
  evidence: string[]
  /** What states only the value a changed answer replaced, named the same way: to cite it for the answer is to cite what is stale. */
  previousEvidence: string[]
  /** Words a keyword search for the question should find together; for an unanswerable question, words found nowhere. */
  terms: string[]
  /** What the analysis slices the answers by, such as where the last change was told; the answerer never reads them. */
  labels?: QuestionLabels
}

/** A question's labels, each a plain value, or null where it does not apply to the question. */
export type QuestionLabels = Readonly<Record<string, string | number | boolean | null>>

/** A made-up workspace that knows its own truth: what happened, in order, and the questions that truth answers. */
export interface World {
  name: string
  description: string
  /** The first and the last moment at which anything in the world may happen. */
  start: string
  end: string
  people: Person[]
  channels: Channel[]
  /** Every state a task of the world is ever in. */
  states: TaskState[]
  /** Everything that happened, oldest first: each change is applied to what the entries before it left. */
  timeline: Happening[]
  questions: Question[]
}
