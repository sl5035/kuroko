import type { Excerpt } from "./evidence"
import type { Citation } from "./line"
import { citationsOfExcerpt, excerptHead, excerptText, harmless, wrapped, type Shown } from "./prompt"

/** One excerpt of the product's pack: a hit's chunk, the tracker's record of an item a hit names, or the record of a decision. */
export interface PackedExcerpt {
  /** Its number in the pack, at most the room the pack was given. */
  n: number
  kind: "hit" | "item_record" | "topic_record"
  /** The chunk a hit is cut from, or the chunk a record is cited as. */
  chunkId: string
  /** Its label line as the product's model reads it, without its number: fields joined by " · ". */
  label: string
  /** What the product's label line adds after the label, such as " · superseded: owner of ENG-101 on 2026-10-10"; empty for none. */
  marks: string
  text: string
  /** Whether the pack had no room for all of the chunk's text. */
  cut: boolean
}

/** What the core's development method that packs a search's hits as the product's fast path does answers, as its protocol has it. */
export interface EvidencePack {
  excerpts: PackedExcerpt[]
  /** The evidence block as the fast path's request to its model holds it. */
  evidence: string
  /** The hits that were not packed, in their order. */
  dropped: { chunkId: string; why: "changed" | "source_stale" | "nothing_found" | "no_room" }[]
}

const FIELD_SEPARATOR = " · "
const RECORD_OF = { item_record: "the tracker's record of an item", topic_record: "the record of a decision" } as const
// A label's fields that the head of a record already says, or that tell a model nothing of what the record states.
const NOT_SHOWN = /^(?:visibility: .*|record of a decision)$/

/**
 * What a timeline version is shown: each hit as rag-history shows it, with the marks the pack gives its chunk at the end of its
 * line, then each record the pack brought, labelled R1, R2 and so on under a line that says what it is a record of, its lines
 * as the pack wrote them. A record's label stands for the objects of the chunk it is cited as, a hit's or one of `opened`.
 */
export function showPack(hits: readonly Excerpt[], pack: EvidencePack, opened: readonly Excerpt[]): Shown {
  const cited = new Map<string, Citation[]>()
  const marksOf = new Map(pack.excerpts.flatMap(({ kind, chunkId, marks }) => (kind === "hit" ? [[chunkId, marks] as const] : [])))
  const shownHits = hits.map((hit, index) => {
    const label = `E${index + 1}`
    cited.set(label, citationsOfExcerpt(hit))
    const marks = fieldsOf(marksOf.get(hit.chunkId) ?? "").map((mark) => ` | ${harmless(mark)}`)
    return `${excerptHead(hit, label)}${marks.join("")}\n${excerptText(hit, true)}`
  })
  const records = pack.excerpts.flatMap((excerpt) => (excerpt.kind === "hit" ? [] : [{ ...excerpt, kind: excerpt.kind }]))
  const shownRecords = records.map((record, index) => {
    const label = `R${index + 1}`
    const chunk = [...hits, ...opened].find(({ chunkId }) => chunkId === record.chunkId)
    if (chunk === undefined) throw new Error(`the pack's record ${label} is cited as the chunk ${record.chunkId}, which was not opened`)
    cited.set(label, citationsOfExcerpt(chunk))
    const fields = fieldsOf(record.label)
      .filter((field) => !NOT_SHOWN.test(field))
      .map((field) => field.replace(/^record of the (issue|pull request): /, "$1: "))
    return `${[`[${label}] ${RECORD_OF[record.kind]}`, ...fields.map(harmless)].join(" | ")}\n${harmless(record.text.trim())}`
  })
  return { block: wrapped([...shownHits, ...shownRecords]), cited }
}

function fieldsOf(text: string): string[] {
  return text
    .split(FIELD_SEPARATOR)
    .map((field) => field.trim())
    .filter((field) => field !== "")
}
