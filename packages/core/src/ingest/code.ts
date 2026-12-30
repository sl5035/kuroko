import type { Settings } from "@kuroko/protocol"
import { z } from "zod"
import type { CodeCommit, CodeEntry, CodeReader } from "../connectors/contract"
import { SOURCE as GITHUB_SOURCE } from "../connectors/github/names"
import { accountConfigSchema } from "../connectors/registry"
import type { Random } from "../platform/random"
import { listAccounts, readAccount, readAccountState, type SourceAccount } from "../store/accounts"
import type { CodeStore, RepositoryRef } from "../store/code"
import type { Db } from "../store/database"
import { limitedUntil, saveLimit } from "../store/streamRuns"
import { CODE_JOB, connectorOf, type ConnectorSeams } from "./accounts"
import { isoTime } from "./encoding"
import { enqueue, type JobHandlers, type JobRequest } from "./jobs"
import { isRead, outcomeOfFailure, RUN_LIMIT_MS, type AccountStops, type RunOutcome } from "./syncJob"

/** How often a repository is asked for a newer commit, in milliseconds. */
export const CODE_EVERY_MS = 300_000
/** How long a repository whose code cannot be read waits for the next try, in milliseconds. */
export const CODE_BLOCKED_MS = 3_600_000
/** The largest file whose text is read, in bytes: what is larger is made by a machine, and no question is about its lines. */
export const MOST_FILE_BYTES = 200_000
/** The most files, and the most bytes of them, one repository is read with. */
export const MOST_FILES = 60_000
export const MOST_BYTES = 300_000_000
/** The most files, and about the most bytes of them, one request asks for. */
export const BATCH_FILES = 100
export const BATCH_BYTES = 1_000_000

// Files of other things than text, files a tool writes, and files that hold keys: a key must never reach a model.
const NOT_READ = [
  /\.(?:png|jpe?g|gif|webp|avif|bmp|tiff?|ico|icns|svg|pdf|psd|ai|sketch|fig|woff2?|ttf|otf|eot)$/i,
  /\.(?:mp3|mp4|m4a|mov|webm|wav|ogg|flac|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|war|dmg|pkg|deb|rpm)$/i,
  /\.(?:wasm|node|dylib|so|dll|exe|bin|dat|class|pyc|o|a|lib|parquet|sqlite3?|db|onnx|pt|safetensors|gguf)$/i,
  /\.(?:min\.(?:js|css)|map|snap|lock)$/i,
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|npm-shrinkwrap\.json|go\.sum)$/i,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)\.env(?!\.(?:example|sample|template)$)[^/]*$/i,
  /\.(?:pem|key|p12|pfx|p8|jks|keystore|kdbx|mobileprovision)$/i,
  /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|\.pgpass|credentials(?:\.json)?)$/i
]

/** Whether a file of a repository is read: text a person wrote, of a size a person reads. */
export function isReadCode({ path, bytes }: Pick<CodeEntry, "path" | "bytes">): boolean {
  return bytes > 0 && bytes <= MOST_FILE_BYTES && !NOT_READ.some((pattern) => pattern.test(path))
}

export interface CodeSeams extends ConnectorSeams {
  db: Db
  random: Random
  stops: AccountStops
  code: CodeStore
  settings(): Pick<Settings, "sources.endpoints" | "sources.code">
  /** Told after each run of a repository's reading: how its copy stands may have changed. */
  onChanged(accountId: string): void
}

/** What a commit's reading goes on from in its next run: held in memory, so a core that stops asks for the commit again. */
interface Listing {
  commit: CodeCommit
  files: CodeEntry[]
}

/** How one run of a repository's reading ended. */
type CodeOutcome = RunOutcome | { kind: "too_large" }

const REQUEST_SCHEMA = z.strictObject({ accountId: z.string(), repositoryId: z.string() })

/** Asks for the code of each repository an account reads: of none while the setting is off, and for an account of another source. */
export function queueCode(seams: Pick<CodeSeams, "db" | "clock" | "random" | "settings">, accountId: string): void {
  const account = readAccount(seams.db, accountId)
  if (account === undefined || !seams.settings()["sources.code"] || !isRead(account, readAccountState(seams.db, accountId))) return
  for (const repositoryId of repositoriesOf(account)) enqueue(seams, codeRequest({ accountId, repositoryId }))
}

/** Brings the copies in step with what is chosen: erases those nothing asks for any more, and asks for every other one's newest commit. */
export function settleCode(seams: Pick<CodeSeams, "db" | "clock" | "random" | "logger" | "code" | "settings">): void {
  const repositories = dropUnreadCode(seams)
  if (repositories > 0) seams.logger.info("ingest", "code_erased", { repositories })
  for (const { id } of listAccounts(seams.db)) queueCode(seams, id)
}

/** Erases the copy of every repository that is chosen no more, whose account is on its way out, or of every one while the setting is off. */
function dropUnreadCode({ db, code, settings }: Pick<CodeSeams, "db" | "code" | "settings">): number {
  const kept = settings()["sources.code"] ? listAccounts(db) : []
  return code.keepOnly(kept.flatMap((account) => repositoriesOf(account).map((repositoryId) => ({ accountId: account.id, repositoryId }))))
}

/** What a job runner needs to keep a copy of the code of the repositories an account reads. */
export function codeHandlers(seams: CodeSeams): JobHandlers {
  const { db, clock, logger, stops, settings } = seams
  const listings = new Map<string, Listing>()

  /** The account, while the code of the repository is to be read; asked again after each wait, for any of it may have changed meanwhile. */
  function readNow({ accountId, repositoryId }: RepositoryRef): SourceAccount | undefined {
    const account = readAccount(db, accountId)
    const wanted = settings()["sources.code"] && isRead(account, readAccountState(db, accountId))
    return wanted && account !== undefined && repositoriesOf(account).includes(repositoryId) ? account : undefined
  }

  return {
    [CODE_JOB]: async (payload, jobSignal) => {
      const ref = REQUEST_SCHEMA.parse(payload)
      const request = codeRequest(ref)
      const account = readNow(ref)
      if (account === undefined || readAccountState(db, ref.accountId)?.check?.answer?.problem === "auth_failed") {
        listings.delete(request.key)
        return
      }
      const now = clock.now()
      const limited = limitedUntil(db, ref.accountId, isoTime(now))
      if (limited !== null) return enqueue(seams, { ...request, delayMs: Date.parse(limited) - now })
      const reader = connectorOf(seams, account).code
      if (reader === undefined) return
      const stopped = stops.signal(ref.accountId)
      const signal = jobSignal === undefined ? stopped : AbortSignal.any([jobSignal, stopped])
      const startedAt = clock.monotonic()
      const outcome = await readCode(seams, reader, ref, { listings, key: request.key, signal, wanted: () => readNow(ref) !== undefined })
      const delayMs = settle(seams, ref, outcome)
      if (outcome.kind !== "more" && outcome.kind !== "paced" && outcome.kind !== "limited") listings.delete(request.key)
      if (delayMs !== undefined) enqueue(seams, { ...request, delayMs })
      const { files = 0, reading = null } = seams.code.standings(ref.accountId).find((one) => one.repositoryId === ref.repositoryId) ?? {}
      const durationMs = Math.round(clock.monotonic() - startedAt)
      const left = reading === null ? 0 : reading.total - reading.done
      logger.info("ingest", "code_run", { accountId: ref.accountId, outcome: outcome.kind, files, left, durationMs })
      seams.onChanged(ref.accountId)
    }
  }
}

interface Reading {
  listings: Map<string, Listing>
  key: string
  signal: AbortSignal
  /** Whether the code is still to be read: nothing more is stored of it once it is not. */
  wanted(): boolean
}

/** Reads what a repository's newest commit holds that its copy does not, a batch at a time, and makes that commit the copy once it is whole. */
async function readCode(
  { clock, code }: CodeSeams,
  reader: CodeReader,
  ref: RepositoryRef,
  { listings, key, signal, wanted }: Reading
): Promise<CodeOutcome> {
  const startedAt = clock.monotonic()
  try {
    let listing = listings.get(key)
    if (listing === undefined) {
      const commit = await reader.newest(ref.repositoryId, signal)
      const at = isoTime(clock.now())
      if (!wanted()) return { kind: "stopped" }
      const held = code.copies().find((copy) => copy.accountId === ref.accountId && copy.repositoryId === ref.repositoryId)
      // Nothing committed yet, or nothing since: the repository's own name and address are read anew with its next commit.
      if (commit === null || held?.commit === commit.commit) {
        code.checked(ref, at)
        return { kind: "current", windowEnd: at }
      }
      const entries = await reader.files(ref.repositoryId, commit, signal)
      const files = entries?.filter(isReadCode) ?? []
      if (entries === null || files.length > MOST_FILES || bytesOf(files) > MOST_BYTES) return { kind: "too_large" }
      listing = { commit, files }
      listings.set(key, listing)
    }
    const { commit, files } = listing
    const sizes = new Map(files.map(({ blob, bytes }) => [blob, bytes]))
    let missing = wanted() ? code.missing(ref, [...sizes.keys()]) : []
    while (missing.length > 0) {
      const batch = nextBatch(missing, sizes)
      const contents = await reader.texts(commit, batch, signal)
      if (signal.aborted || !wanted()) return { kind: "stopped" }
      code.keep(ref, contents)
      missing = missing.slice(batch.length)
      code.reading(ref, { done: sizes.size - missing.length, total: sizes.size })
      const hold = reader.holdUntil()
      if (missing.length > 0 && hold !== null) return { kind: "paced", until: Date.parse(hold) }
      if (missing.length > 0 && clock.monotonic() - startedAt >= RUN_LIMIT_MS) return { kind: "more" }
    }
    if (signal.aborted || !wanted()) return { kind: "stopped" }
    // The copy can have been erased and asked for again while a batch was on its way: what went with it is read once more.
    if (code.missing(ref, [...sizes.keys()]).length > 0) return { kind: "more" }
    const at = isoTime(clock.now())
    code.install(ref, commit, files, at)
    return { kind: "current", windowEnd: at }
  } catch (err) {
    if (signal.aborted) return { kind: "stopped" }
    const outcome = outcomeOfFailure(err, clock.now())
    if (outcome === undefined) throw err
    return outcome
  }
}

/** Writes what an outcome says of a repository's code, and returns how long its next run waits; undefined where something else asks for it. */
function settle({ db, clock, code }: CodeSeams, ref: RepositoryRef, outcome: CodeOutcome): number | undefined {
  const now = clock.now()
  switch (outcome.kind) {
    // The streams meet a refused credential too, and their reads tell it as the account's check: one that passes asks for the code again.
    case "stopped":
    case "secret_not_held":
    case "auth_failed":
      return undefined
    case "current":
    case "unavailable":
      return CODE_EVERY_MS
    case "more":
      return 0
    case "paced":
      return Math.max(0, outcome.until - now)
    case "limited":
      saveLimit(db, { accountId: ref.accountId, resource: outcome.resource, until: isoTime(outcome.until), at: isoTime(now) })
      return outcome.until - now
    case "blocked":
    case "cursor_expired":
    case "too_large":
      code.failed(ref, outcome.kind === "blocked" ? outcome.code : outcome.kind)
      return CODE_BLOCKED_MS
  }
}

function codeRequest({ accountId, repositoryId }: RepositoryRef): JobRequest {
  return { kind: CODE_JOB, key: `${accountId}:${repositoryId}`, payload: { accountId, repositoryId } }
}

/** The repositories an account of the one source that holds code chose; none for any other account. */
function repositoriesOf({ source, config }: Pick<SourceAccount, "source" | "config">): string[] {
  if (source !== GITHUB_SOURCE) return []
  const parsed = accountConfigSchema.safeParse(config)
  return parsed.success ? parsed.data.containers : []
}

function bytesOf(files: readonly CodeEntry[]): number {
  return files.reduce((sum, { bytes }) => sum + bytes, 0)
}

/** The next contents to ask for: as many as fit one request, and one at the least. */
function nextBatch(missing: readonly string[], sizes: ReadonlyMap<string, number>): string[] {
  let bytes = 0
  let count = 0
  for (const blob of missing.slice(0, BATCH_FILES)) {
    bytes += sizes.get(blob) ?? 0
    if (count > 0 && bytes > BATCH_BYTES) break
    count += 1
  }
  return missing.slice(0, count)
}
