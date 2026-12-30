import type { ChunkRow } from "../store/chunks"
import { codeId, codeTitle, codeUrl, type CodeCopy } from "../store/code"
import type { ShownCode } from "../store/codeSearch"
import { escapeWrapper, wrapExcerpts, type EvidencePack, type Excerpt } from "./evidence"
import { UNSEEN, type LineKind, type ReplyLine, type ReplyPart, type ReplyReader } from "./parse"
import { segmentId, type SegmentedExcerpt } from "./segments"

/** The object every answer from a repository's code names as what it drew on: it goes with the account, as the copy does. */
export function codeObjectId(repositoryId: string): string {
  return `code:${repositoryId}`
}

/** The word a reply opens with when the code does not hold the answer. */
export const NOT_IN_CODE = "NOT_IN_CODE"

/** The most lines, and about the most characters, one citation is checked and shown with. */
export const MOST_CITED_LINES = 160
const MOST_CITED_CHARS = 8_000
/** The most lines an answer opens with: the longest opening its instructions ask for, a message for the user to send. */
const MOST_OPENING_LINES = 8
/** The most lines of one answer: such an opening, and as many below it as its instructions ask for at most. */
const MOST_REPLY_LINES = 20
/** How many of the shown lines round a citation its checker reads too: a citation often starts a line below the name it speaks of. */
const LINES_AROUND = 10
// The lines of a file as a reply names them behind its path: one stretch, or several of the one file.
const STRETCH = String.raw`L?\d{1,7}(?:\s*[-–]\s*L?\d{1,7})?`
const PLACE = String.raw`:(${STRETCH}(?:\s*,\s*:?${STRETCH}(?![\w./-]))*)`
// What is left of the brackets once the places in them are read, and the blanks before them.
const EMPTIED = /\s*\[[\s,;]*\]/g
// A place that was never shown: a citation all the same, of nothing.
const UNSHOWN = /\[[^\][]*:\d+(?:-\d+)?[^\][]*\]/
const SIGNS = /[\\^$.*+?()[\]{}|/-]/g
const MARKDOWN = /\*\*|`/g
const SAYS_SOMETHING = /[\p{L}\p{N}]/u

interface ShownFile {
  copy: CodeCopy
  /** The commit the lines were shown of, which may be older than the copy's own by now. */
  commit: string
  blob: string
  /** The path in its repository, without what tells one repository's paths from another's. */
  path: string
  lines: Map<number, string>
}

/** The code one answer's model was shown, and the excerpts its lines cite of it. */
export interface CodeRegistry {
  show(shown: readonly ShownCode[]): void
  /** The excerpts cited so far, numbered in the order they were first cited. */
  pack(): EvidencePack
  /** What a checker of a line is sent: the excerpts the line cites with the lines shown round them, each as one segment. */
  segments(line: ReplyLine): SegmentedExcerpt[]
  /** Reads one reply as it arrives, each place it cites turned into an excerpt. */
  reader(): ReplyReader
}

/** `prefixes` holds what the paths of each copy open with, by the copy's number. */
export function createCodeRegistry(copies: readonly CodeCopy[], prefixes: ReadonlyMap<number, string>): CodeRegistry {
  const files = new Map<string, ShownFile>()
  const excerpts: Excerpt[] = []
  /** Where each excerpt was cited from, in the order of the excerpts. */
  const places: { file: ShownFile; from: number; to: number }[] = []

  /** What was shown of a file between two of its lines, up to the most one citation may hold. */
  function shownLines(file: ShownFile, from: number, to: number): { first: number; last: number; text: string } | undefined {
    const taken: number[] = []
    let chars = 0
    for (const line of [...file.lines.keys()].sort((a, b) => a - b)) {
      if (line < from || line > to || taken.length === MOST_CITED_LINES || chars > MOST_CITED_CHARS) continue
      taken.push(line)
      chars += file.lines.get(line)?.length ?? 0
    }
    const [first] = taken
    const last = taken.at(-1)
    if (first === undefined || last === undefined) return undefined
    // Lines that were not shown between two that were are marked: a checker must not read the two as one after the other.
    const text = taken.map((line, at) => `${at > 0 && taken[at - 1] !== line - 1 ? "…\n" : ""}${file.lines.get(line) ?? ""}`).join("\n")
    return { first, last, text }
  }

  /** The number of the excerpt that holds what was shown of these lines; undefined where none of them was. */
  function cite(shownPath: string, from: number, to: number): number | undefined {
    const file = files.get(shownPath)
    const shown = file && shownLines(file, from, to)
    if (file === undefined || shown === undefined) return undefined
    const { first, last, text } = shown
    const { copy, commit, blob, path } = file
    const id = codeId({ ...copy, blob, from: first, to: last })
    const known = excerpts.find(({ chunk }) => chunk.id === id && chunk.title === codeTitle(shownPath, first, last))
    if (known !== undefined) return known.n
    const title = codeTitle(shownPath, first, last)
    const chunk: ChunkRow = {
      id,
      accountId: copy.accountId,
      source: "github",
      unitKey: codeObjectId(copy.repositoryId),
      ordinal: 0,
      unitKind: "code",
      title,
      text,
      spans: [],
      textHash: "",
      metaHash: "",
      url: codeUrl({ url: copy.url, commit }, path, first, last),
      ts: copy.committedAt,
      visibility: copy.visibility,
      derivationId: "",
      titleObjectId: codeObjectId(copy.repositoryId)
    }
    const label = `source: code of ${escapeWrapper(copy.name)} · file: ${escapeWrapper(title)}`
    excerpts.push({ n: excerpts.length + 1, chunk, label, text: escapeWrapper(text), cut: false })
    places.push({ file, from: first, to: last })
    return excerpts.length
  }

  /** Reads one line apart. A place that was never shown makes it a line that cites nothing, whatever else it cites. */
  function lineOf(raw: string, kind: LineKind): ReplyLine {
    const cited: number[] = []
    let text = raw
    // By the paths that were shown, the longest first: a path can hold any sign a reply sets around it.
    for (const path of [...files.keys()].sort((a, b) => b.length - a.length)) {
      if (!text.includes(path)) continue
      // Not where a longer path ends in this one: that is another file, which was not shown.
      const place = new RegExp(String.raw`(?<![\w./@-])${path.replace(SIGNS, String.raw`\$&`)}${PLACE}`, "g")
      text = text.replace(place, (written: string, stretches: string) => {
        const numbers = stretches.split(",").map((stretch) => {
          const [from = 0, to = from] = (stretch.match(/\d+/g) ?? []).map(Number)
          return cite(path, from, to)
        })
        if (numbers.includes(undefined)) return written
        for (const n of numbers) if (n !== undefined && !cited.includes(n)) cited.push(n)
        return ""
      })
    }
    text = text.replace(EMPTIED, "")
    const excerptNumbers = UNSHOWN.test(text) ? [] : cited
    const said = text.replace(MARKDOWN, "").replace(/\s+/g, " ").trim()
    return { kind, text: said.replace(/^(?:-\s+)+/, ""), excerpts: excerptNumbers, screen: false, general: false, meeting: false }
  }

  return {
    show(shown) {
      for (const { copy: id, commit, path, blob, from, lines } of shown) {
        const copy = copies.find((one) => one.id === id)
        if (copy === undefined) continue
        const known = files.get(path)
        // A copy can be replaced between two rounds: lines of the older commit are not mixed with the newer one's.
        const file =
          known?.blob === blob
            ? known
            : { copy, commit, blob, path: path.slice(prefixes.get(id)?.length ?? 0), lines: new Map<number, string>() }
        lines.forEach((line, index) => file.lines.set(from + index, line))
        files.set(path, file)
      }
    },
    pack: () => ({ excerpts: [...excerpts], text: wrapExcerpts(excerpts) }),
    segments: (line) =>
      line.excerpts.flatMap((n) => {
        const excerpt = excerpts[n - 1]
        const place = places[n - 1]
        const around = place && shownLines(place.file, place.from - LINES_AROUND, place.to + LINES_AROUND)
        if (excerpt === undefined || around === undefined) return []
        const segment = { id: segmentId(n, 1), text: escapeWrapper(around.text), at: excerpt.chunk.ts, ownTime: false }
        return [{ n, label: excerpt.label, segments: [segment] }]
      }),
    reader() {
      let unfinished = ""
      let closed = false
      let lines = 0
      /** Whether every line so far belongs to the opening: it ends at the first dash. */
      let opening = true
      const read = (raw: string): ReplyPart[] => {
        const written = raw.replace(UNSEEN, "").trim()
        if (closed || written === "" || lines === MOST_REPLY_LINES) return []
        if (written.includes(NOT_IN_CODE)) {
          closed = true
          return [{ type: "word", word: "NOT_RECORDED" }]
        }
        // The first line answers the question, whatever the model opened it with.
        const opens = lines === 0 || (opening && !written.startsWith("- ") && lines < MOST_OPENING_LINES)
        const line = lineOf(written, opens ? "headline" : "bullet")
        if (!SAYS_SOMETHING.test(line.text)) return []
        opening = opens
        lines += 1
        return [{ type: "line", line }]
      }
      return {
        feed(piece) {
          const ended = `${unfinished}${piece}`.split("\n")
          unfinished = ended.pop() ?? ""
          return ended.flatMap(read)
        },
        end() {
          const last = unfinished
          unfinished = ""
          return read(last)
        }
      }
    }
  }
}
