import path from "node:path"
import { RpcError } from "@kuroko/protocol"
import { cursorSchema, type Connector } from "../connectors/contract"
import { createConnector } from "../connectors/registry"
import { derivationHandlers } from "../ingest/derive"
import { isoTime } from "../ingest/encoding"
import { drain } from "../ingest/jobs"
import { syncStream } from "../ingest/sync"
import type { Clock } from "../platform/clock"
import { canonicalPath, type Files } from "../platform/files"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { countAccountRows, insertAccount, readAccount, readStream, type SourceAccount } from "../store/accounts"
import type { Db } from "../store/database"
import type { ServiceHandlers } from "./rpc"

export interface DevDependencies {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /** Opens the folder a client names, as the platform's `files` does. */
  files(root: string): Files
  /** Tells the background work that jobs may have been queued. */
  wake(): void
}

const SOURCE = "fixture"
// The end of a window that holds nothing back.
const END_OF_TIME = "9999-12-31T23:59:59.999Z"

/** The development methods, which a core serves only when it was started to. */
export function devHandlers({ db, clock, random, logger, files, wake }: DevDependencies): Pick<ServiceHandlers, "dev.seed"> {
  const seams = { db, clock, random, logger }
  return {
    async "dev.seed"(params) {
      const folder = await workspaceFolder(files, params.path)
      const connector = createConnector(SOURCE, { files, config: { path: folder } })
      const streams = await workspaceStreams(connector)
      const account = fixtureAccount(db, clock, folder)
      let rejected = 0
      try {
        for (const stream of streams) rejected += (await syncStream(seams, { account, connector, stream })).failures
        // A seed answers once everything it loaded can be searched, so neither a quiet period nor a retry delay is waited out.
        await drain(seams, derivationHandlers(seams), { ignoreDelays: true })
      } finally {
        // What a run that failed part-way has queued is left to the background work.
        wake()
      }
      const { events, chunks } = countAccountRows(db, account.id)
      const heldBack = await countHeldBack(seams, connector, account.id, streams)
      return { accountId: account.id, streams: streams.length, events, chunks, rejected, heldBack }
    }
  }
}

/**
 * The folder a path names, by its one path on disk, so that a folder is the same workspace however its path was written;
 * throws RpcError `not_found` when no folder is there.
 */
async function workspaceFolder(files: (root: string) => Files, given: string): Promise<string> {
  const written = path.resolve(given)
  if ((await files(written).stat("."))?.isDirectory !== true) throw new RpcError("not_found", "dev.seed was given a path that is no folder")
  return canonicalPath(written)
}

/** The streams of a workspace folder, or throws RpcError `not_found` when it has none. */
async function workspaceStreams(connector: Connector): Promise<string[]> {
  const streams = await connector.streams()
  if (streams.length > 0) return streams
  throw new RpcError("not_found", "the folder holds no stream to load: a stream is a file named <stream>.jsonl")
}

/** How many events the streams hold beyond where a load that ends now left their cursors: from the first one dated after now. */
async function countHeldBack(
  { db, clock }: { db: Db; clock: Clock },
  connector: Connector,
  accountId: string,
  streams: string[]
): Promise<number> {
  let heldBack = 0
  for (const stream of streams) {
    const cursor = cursorSchema.parse(readStream(db, { accountId, stream })?.cursor ?? null)
    for await (const batch of connector.sync(stream, cursor, { end: END_OF_TIME })) {
      heldBack += batch.events.length
      // A batch that is only counted is read like one that is stored, so the event loop gets its turn after it too.
      await clock.turn()
    }
  }
  return heldBack
}

/**
 * The account a workspace folder is loaded into, made when the folder is first loaded. Its id comes from the folder's
 * name alone, so the same workspace gives the same ids wherever its folder lies and however often it is loaded.
 */
function fixtureAccount(db: Db, clock: Clock, folder: string): SourceAccount {
  const name = path.basename(folder)
  const account: SourceAccount = {
    id: `${SOURCE}-${name}`,
    source: SOURCE,
    label: name,
    config: { path: folder },
    status: "connected",
    createdAt: isoTime(clock.now())
  }
  const existing = readAccount(db, account.id)
  if (existing === undefined) {
    insertAccount(db, account)
    return account
  }
  // The cursors of the folder loaded first say nothing of another folder's files, whatever the two are called.
  if (JSON.stringify(existing.config) !== JSON.stringify(account.config)) {
    throw new RpcError("conflict", `account ${account.id} already holds another folder of that name`)
  }
  return existing
}
