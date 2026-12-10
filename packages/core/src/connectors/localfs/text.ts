/** How far into a file with no byte order mark a NUL byte makes it binary, in bytes. */
export const NUL_SCAN_BYTES = 8_192

/**
 * The fewest characters that are not white space a PDF must hold a page, on average and in UTF-16 units: one with fewer is a
 * scan, whose text Kuroko cannot read.
 */
export const LEAST_CHARACTERS_A_PAGE = 20

// The decoder of each encoding drops its own mark at the start.
const MARKED_ENCODINGS: readonly { mark: readonly number[]; encoding: string }[] = [
  { mark: [0xef, 0xbb, 0xbf], encoding: "utf-8" },
  { mark: [0xff, 0xfe], encoding: "utf-16le" },
  { mark: [0xfe, 0xff], encoding: "utf-16be" }
]
// Blank lines around the form feed: the chunker divides a long text at a paragraph's end before anywhere else.
const PAGE_BREAK = "\n\f\n"
// At a line's end, a hyphen between the parts of a key or a name (QRT-5010, Mei-Ling) stays: a key cut in two is never found by key.
const HYPHEN_BETWEEN_PARTS = /(?<=[\p{L}\p{N}])-\n(?=[\p{Lu}\p{Nd}])/gu
// Between two lower-case letters it most often breaks a word, and goes with the break: fine-tuned becomes finetuned, the price of it.
const HYPHEN_IN_A_WORD = /(?<=\p{Ll})-\n(?=\p{Ll})/gu
const WHITE_SPACE = /\s/g

/** A file's text by its byte order mark, else as UTF-8, else as Windows-1252, its CRLF line ends made LF; `binary` where it is no text. */
export function decodeText(bytes: Uint8Array): { text: string } | { failure: "binary" } {
  // A UTF-16 file is full of NUL bytes: its mark is looked for before them.
  const marked = MARKED_ENCODINGS.find(({ mark }) => mark.every((byte, index) => bytes[index] === byte))
  if (marked !== undefined) return { text: withLineFeeds(new TextDecoder(marked.encoding).decode(bytes)) }
  if (bytes.subarray(0, NUL_SCAN_BYTES).includes(0)) return { failure: "binary" }
  return { text: withLineFeeds(utf8OrWindows1252(bytes)) }
}

/** A PDF's pages as one text, mended where a line's end broke a word or a key, with a page break between pages; `no_text` for a scan. */
export function pdfPagesText(pages: readonly string[]): { text: string } | { failure: "no_text" } {
  const text = pages.map((page) => page.replace(HYPHEN_BETWEEN_PARTS, "-").replace(HYPHEN_IN_A_WORD, "")).join(PAGE_BREAK)
  const characters = text.replace(WHITE_SPACE, "").length
  if (pages.length === 0 || characters < LEAST_CHARACTERS_A_PAGE * pages.length) return { failure: "no_text" }
  return { text }
}

function utf8OrWindows1252(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    // Not UTF-8, so most likely an older Windows program's: Windows-1252 gives every byte a character.
    return new TextDecoder("windows-1252").decode(bytes)
  }
}

function withLineFeeds(text: string): string {
  return text.replaceAll("\r\n", "\n")
}
