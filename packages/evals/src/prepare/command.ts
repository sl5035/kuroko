import fs from "node:fs"
import { parseArgs } from "node:util"
import { startCore, type StartCoreOptions } from "@kuroko/core"
import { openStore, secretsFromEnv, tallyReadings, type ReadingTally } from "@kuroko/core/bench"
import { connectCore, homePaths } from "@kuroko/core/client"
import type { Clock } from "@kuroko/core/clock"
import type { Client } from "@kuroko/protocol"
import { z } from "zod"
import { commitNow, EMBED_POLL_MS, inLanes } from "../answers/command"
import { KEY_NAME } from "../answers/models"
import { readWorkspace, type Workspace } from "../answers/workspace"
import { SILENT } from "../bench/search"
import type { EvalHost } from "../cli"
import { inCalendarZone } from "../extraction/command"
import { homeFiles, readPrepared, workspaceHash, type HomeFiles, type Linking, type Prepared } from "./homes"

/** How many homes are prepared at a time unless a run is told otherwise. */
export const DEFAULT_PREPARE_CONCURRENCY = 4
/**
 * How many looks at a core in a row may find its work where it was before it is given up: twenty minutes of them, past the core's
 * own first three tries again of a reading the provider failed.
 */
export const MOST_STILL_POLLS = 4_800

export interface PrepareOptions {
  workspaces: string[]
  homes: string
  linkings: Linking[]
  concurrency: number
  limitUsd: number
  /** Whether a home prepared already is prepared again from scratch, as after a change to how the core reads. */
  again: boolean
}

export interface PrepareSeams {
  clock: Clock
  /** What a test starts each home's core with in place of the real seams and adapters. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
  /** Waits while a core's background work goes on; a test moves its own clock here. */
  pause?: (ms: number) => Promise<void>
}

/** One home to prepare: a workspace under one setting of linking. */
interface Job {
  workspace: Workspace
  linking: Linking
  files: HomeFiles
}

/** What a run has in hand while it prepares. */
interface Run {
  host: EvalHost
  seams: PrepareSeams
  apiKey: string
  again: boolean
  /** The commit the code was at as the run began: the code that prepared every home it prepares. */
  commit: string | null
  /** What each home this run prepares has cost so far, by its data folder. */
  spent: Map<string, number>
  pastLimit: () => boolean
}

const EXIT_DONE = 0
const EXIT_NOT_DONE = 1
const CLIENT_NAME = "evals"
const NO_KEY = "no key to prepare with: set OPENAI_API_KEY"
const LINKING_CHOICES: Readonly<Record<string, Linking[]>> = { on: ["on"], off: ["off"], both: ["on", "off"] }
// macOS holds a socket's path in 104 bytes, and one of them ends the string; a core's socket lies inside its home.
const MOST_SOCKET_PATH_BYTES = 103
const CASSETTE_LINE_SCHEMA = z.looseObject({ model: z.string() })

/** Reads the arguments of `prepare`, or returns undefined when they cannot be understood. */
export function parsePrepareArgs(args: string[]): PrepareOptions | undefined {
  let values: Record<string, string | string[] | boolean | undefined>
  try {
    values = parseArgs({
      args,
      options: {
        workspace: { type: "string", multiple: true },
        homes: { type: "string" },
        linking: { type: "string" },
        concurrency: { type: "string" },
        "limit-usd": { type: "string" },
        again: { type: "boolean" }
      },
      strict: true,
      allowPositionals: false
    }).values
  } catch (err) {
    if (err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")) return undefined
    throw err
  }
  const { workspace: workspaces = [], homes, linking = "both", concurrency = String(DEFAULT_PREPARE_CONCURRENCY) } = values
  const limit = values["limit-usd"]
  if (!Array.isArray(workspaces) || typeof homes !== "string" || typeof linking !== "string" || typeof concurrency !== "string")
    return undefined
  const linkings = Object.hasOwn(LINKING_CHOICES, linking) ? LINKING_CHOICES[linking] : undefined
  if (workspaces.length === 0 || homes === "" || linkings === undefined || typeof limit !== "string") return undefined
  if (!/^\d+(\.\d+)?$/.test(limit) || !/^[1-9]\d?$/.test(concurrency)) return undefined
  return { workspaces, homes, linkings, concurrency: Number(concurrency), limitUsd: Number(limit), again: values.again === true }
}

/**
 * Prepares a home for each workspace under each setting of linking asked for: loads the workspace into a core of its own on that
 * folder that reads its chunks for search, waits until every chunk has its vector, every chunk the core reads its reading and every
 * note its vector, and keeps the core's model calls and what came of it beside the folder. A home prepared already is left as it is
 * unless the run is to prepare it again, and a half-prepared one is prepared again from scratch.
 * Resolves to 0 once every home asked for is prepared.
 */
export async function runPrepare(options: PrepareOptions, host: EvalHost, seams: PrepareSeams): Promise<number> {
  const apiKey = secretsFromEnv(host.env)[KEY_NAME]
  if (apiKey === undefined) {
    host.stderr.write(`${NO_KEY}\n`)
    return EXIT_NOT_DONE
  }
  const workspaces = options.workspaces.map(readWorkspace)
  const names = workspaces.map(({ name }) => name)
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  if (twice !== undefined) {
    host.stderr.write(`two of the workspaces are named ${twice}: a home is kept under its workspace's name\n`)
    return EXIT_NOT_DONE
  }
  const jobs = workspaces.flatMap((workspace) =>
    options.linkings.map((linking) => ({ workspace, linking, files: homeFiles(options.homes, workspace.name, linking) }))
  )
  const deep = jobs.find(({ files }) => Buffer.byteLength(homePaths(files.home).socket) > MOST_SOCKET_PATH_BYTES)
  if (deep !== undefined) {
    const bytes = Buffer.byteLength(homePaths(deep.files.home).socket)
    host.stderr.write(
      `a core's socket in ${deep.files.home} would take ${bytes} bytes, ${MOST_SOCKET_PATH_BYTES} at most: name a shorter --homes\n`
    )
    return EXIT_NOT_DONE
  }
  const spent = new Map<string, number>()
  const total = (): number => [...spent.values()].reduce((sum, cost) => sum + cost, 0)
  const run: Run = { host, seams, apiKey, again: options.again, commit: commitNow(), spent, pastLimit: () => total() > options.limitUsd }
  const done = new Set<string>()
  await inLanes(jobs, options.concurrency, run.pastLimit, async (job) => {
    const name = `${job.workspace.name} ${job.linking}`
    try {
      const outcome = await prepared(run, job)
      if (outcome === undefined) {
        host.stdout.write(`${name}: stopped at the limit before every chunk was read, so it is prepared again from scratch\n`)
        return
      }
      done.add(job.files.home)
      host.stdout.write(`${name}: ${outcome.already ? "prepared already, " : ""}${numbers(outcome.prepared)}\n`)
    } catch (err) {
      // A home whose preparation failed stays half-prepared, and the next run prepares it again from scratch.
      host.stderr.write(`${name}: not prepared: ${err instanceof Error ? err.message : String(err)}\n`)
    }
  })
  host.stdout.write(`prepared ${done.size} of ${jobs.length} homes; this run's model calls cost $${total().toFixed(4)}\n`)
  if (run.pastLimit()) host.stdout.write(`stopped: this run's model calls cost more than the limit of $${options.limitUsd}\n`)
  return done.size === jobs.length ? EXIT_DONE : EXIT_NOT_DONE
}

/** The numbers a prepared home is told by. */
function numbers({ chunks, read, unanswered, notes, seconds, costUsd }: Prepared): string {
  const cost = costUsd === null ? "an unknown cost" : `$${costUsd.toFixed(4)}`
  return `${chunks} chunks (${read} read, ${unanswered} unanswered), ${notes} notes, ${Math.round(seconds)} s, ${cost}`
}

/**
 * Prepares one home, or reads what its preparation came to where it was done already; undefined when the run's limit stopped it.
 * Throws for a home prepared from other files of the workspace, and for one that a running core owns.
 */
async function prepared(run: Run, { workspace, linking, files }: Job): Promise<{ prepared: Prepared; already: boolean } | undefined> {
  const hash = workspaceHash(workspace.dir)
  // Read only to be kept: a home prepared again is never asked what an earlier preparation of it came to.
  const kept = run.again ? undefined : readPrepared(files)
  if (kept !== undefined) {
    if (kept.workspaceHash !== hash)
      throw new Error(`it was prepared from other files of the workspace: remove ${files.home} or give --again to prepare it`)
    return { prepared: kept, already: true }
  }
  const wasPrepared = fs.existsSync(files.prepared)
  if (wasPrepared || fs.existsSync(files.home) || fs.existsSync(files.cassette)) {
    await refuseIfServed(run, files.home)
    // What says a home is prepared goes first: a run stopped in between leaves the home half-prepared.
    fs.rmSync(files.prepared, { force: true })
    fs.rmSync(files.home, { recursive: true, force: true })
    fs.rmSync(files.cassette, { force: true })
    const why = wasPrepared
      ? "prepared already, and prepared again from scratch as asked"
      : "half-prepared, so it is prepared again from scratch"
    run.host.stdout.write(`${workspace.name} ${linking}: ${why}\n`)
  }
  const began = run.seams.clock.monotonic()
  const reading = await readOnOwnCore(run, { workspace, linking, files })
  if (reading === undefined) return undefined
  const done: Prepared = {
    workspace: workspace.name,
    linking,
    workspaceHash: hash,
    chunks: reading.chunks,
    ...readingsIn(files.home, run.seams.clock),
    seconds: (run.seams.clock.monotonic() - began) / 1_000,
    costUsd: reading.costUsd,
    models: modelsIn(files.cassette),
    commit: run.commit
  }
  // Written last, beside the home and moved into place, so that a home is never taken as prepared before it is.
  fs.writeFileSync(`${files.prepared}.tmp`, `${JSON.stringify(done, null, 2)}\n`)
  fs.renameSync(`${files.prepared}.tmp`, files.prepared)
  return { prepared: done, already: false }
}

/** Throws when a running core owns a folder: a half-prepared home is taken away only while nothing uses it. */
async function refuseIfServed({ seams }: Run, home: string): Promise<void> {
  // Starting a core takes the folder's lock, and is refused while another core holds it.
  const core = await startCore({ home, ...seams.core })
  await core.stop()
}

/**
 * Loads the workspace into a core of its own on the home that reads its chunks for search, with every model call recorded beside it,
 * and waits until that work is done; resolves to the chunks loaded and what the calls cost, or to undefined once the run's limit
 * stopped it.
 */
async function readOnOwnCore(run: Run, { workspace, linking, files }: Job): Promise<Pick<Prepared, "chunks" | "costUsd"> | undefined> {
  const { seams, apiKey } = run
  const pause = seams.pause ?? ((ms: number) => seams.clock.sleep(ms))
  fs.mkdirSync(files.home, { recursive: true })
  const cassette = { record: (line: string) => fs.appendFileSync(files.cassette, `${line}\n`) }
  // The days of a home's lines are read in one zone on every Mac, as the answers on it are.
  const platform = { ...seams.core?.platform, clock: inCalendarZone(seams.clock) }
  const own = {
    home: files.home,
    devMethods: true,
    cassette,
    topicsByMeaning: linking === "on",
    readLoadedWorkspaces: true,
    ...seams.core,
    platform
  }
  const core = await startCore(own)
  try {
    const client = await connectCore({ socketPath: core.socketPath, client: CLIENT_NAME })
    try {
      await client.call("secrets.set", { name: KEY_NAME, value: apiKey })
      const { chunks, heldBack } = await client.call("dev.seed", { path: workspace.dir })
      if (heldBack > 0) throw new Error(`${heldBack} events are dated after now and were not loaded`)
      if (!(await untilReadAndEmbedded(run, client, { home: files.home, chunks }, pause))) return undefined
      const costUsd = await costOf(client)
      run.spent.set(files.home, costUsd ?? 0)
      return { chunks, costUsd }
    } finally {
      client.close()
    }
  } finally {
    await core.stop()
  }
}

/**
 * Waits until every chunk has its vector, every chunk the core reads its reading and every note its vector; false once the run's
 * limit stopped it. Throws when the core cannot search by meaning, and when its work has not moved in `MOST_STILL_POLLS` looks.
 */
async function untilReadAndEmbedded(
  run: Run,
  client: Client,
  { home, chunks }: { home: string; chunks: number },
  pause: (ms: number) => Promise<void>
): Promise<boolean> {
  let last = ""
  let still = 0
  for (;;) {
    run.spent.set(home, (await costOf(client)) ?? 0)
    if (run.pastLimit()) return false
    const { vectorSearch, models, vectors, notes } = await client.call("health", {})
    if (!vectorSearch || !models.embedding)
      throw new Error("the core cannot search by meaning: it has no vector index or no embedding model")
    if (vectors.embedded === chunks && vectors.waiting === 0 && notes.waiting === 0 && notes.unembedded === 0) return true
    const now = JSON.stringify([vectors, notes])
    still = now === last ? still + 1 : 0
    last = now
    if (still === MOST_STILL_POLLS) throw new Error(`the core's reading and embedding did not move in ${MOST_STILL_POLLS} looks at it`)
    await pause(EMBED_POLL_MS)
  }
}

/** What every model call the core has metered cost together; null while none of them has a price. */
export async function costOf(client: Client): Promise<number | null> {
  const { usage } = await client.call("usage.summary", {})
  const priced = usage.flatMap(({ costUsd }) => (costUsd === null ? [] : [costUsd]))
  return priced.length === 0 ? null : priced.reduce((sum, cost) => sum + cost, 0)
}

/** How the readings for search a stopped core's store holds came out. */
export function readingsIn(home: string, clock: Clock): ReadingTally {
  const db = openStore({ paths: homePaths(home), clock, logger: SILENT, vecExtensionPath: null })
  try {
    return tallyReadings(db)
  } finally {
    db.close()
  }
}

/** The models a cassette's calls name, each once, in the order each was first called. */
function modelsIn(cassette: string): string[] {
  if (!fs.existsSync(cassette)) return []
  const lines = fs
    .readFileSync(cassette, "utf8")
    .split("\n")
    .filter((line) => line !== "")
  return [...new Set(lines.map((line) => CASSETTE_LINE_SCHEMA.parse(JSON.parse(line)).model))]
}
