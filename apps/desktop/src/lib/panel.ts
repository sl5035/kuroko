import { QUICK_ACTIONS } from "@shared/types"

export interface Chip {
  id: string
  label: string
  /** A question drawn from the conversation, rather than a fixed quick action. */
  suggestion: boolean
}

/**
 * The chips above the answer box while listening: the quick actions, then the top suggested question when
 * suggestions are on (`suggestionsVisible`), so they stay on one line.
 */
export function composerChips(listening: boolean, suggestionsOn: boolean, suggestions: { id: string; text: string }[]): Chip[] {
  if (!listening) return []
  return [
    ...QUICK_ACTIONS.map((a) => ({ id: a.id, label: a.label, suggestion: false })),
    ...(suggestionsOn ? suggestions.slice(0, 1) : []).map((s) => ({ id: s.id, label: s.text, suggestion: true }))
  ]
}

export interface Exchange<M> {
  question: M | null
  replies: M[]
}

/** The conversation as question-and-answer pairs, oldest first. An answer with no open question stands on its own. */
export function toExchanges<M extends { role: "user" | "assistant" }>(messages: M[]): Exchange<M>[] {
  const out: Exchange<M>[] = []
  for (const m of messages) {
    const open = out[out.length - 1]
    if (m.role === "user") out.push({ question: m, replies: [] })
    else if (open?.question && open.replies.length === 0) open.replies.push(m)
    else out.push({ question: null, replies: [m] })
  }
  return out
}

/**
 * The transcript row that gets the Answer button: the last thing said, while listening, unless you said it.
 * Answer replies to the last utterance heard, so the button only appears where that is someone else's.
 */
export function answerRow(turns: { side: "you" | "them" | "other" }[], listening: boolean): number {
  const last = turns.length - 1
  return listening && last >= 0 && turns[last].side !== "you" ? last : -1
}

/** Adds a transcript line by when it was said: a line of yours is released a second late, after any echo check. */
export function insertByTime<L extends { at: number }>(lines: L[], line: L): L[] {
  let i = lines.length
  while (i > 0 && lines[i - 1].at > line.at) i--
  return [...lines.slice(0, i), line, ...lines.slice(i)]
}
