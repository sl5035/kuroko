import { failedWords } from "../index/words"
import type { EvidencePack } from "./evidence"
import type { ReplyLine } from "./parse"

/** The checks a line has to pass before it is handed on, in the order they are made. */
export const CHECK_NAMES = ["citation", "number", "name", "link"] as const
export type CheckName = (typeof CHECK_NAMES)[number]

const LINKS: readonly RegExp[] = [
  // An address with its scheme, and the two kinds a renderer links without one.
  /[a-z][a-z0-9+.-]*:\/\//i,
  /\bwww\./i,
  /\bmailto:/i,
  // An address that reads as one without its scheme: it opens with two slashes, is a mail address, or is a host with a path.
  // Each is found from its sign, looking back: begun at the host, the search of a long word would start again at every letter.
  /(?<![:/\p{L}\p{N}])\/\/[\p{L}\p{N}]/u,
  /(?<=[\p{L}\p{N}._%+-])@[\p{L}\p{N}.-]+\.\p{L}{2,}/u,
  /(?<=[\p{L}\p{N}-]\.\p{L}{2,})\//u,
  // A host alone, under a suffix most addresses end in. In small letters only: asp.net is an address, ASP.NET a product.
  /(?<=[\p{L}\p{N}-])\.(?:com|org|net|edu|gov|io|ai|co)(?![\p{L}\p{N}-]|\.[\p{L}\p{N}])/u,
  // Markdown's link and image, its reference to one, and its definition of one.
  /\]\(|\]\[|\]:/,
  // An address in angle brackets, or a tag.
  /<[a-z/!]/i
]

/**
 * The first check a line fails, or undefined for a line that may be handed on. `screen` says whether an image of the user's screen went
 * to the model, and `conversation` what it was sent of the meeting: only then may a line cite either. General knowledge goes with every
 * question. The checks compare words: what a line means, none can see.
 */
export function failedCheck(line: ReplyLine, pack: EvidencePack, screen: boolean, conversation?: string): CheckName | undefined {
  const cited = line.excerpts.flatMap((n) => pack.excerpts[n - 1] ?? [])
  const citesNothing = line.excerpts.length === 0 && !line.screen && !line.general && !line.meeting
  const unsent = (line.screen && !screen) || (line.meeting && conversation === undefined)
  if (citesNothing || cited.length < line.excerpts.length || unsent) return "citation"
  const said = line.meeting && conversation !== undefined ? [conversation] : []
  const sources = [...cited.map((excerpt) => `${excerpt.label}\n${excerpt.text}`), ...said]
  // Code cannot read the image, and general knowledge is no text: a line that rests on either alone has nothing to hold its words against.
  if (sources.length > 0) {
    const failed = failedWords(line.text, sources)
    if (failed !== undefined) return failed
  }
  return holdsLink(line.text) ? "link" : undefined
}

/** Whether a text holds what a reader or a renderer would take for a link. */
export function holdsLink(text: string): boolean {
  return LINKS.some((pattern) => pattern.test(text))
}
