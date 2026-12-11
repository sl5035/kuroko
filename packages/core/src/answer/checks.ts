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
 * The first check a line fails, or undefined for a line that may be handed on. `screen` says whether an image of the
 * user's screen went to the model: only then may a line cite it. The checks compare words: what a line means, none can see.
 */
export function failedCheck(line: ReplyLine, pack: EvidencePack, screen: boolean): CheckName | undefined {
  const cited = line.excerpts.flatMap((n) => pack.excerpts[n - 1] ?? [])
  const citesNothing = line.excerpts.length === 0 && !line.screen
  if (citesNothing || cited.length < line.excerpts.length || (line.screen && !screen)) return "citation"
  // Code cannot read the image, so a line that rests on the screen alone has nothing its names and numbers could be held against.
  if (cited.length > 0) {
    const sources = cited.map((excerpt) => `${excerpt.label}\n${excerpt.text}`)
    const failed = failedWords(line.text, sources)
    if (failed !== undefined) return failed
  }
  return LINKS.some((pattern) => pattern.test(line.text)) ? "link" : undefined
}

/**
 * Whether a line rests on excerpts that state a value a later change replaced: it cites such an excerpt, and either no other or
 * others that do not hold all its names and numbers.
 */
export function restsOnSuperseded(line: ReplyLine, pack: EvidencePack): boolean {
  const cited = line.excerpts.flatMap((n) => pack.excerpts[n - 1] ?? [])
  if (cited.every((excerpt) => excerpt.superseded === undefined)) return false
  // The screen is no source here either: what an image shows, code cannot hold a line's words to.
  const sources = cited.filter((excerpt) => excerpt.superseded === undefined).map((excerpt) => `${excerpt.label}\n${excerpt.text}`)
  return sources.length === 0 || failedWords(line.text, sources) !== undefined
}
