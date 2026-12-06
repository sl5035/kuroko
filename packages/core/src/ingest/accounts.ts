import { isSourceName, SOURCE_SECRET_SLOTS, sourceSecretName, type SourceSecretSlot } from "@kuroko/protocol"
import type { Connector } from "../connectors/contract"
import { SecretNotHeldError } from "../connectors/errors"
import { createConnector, type ConnectorRegistry } from "../connectors/registry"
import type { Clock } from "../platform/clock"
import type { Files } from "../platform/files"
import type { Http } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Secrets } from "../platform/secrets"
import type { WebSockets } from "../platform/websockets"
import type { SourceAccount } from "../store/accounts"
import type { Db } from "../store/database"
import { enqueue, type JobRequest } from "./jobs"

/** The kind of the jobs that read one stream of an account. */
export const SYNC_JOB = "sync"

/** The kinds of the jobs that are about one stream of an account: the key of each is the account's id, a colon and the stream. */
export const STREAM_JOBS: readonly string[] = [SYNC_JOB]

/** What an account's connector is built from, beside the account. */
export interface ConnectorSeams {
  /** What builds each source's connector. */
  connectors: ConnectorRegistry
  secrets: Secrets
  /** Opens the folder a source's options name, as the platform's `files` does. */
  files(root: string): Files
  http: Http
  sockets: WebSockets
  clock: Clock
  logger: Logger
}

/**
 * Builds an account's connector from what the account stores, on the secrets the core holds for it. Throws RpcError as
 * `createConnector` does.
 */
export function connectorOf(seams: ConnectorSeams, account: Pick<SourceAccount, "id" | "source" | "config">): Connector {
  const { connectors, secrets, files, http, sockets, clock, logger } = seams
  const secret = (slot: SourceSecretSlot): Promise<string> => {
    const value = secrets.get(sourceSecretName(account.id, slot))
    return value === undefined ? Promise.reject(new SecretNotHeldError(slot)) : Promise.resolve(value)
  }
  return createConnector(connectors, account.source, { config: account.config, files, http, sockets, clock, logger, secret })
}

/** What asks for one stream of an account to be read. */
export function syncRequest(accountId: string, stream: string): JobRequest {
  return { kind: SYNC_JOB, key: `${accountId}:${stream}`, payload: { accountId, stream } }
}

/** Asks for each of the streams to be read now, behind whatever else is due: a stream already waiting to be read is brought forward. */
export function queueStreams(seams: { db: Db; clock: Clock; random: Random }, accountId: string, streams: readonly string[]): void {
  for (const stream of streams) enqueue(seams, syncRequest(accountId, stream))
}

/** The slots an account's source keeps secrets in; none for a source the protocol does not name. */
export function slotsOf(source: string): readonly SourceSecretSlot[] {
  return isSourceName(source) ? SOURCE_SECRET_SLOTS[source] : []
}
