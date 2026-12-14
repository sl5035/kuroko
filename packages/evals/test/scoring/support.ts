import type { Random } from "@kuroko/core/bench"
import type { Answer, Question, SourceObject, Version } from "../../src/scoring/files"

/** A question of the made-up workspace `w`, answerable and unchanged unless told otherwise. */
export function question(id: string, given: Partial<Question> = {}): Question {
  return {
    workspace: "w",
    id,
    kind: "unchanged",
    group: "unchanged",
    question: `What is ${id}?`,
    answer: "gold",
    previous: null,
    earlier: [],
    evidence: [],
    previousEvidence: [],
    labels: {},
    ...given
  }
}

/** An answer of a version to a question of the workspace `w`: it did not fail, cites nothing and used and cost nothing unless told otherwise. */
export function answer(version: Version, questionId: string, given: Partial<Answer> = {}): Answer {
  return {
    workspace: "w",
    questionId,
    version,
    model: "made-up-model",
    answer: "",
    notRecorded: false,
    citations: [],
    retrievalMs: 0,
    ms: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    error: null,
    ...given
  }
}

/** An object of a source, written as `source/objectId`. */
export function object(name: string): SourceObject {
  const [source = "", ...rest] = name.split("/")
  return { source, objectId: rest.join("/") }
}

/** A random source that draws the integers of a script in their order, and counts what it was asked for. */
export function scriptedRandom(script: readonly number[] = []): Random & { draws(): number } {
  let drawn = 0
  const int = (): number => script[drawn++ % Math.max(script.length, 1)] ?? 0
  return { seed: 0, next: () => 0, int, bytes: (length) => new Uint8Array(length), draws: () => drawn }
}
