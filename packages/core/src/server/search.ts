import { RpcError } from "@kuroko/protocol"
import { keywordSnippet } from "../index/keyword"
import type { Rank, Retrieve } from "../index/types"
import { readChunk } from "../store/chunks"
import { codeOf, type CodeStore } from "../store/code"
import type { Db } from "../store/database"
import { readHead } from "../store/events"
import type { ServiceHandlers } from "./rpc"

// As many words as a snippet cut around a match has.
const OPENING_WORDS = 32

/**
 * The methods that search what the sources hold and open what a search found: by the ranking an answer's search runs, or by the legs
 * a search names, each searched alone and fused, as an evaluation compares them.
 */
export function searchHandlers({
  db,
  code,
  retrieve,
  rank
}: {
  db: Db
  /** The copies of the repositories' code, whose lines an answer can cite. */
  code: Pick<CodeStore, "open">
  retrieve: Retrieve
  rank: Rank
}): Pick<ServiceHandlers, "search.query" | "search.open"> {
  return {
    async "search.query"({ query, limit, sources, since, until, legs }) {
      const search = { query, limit, filters: { sources, since, until }, budget: "asked" as const }
      const found = legs === undefined ? await rank(search) : await retrieve({ ...search, legs })
      const hits = found.hits.flatMap(({ chunkRowid, chunkId, score, legs: foundBy }) => {
        const chunk = readChunk(db, chunkId)
        // Found and read in one turn, so the chunk is there: only the type cannot say so.
        if (chunk === undefined) return []
        const { source, unitKind, title, text, url, ts, visibility } = chunk
        // A hit that search by meaning found may hold no word of the query: its text is then shown from the start.
        const snippet = keywordSnippet(db, query, chunkRowid) || opening(text)
        return [{ chunkId, source, unitKind, title, snippet, url, ts, visibility, score, legs: foundBy }]
      })
      return { hits, legs: found.legs }
    },
    "search.open"({ chunkId }) {
      const lines = codeOf(chunkId)
      if (lines !== undefined) {
        const opened = code.open(lines)
        if (opened === undefined) throw new RpcError("not_found", "no code has that id: its file has changed or gone since it was cited")
        const { committedAt, ...shown } = opened
        return { ...shown, source: "github", ts: committedAt, spans: [] }
      }
      const chunk = readChunk(db, chunkId)
      if (chunk === undefined) {
        throw new RpcError("not_found", "no chunk has that id: what it was cut from has changed or gone since the search that found it")
      }
      const { accountId, source, text, title, url, ts, visibility } = chunk
      const spans = chunk.spans.map(({ objectId, eventSeq, start, end }) => {
        // A span is current while its object's newest version is the one the chunk was cut from.
        return { objectId, start, end, current: readHead(db, { accountId, source, objectId })?.latestSeq === eventSeq }
      })
      return { text, title, url, source, ts, visibility, spans }
    }
  }
}

/** The start of a text on one line, marked where it was cut. */
function opening(text: string): string {
  const words = text.split(/\s+/).filter((word) => word !== "")
  return words.length <= OPENING_WORDS ? words.join(" ") : `${words.slice(0, OPENING_WORDS).join(" ")}…`
}
