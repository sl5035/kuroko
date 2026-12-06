import { DEVELOPMENT_SOURCE_NAMES, RpcError, sourceSecretName, type MethodResult } from "@kuroko/protocol"
import { accountConfigSchema } from "../connectors/registry"
import { connectorOf, slotsOf, type ConnectorSeams } from "../ingest/accounts"
import { CHECK_JOB, ownAccount } from "../ingest/check"
import { isoTime } from "../ingest/encoding"
import { newId, type Random } from "../platform/random"
import {
  countAccountRows,
  insertManagedAccount,
  listAccounts,
  listStreams,
  readAccountState,
  type AccountInUse,
  type AccountState,
  type SourceAccount
} from "../store/accounts"
import type { Db } from "../store/database"
import { openJob } from "../store/jobs"
import type { CallContext, ServiceHandlers } from "./rpc"

export interface SourcesDependencies extends ConnectorSeams {
  db: Db
  random: Random
  /** Whether the core serves the development methods: only then does a source that exists for development connect. */
  devMethods: boolean
  /** Tells the background work that jobs may have been queued. */
  wake(): void
}

type SourcesHandlers = Pick<ServiceHandlers, "sources.list" | "sources.connect" | "sources.setSecret">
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
const ANOTHER_HELD =
  "the account holds another secret there and a check has named who it acts as: offer the new one with sources.replaceCredential"

/** The methods that report on the connected sources, and that connect an account for the core to run and take its secrets. */
export function sourcesHandlers(dependencies: SourcesDependencies): SourcesHandlers {
  const { db, clock, random, logger, secrets, devMethods } = dependencies
  const changed = ({ publish }: CallContext, accountId: string): void => publish("sources.changed", { accountIds: [accountId] })

  /** An account the core runs with how it stands, or throws RpcError `not_found`: for one that is another's, gone or on its way out. */
  function own(accountId: string): { account: SourceAccount; state: AccountState } {
    const found = ownAccount(db, accountId)
    // The id is the client's text, so the message does not repeat it.
    if (found === undefined) throw new RpcError("not_found", "no account of that id is the core's to change")
    return found
  }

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
    },
    "sources.connect"({ source, label = source, options = {} }, context) {
      if (DEVELOPMENT_SOURCE_NAMES.includes(source) && !devMethods) {
        throw new RpcError("not_found", "that source connects only on a core that serves the development methods")
      }
      const account: SourceAccount = {
        id: newId(clock, random),
        source,
        label,
        config: { containers: [], since: null, options },
        status: "connected",
        createdAt: isoTime(clock.now())
      }
      // Refused here and not at the first check: an account whose connector cannot be built could never be asked about.
      connectorOf(dependencies, account)
      insertManagedAccount(db, account)
      logger.info("sources", "connected", { accountId: account.id, source })
      changed(context, account.id)
      return { accountId: account.id }
    },
    "sources.setSecret"({ accountId, slot, value }, context) {
      const { account, state } = own(accountId)
      if (!slotsOf(account.source).includes(slot)) {
        throw new RpcError("invalid_params", "sources.setSecret params are invalid: slot: the account's source keeps no secret there")
      }
      const name = sourceSecretName(accountId, slot)
      const held = secrets.get(name)
      // The shell hands every secret over again each time it reaches the core: the one that is held changes nothing.
      if (held === value) return {}
      // Once a check has named who the account acts as, another credential is taken only through a check of its own.
      if (held !== undefined && state.identity !== null) throw new RpcError("conflict", ANOTHER_HELD)
      secrets.set(name, value)
      logger.info("sources", "secret_set", { accountId, slot })
      // A slot that was held is listed as it was, so there is nothing to tell of it.
      if (held === undefined) changed(context, accountId)
      return {}
    }
  }
}
