import type { CandidateShape } from "../../store/candidates"

/** The fewest words a line of the other side has to hold, after the words that open a sentence, to be a candidate. */
export const FEWEST_CANDIDATE_WORDS = 4
/** The fewest words of one that asks what something is and ends in a question mark: "What's Kafka?" is a candidate. */
export const FEWEST_WHAT_IS_WORDS = 2
/** The most words of a turn that are judged: its last 60. */
export const MOST_JUDGED_WORDS = 60

const OPENERS = /^(?:so|and|but|okay|ok|right|well|um+|uh+|hey|also|wait|sorry|quick question|one question|question)[,\s]+/i
const WH = /^(?:who|whom|whose|what|when|where|which|why|how)(?:'s|'re|'d|s)?\b/i
// A question of what something is: a term can be one word, so such a line can be short.
const WHAT_IS = /^what(?:'s| is| are)\s+\S/i
const AUXILIARY =
  /^(?:is|are|was|were|am|do|does|did|has|have|had|can|could|will|would|should|shall|may|might)(?:n't)?\s+(?:we|you|they|he|she|it|i|I|there|this|that|these|those|the|a|an|any|anyone|anybody|someone|somebody|everyone|our|your|their|my|his|her|[A-Z][a-z]+)\b/
const EMBEDDED =
  /\b(?:do we know|does (?:anyone|anybody|someone) (?:know|remember|recall)|do you (?:know|remember|recall)|any (?:idea|update|news|word)|remind me|tell me (?:again )?(?:who|what|when|where|which|why|how|whether|if)|i(?:'m| am| was)? wondering|i wonder|i'd like to know|i would like to know|not sure (?:who|what|when|where|which|why|how|whether|if)|can (?:someone|anyone|somebody) tell me|what(?:'s| is| was) the (?:status|plan|decision|deadline|due date|eta|owner|timeline)|who(?:'s| is| was)? (?:owns?|owning|on call|leading|responsible|working on|handling|the owner))\b/i
// A question word that opens a clause and no question: "which is why", "how we handle", "when we get there", "whoever".
const WH_STATEMENT =
  /^(?:which is|which was|whoever|whatever|whenever|wherever|however|who knows|(?:how|when|where|what|why) (?:we|i|you|they|he|she|it|the|this|that) (?!think|feel)\w+(?:\s+\w+)* (?:is|are|was|were|will)\b)/i
const AUXILIARY_STATEMENT = /^(?:can do|will do|did it|is what|was what|do the|do that|do this|do it)\b/i
// Asks no record can answer: about the call itself, about feelings, opinions and plans to be made now.
const SOCIAL =
  /\b(?:hear me|see my screen|see me|make sense|any questions|how(?:'s| is| are) (?:everyone|everybody|you|it going|things)|how was your|your weekend|what do you (?:think|guys think)|what are your thoughts|should we (?:take|start|move|wrap|break)|shall we|would you mind|could you (?:share|send|repeat|mute|unmute|speak)|can you (?:repeat|share|send|mute|unmute|speak|say that)|is it ok(?:ay)? if|who wants to|what time works|you know what i mean|how would you|ready to start|are you there|am i (?:audible|muted))\b/i

/** What the rules read in a line. */
export interface LineFeatures {
  /** Its words, once the words that open a sentence are taken off. */
  words: number
  /** Whether it ends in a question mark. */
  mark: boolean
  shape: CandidateShape
  /** Whether it asks about the call, a feeling, an opinion or a plan to be made now. */
  social: boolean
  /** Whether it asks what something is. */
  asksWhatIs: boolean
}

/**
 * What the rules read in a line: words such as "so" and "okay" are taken off its start twice, and its first letter is read in
 * either case.
 */
export function readLine(text: string): LineFeatures {
  const stripped = text.trim().replace(OPENERS, "").replace(OPENERS, "")
  // The opening word is matched whatever its case; a name after it is still told by its capital.
  const line = `${stripped.slice(0, 1).toLowerCase()}${stripped.slice(1)}`
  const wh = WH.test(line) && !WH_STATEMENT.test(line)
  const yesNo = AUXILIARY.test(line) && !AUXILIARY_STATEMENT.test(line)
  const shape: CandidateShape = wh ? "wh" : yesNo ? "yes_no" : EMBEDDED.test(line) ? "embedded" : "none"
  const words = line.split(/\s+/).filter((word) => word !== "").length
  return { words, mark: /\?\s*$/.test(line), shape, social: SOCIAL.test(line), asksWhatIs: wh && WHAT_IS.test(line) }
}

/**
 * Whether a line is a candidate: not social, and of 4 words or more shaped as a question or ending in a question mark, or of 2
 * words or more asking what something is and ending in a question mark.
 */
export function isCandidate({ words, mark, shape, social, asksWhatIs }: LineFeatures): boolean {
  if (social) return false
  if (asksWhatIs && mark && words >= FEWEST_WHAT_IS_WORDS) return true
  return words >= FEWEST_CANDIDATE_WORDS && (shape !== "none" || mark)
}

/** A turn's texts joined with one space, and of those the last 60 words. */
export function judgedText(texts: readonly string[]): string {
  return texts
    .join(" ")
    .split(/\s+/)
    .filter((word) => word !== "")
    .slice(-MOST_JUDGED_WORDS)
    .join(" ")
}

/** Whether a text ends in a full stop, a question mark or an exclamation mark: a turn with none may go on in the next. */
export function hasEndMark(text: string): boolean {
  return /[.?!]\s*$/.test(text)
}
