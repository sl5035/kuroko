import { isSourceName, type Settings, SOURCE_SECRET_SLOTS, sourceSecretName, type SourceSecretSlot } from "@kuroko/protocol"
import type { Connector } from "../connectors/contract"
import { SecretNotHeldError } from "../connectors/errors"
import { createConnector, sourceReach, type ConnectorRegistry } from "../connectors/registry"
import type { Clock } from "../platform/clock"
import type { Files } from "../platform/files"
import type { Http } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Secrets } from "../platform/secrets"
import type { WebSockets } from "../platform/websockets"
import type { Workers } from "../platform/workers"
import type { SourceAccount } from "../store/accounts"
import type { Db } from "../store/database"
import { enqueue, type JobRequest } from "./jobs"

/** The kind of the jobs that read one stream of an account. */
export const SYNC_JOB = "sync"

/** The kind of the jobs that read items of one stream again by id: those set aside, and those a sweep of the stream handed on. */
export const REFETCH_JOB = "refetch"

/** The kind of the jobs that compare what the store holds of one stream with everything its source lists. */
export const SWEEP_JOB = "sweep"

/** The kind of the jobs that keep the copy of one repository's code. */
export const CODE_JOB = "code"

/**
 * The kinds of the jobs that read a part of an account: the key of each is the account's id, a colon and the stream, or the
 * repository whose code it reads.
 */
export const STREAM_JOBS: readonly string[] = [SYNC_JOB, REFETCH_JOB, SWEEP_JOB, CODE_JOB]

/** What an account's connector is built from, beside the account. */
export interface ConnectorSeams {
  /** What builds each source's connector. */
  connectors: ConnectorRegistry
  secrets: Secrets
  /** Opens the folder a source's options name, as the platform's `files` does. */
  files(root: string): Files
  http: Http
  sockets: WebSockets
  /** Runs a task in a thread of its own: a folder's PDFs are read in one. */
  workers: Workers
  clock: Clock
  logger: Logger
  /** The settings as they stand, asked each time a connector is built: one of them can put an address in place of a source's own. */
  settings(): Pick<Settings, "sources.endpoints">
}

/** How a credential offered in place of an account's own stands; `problem` is a short code that says why one was refused. */
export interface CandidateStanding {
  /** Names the offer, as its `sources.replaceCredential` answered: a standing says nothing of any other offer. */
  offerId: string
  state: "checking" | "accepted" | "refused"
  problem: string | null
}

/** The credential last offered for each account since the core started: kept in memory, so a core that stops forgets every one. */
export type Candidates = Map<string, CandidateStanding>

/** The name a secret offered in place of an account's own is held under until its check has decided. It never reaches a vault. */
export function candidateSecretName(accountId: string, slot: SourceSecretSlot): string {
  return `candidate.${accountId}.${slot}`
}

/**
 * Builds an account's connector from what the account stores, on the secrets the core holds for it; with `candidate`,
 * a secret offered in place of one of them is handed out before it. Throws RpcError as `createConnector` does.
 */
export function connectorOf(
  seams: ConnectorSeams,
  account: Pick<SourceAccount, "id" | "source" | "config">,
  { candidate = false }: { candidate?: boolean } = {}
): Connector {
  const { connectors, secrets, files, http, sockets, workers, clock, logger, settings } = seams
  const secret = (slot: SourceSecretSlot): Promise<string> => {
    const offered = candidate ? secrets.get(candidateSecretName(account.id, slot)) : undefined
    const value = offered ?? secrets.get(sourceSecretName(account.id, slot))
    return value === undefined ? Promise.reject(new SecretNotHeldError(slot)) : Promise.resolve(value)
  }
  const { source } = account
  // Where the source is reached is asked here and allowed elsewhere: a connector is also built for an account that holds no credential.
  const baseUrl = isSourceName(source) ? sourceReach(connectors[source], settings()["sources.endpoints"][source]).baseUrl : undefined
  return createConnector(connectors, source, { config: account.config, files, http, sockets, workers, clock, logger, secret, baseUrl })
}

/** What asks for one stream of an account to be read. */
export function syncRequest(accountId: string, stream: string): JobRequest {
  return { kind: SYNC_JOB, key: `${accountId}:${stream}`, payload: { accountId, stream } }
}

/** What asks for the items of one stream of an account that are due to be read again by id. */
export function refetchRequest(accountId: string, stream: string): JobRequest {
  return { kind: REFETCH_JOB, key: `${accountId}:${stream}`, payload: { accountId, stream } }
}

/** What asks for one stream of an account to be compared with everything its source lists. */
export function sweepRequest(accountId: string, stream: string): JobRequest {
  return { kind: SWEEP_JOB, key: `${accountId}:${stream}`, payload: { accountId, stream } }
}

/** Asks for each of the streams to be read now, behind whatever else is due: a stream already waiting to be read is brought forward. */
export function queueStreams(seams: { db: Db; clock: Clock; random: Random }, accountId: string, streams: readonly string[]): void {
  for (const stream of streams) enqueue(seams, syncRequest(accountId, stream))
}

/** The slots an account's source keeps secrets in; none for a source the protocol does not name. */
export function slotsOf(source: string): readonly SourceSecretSlot[] {
  return isSourceName(source) ? SOURCE_SECRET_SLOTS[source] : []
}
