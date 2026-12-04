import { RpcError } from "@kuroko/protocol"
import { keywordSnippet, searchKeyword } from "../index/keyword"
import { readChunk } from "../store/chunks"
import type { Db } from "../store/database"
import { readHead } from "../store/events"
import type { ServiceHandlers } from "./rpc"

/** The methods that search what the sources hold and open what a search found. */
export function searchHandlers({ db }: { db: Db }): Pick<ServiceHandlers, "search.query" | "search.open"> {
  return {
    "search.query"({ query, limit, sources, since, until }) {
      const hits = searchKeyword(db, { query, limit, sources, since, until }).flatMap(({ chunkRowid, chunkId, score }) => {
        const chunk = readChunk(db, chunkId)
        // Found and read in one turn, so the chunk is there: only the type cannot say so.
        if (chunk === undefined) return []
        const { source, unitKind, title, url, ts, visibility } = chunk
        const snippet = keywordSnippet(db, query, chunkRowid)
        return [{ chunkId, source, unitKind, title, snippet, url, ts, visibility, score, legs: ["keyword" as const] }]
      })
      return { hits, vectorSearch: "off" }
    },
    "search.open"({ chunkId }) {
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
