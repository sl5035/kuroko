/** The most characters of an invitation's text that are kept. */
export const MOST_DESCRIPTION_CHARACTERS = 10_000

// What a browser never shows: a comment, a script or a style, whichever opens first; one never closed hides the rest.
const HIDDEN = /<!--[\s\S]*?(?:-->|$)|<(script|style)(?=[\s/>])[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi
const LINK = /<a(?=[\s/>])([^<>]*)>([\s\S]*?)(?:<\/a\s*>|$)/gi
const ADDRESS = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const LINE_END = /<br(?=[\s/>])[^<>]*>|<\/(?:p|div|li)\s*>/gi
// A name ends at a space, a slash or the tag's end, so an address in angle brackets, as Outlook writes a link in plain text,
// stays. No tag holds a `<`: each pattern here stays linear in the length of what an outsider wrote.
const TAG = /<\/?[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?(?=[\s/>])[^<>]*>|<[!?][^<>]*>/gi
const REFERENCE = /&(amp|lt|gt|quot|nbsp|#\d+|#[xX][0-9a-fA-F]+);/g
const NAMED: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["nbsp", "\u00a0"]
])

function character(reference: string): string {
  const named = NAMED.get(reference)
  if (named !== undefined) return named
  const code = /^#x/i.test(reference) ? Number.parseInt(reference.slice(2), 16) : Number.parseInt(reference.slice(1), 10)
  // As HTML reads them: no character, one past Unicode's last and half of one are the replacement character.
  return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? "\uFFFD" : String.fromCodePoint(code)
}

// In one pass, so that `&amp;lt;` reads `&lt;`; and after every tag is gone, so that no `<` it gives starts one.
function decoded(text: string): string {
  return text.replace(REFERENCE, (_reference: string, name: string) => character(name))
}

// The words are compared as a reader sees them; the address stays as markup writes it, to be decoded with the rest.
function linkText(_link: string, attributes: string, words: string): string {
  const [, double, single, bare] = ADDRESS.exec(attributes) ?? []
  const address = (double ?? single ?? bare ?? "").trim()
  const target = decoded(address).trim()
  const scheme = URL.parse(target)?.protocol
  const shown = decoded(words.replace(TAG, "")).replace(/\s+/g, " ").trim()
  return (scheme === "http:" || scheme === "https:") && target !== shown ? `${words} (${address})` : words
}

/** An invitation's description as plain text: no markup, a link's address kept as text after its words, never anything to render. */
export function plainText(html: string): string {
  const unmarked = html.replace(HIDDEN, "").replace(LINK, linkText).replace(LINE_END, "\n").replace(TAG, "")
  const text = decoded(unmarked)
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  const cut = text.slice(0, MOST_DESCRIPTION_CHARACTERS)
  // A character JavaScript counts as two would otherwise lose its second half to the cut.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut
}
