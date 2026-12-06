import { sourceSecretName, type MethodResult } from "@kuroko/protocol"
import { accountConfigSchema } from "../connectors/registry"
import { slotsOf } from "../ingest/accounts"
import { CHECK_JOB } from "../ingest/check"
import { isoTime } from "../ingest/encoding"
import type { Clock } from "../platform/clock"
import type { Secrets } from "../platform/secrets"
import { countAccountRows, listAccounts, listStreams, readAccountState, type AccountInUse } from "../store/accounts"
import type { Db } from "../store/database"
import { openJob } from "../store/jobs"
import type { ServiceHandlers } from "./rpc"

export interface SourcesDependencies {
  db: Db
  clock: Clock
  /** The secrets the core holds: of a source's, a listing says only whether each is held. */
  secrets: Secrets
}

type Listed = MethodResult<"sources.list">["accounts"][number]

// What no job fills in yet for a stream.
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null }
const NOT_READ = { lastOkAt: null, lastError: null }
// How an account the core does not run is listed, whatever it stores: its configuration has another shape, and nothing checks it.
const UNMANAGED = {
  managed: false,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [],
  candidate: null
}

/** The methods that report on the connected sources. */
export function sourcesHandlers({ db, clock, secrets }: SourcesDependencies): Pick<ServiceHandlers, "sources.list"> {
  /** Whether a check of an account is under way or due: one that waits for a later time, as a daily one does, is neither. */
  function isBeingChecked(accountId: string): boolean {
    const job = openJob(db, CHECK_JOB, accountId)
    return job !== undefined && (job.status === "running" || job.runAt <= isoTime(clock.now()))
  }

  function listed({ id, source, label, status, config }: AccountInUse): Listed {
    const state = readAccountState(db, id)
    const named = { accountId: id, source, label, status }
    const counts = countAccountRows(db, id)
    const rows = listStreams(db, id).map(({ stream, lastOkAt, lastError }) => ({ stream, lastOkAt, lastError, ...NOT_RUN }))
    if (state?.managed !== true) return { ...named, ...UNMANAGED, streams: rows, ...counts }
    const { containers, since } = accountConfigSchema.parse(config)
    const read = new Map(rows.map((row) => [row.stream, row]))
    return {
      ...named,
      managed: true,
      configured: state.configured,
      containers,
      since,
      identity: state.identity,
      checking: isBeingChecked(id),
      check: state.check,
      secrets: slotsOf(source).map((slot) => ({ slot, held: secrets.has(sourceSecretName(id, slot)) })),
      candidate: null,
      // The streams it is set to read, read yet or not: one it reads no more keeps its row, which is not shown.
      streams: state.streams.map((stream) => read.get(stream) ?? { stream, ...NOT_READ, ...NOT_RUN }),
      ...counts
    }
  }

  return {
    "sources.list"() {
      return { accounts: listAccounts(db).map(listed) }
    }
  }
}
