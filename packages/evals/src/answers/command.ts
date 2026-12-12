import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import { secretsFromEnv, type ModelRunner } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { tempHome } from "@kuroko/core/testing"
import type { Client } from "@kuroko/protocol"
import { z } from "zod"
import type { EvalHost } from "../cli"
import { answerVersion, type Asked } from "./answer"
import { gatherEvidence, ITEMS_IN_PLAY, MOST_TRACKER_ITEMS, TOP_HITS, type Evidence } from "./evidence"
import { EVERY_KIND_PROMPT_HASH } from "./everyKindHash"
import { ANSWER_LINE_SCHEMA, VERSION_NAMES, VERSIONS, type AnswerLine, type VersionName } from "./line"
import { ANSWER_MODELS, ANSWER_ROLES, EMBEDDING_MODEL, KEY_NAME, openModels, PROVIDER } from "./models"
import { CHECK_EFFORT, PROMPT_HASH, readJson } from "./prompt"
import { readWorkspace, type Workspace } from "./workspace"

/** What a run stops at, in dollars, unless it is told otherwise. */
export const DEFAULT_LIMIT_USD = 5
/** How many questions are being answered at a time unless a run is told otherwise. */
export const DEFAULT_CONCURRENCY = 4

export interface AnswersOptions {
  workspaces: string[]
  versions: VersionName[]
  /** The answers file; undefined only for a run that prints one question's answers and keeps none. */
  out: string | undefined
  limitUsd: number
  concurrency: number
  /** One question to print the answers of, as its id in the workspace or as its own words. */
  question: string | undefined
}

export interface AnswersSeams {
  clock: Clock
  /** What a test starts each workspace's core with in place of the real seams and adapters. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
  /** What a test has the versions ask in place of a runner built on the provider. */
  runner?: ModelRunner
  /** Gives a core's background work time to go on; a test moves its own clock here, and a run waits on the real one. */
  letWorkGoOn?: () => Promise<void>
}

/** What is said beside an answers file of how its answers were made; a run goes on in a file only under the same. */
interface Meta {
  provider: string
  models: { answer: string; answerEffort: string; small: string; smallEffort: string; checkEffort: string; embedding: string | null }
  topHits: number
  mostTrackerItems: number
  itemsInPlay: string
  /** The hash of the first seven versions' prompts. */
  promptHash: string
  /** The hash of the prompts of every later version, told every kind of evidence. */
  everyKindPromptHash: string
  /** The commit the code was at when the file was last written to; null where no checkout says. */
  commit: string | null
}

/** What a run has in hand while it answers. */
interface Run {
  host: EvalHost
  clock: Clock
  runner: ModelRunner
  apiKey: string
  seams: AnswersSeams
}

const EXIT_DONE = 0
const EXIT_NOT_DONE = 1
const CLIENT_NAME = "evals"
const NO_KEY = "no key to answer with: set OPENAI_API_KEY"
/** How long a run waits between two looks at whether a core has every vector. */
export const EMBED_POLL_MS = 250
// Twenty minutes of polls: a batch of vectors that failed is asked for again after half a minute, then after longer.
const MOST_EMBED_POLLS = 4_800
const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../../../..")
// The question a run prints the answers of when it is given in its own words and is none of the workspace's.
const ASKED_ID = "asked"

/** Reads the arguments of `answers`, or returns undefined when they cannot be understood. */
export function parseAnswersArgs(args: string[]): AnswersOptions | undefined {
  let values: Record<string, string | string[] | boolean | undefined>
  try {
    values = parseArgs({
      args,
      options: {
        workspace: { type: "string", multiple: true },
        versions: { type: "string" },
        out: { type: "string" },
        "limit-usd": { type: "string" },
        concurrency: { type: "string" },
        question: { type: "string" }
      },
      strict: true,
      allowPositionals: false
    }).values
  } catch (err) {
    if (err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")) return undefined
    throw err
  }
  const { workspace: workspaces = [], versions: named, out, question } = values
  const limit = values["limit-usd"] ?? String(DEFAULT_LIMIT_USD)
  const concurrency = values.concurrency ?? String(DEFAULT_CONCURRENCY)
  if (!Array.isArray(workspaces) || typeof named !== "string" || typeof limit !== "string" || typeof concurrency !== "string")
    return undefined
  const versions = named.split(",").filter(isVersion)
  const everyVersionOnce = versions.length === named.split(",").length && new Set(versions).size === versions.length
  if (workspaces.length === 0 || !everyVersionOnce || !/^\d+(\.\d+)?$/.test(limit) || !/^[1-9]\d?$/.test(concurrency)) return undefined
  if ((out !== undefined && typeof out !== "string") || (question !== undefined && typeof question !== "string")) return undefined
  // One question is printed and not kept, so it takes no file; every other run is kept in one.
  if (question === undefined ? out === undefined : workspaces.length !== 1 || question === "") return undefined
  return { workspaces, versions, out, limitUsd: Number(limit), concurrency: Number(concurrency), question }
}

function isVersion(name: string): name is VersionName {
  return VERSION_NAMES.some((version) => version === name)
}

/**
 * Loads each workspace into a core of its own, puts its questions to the named versions and appends an answer a line to the file,
 * or prints one question's answers. Resolves to the exit status: 0 when the file holds an answer for all that was asked for.
 */
export async function runAnswers(options: AnswersOptions, host: EvalHost, seams: AnswersSeams): Promise<number> {
  const apiKey = secretsFromEnv(host.env)[KEY_NAME]
  if (apiKey === undefined) {
    host.stderr.write(`${NO_KEY}\n`)
    return EXIT_NOT_DONE
  }
  const workspaces = options.workspaces.map(readWorkspace)
  const names = workspaces.map(({ name }) => name)
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  if (twice !== undefined) {
    host.stderr.write(`two of the workspaces are named ${twice}: an answer is kept under its workspace's name\n`)
    return EXIT_NOT_DONE
  }
  const models =
    seams.runner === undefined
      ? openModels({ clock: seams.clock, provider: PROVIDER, apiKey, roles: ANSWER_ROLES })
      : { runner: seams.runner, close() {} }
  const run: Run = { host, clock: seams.clock, runner: models.runner, apiKey, seams }
  try {
    const [workspace] = workspaces
    if (options.question !== undefined && workspace !== undefined) return await printOne(run, workspace, options.versions, options.question)
    if (options.out === undefined) return EXIT_NOT_DONE
    return await answerAll(run, workspaces, { ...options, out: path.resolve(options.out) })
  } finally {
    models.close()
  }
}

/** Puts every question that the file holds no answer of to each version, a workspace after the other, until done or past the limit. */
async function answerAll(run: Run, workspaces: readonly Workspace[], options: AnswersOptions & { out: string }): Promise<number> {
  const { host, clock, runner } = run
  const { out, versions, limitUsd, concurrency } = options
  const metaFile = `${out}.meta.json`
  const meta = metaNow()
  const kept = fs.existsSync(metaFile) ? fs.readFileSync(metaFile, "utf8") : undefined
  if (kept !== undefined && !sameMaking(kept, meta)) {
    host.stderr.write(
      `${out} holds answers made with another prompt, other models or another search, as ${metaFile} says: name another file\n`
    )
    return EXIT_NOT_DONE
  }
  const planned = new Set(
    workspaces.flatMap(({ name, questions }) => questions.flatMap(({ id }) => versions.map((version) => keyOf(name, id, version))))
  )
  const answered = answeredIn(out, planned)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`)
  const tally = { lines: 0, errors: 0, costUsd: 0 }
  const pastLimit = (): boolean => tally.costUsd > limitUsd
  const withTracker = versions.some((version) => VERSIONS[version].tracker !== "none")
  for (const workspace of workspaces) {
    const isOpen = (questionId: string, version: VersionName): boolean => !answered.has(keyOf(workspace.name, questionId, version))
    const open = workspace.questions.filter(({ id }) => versions.some((version) => isOpen(id, version)))
    if (open.length === 0 || pastLimit()) continue
    await onOwnCore(run, workspace, async (client) => {
      await inLanes(open, concurrency, pastLimit, async ({ id, question }) => {
        const asked: Asked = { workspace: workspace.name, questionId: id, question, today: workspace.today }
        const evidence = await gatherEvidence(client, clock, question, withTracker)
        fs.appendFileSync(`${out}.evidence.jsonl`, `${JSON.stringify(foundFor(asked, evidence))}\n`)
        for (const version of versions.filter((name) => isOpen(id, name))) {
          if (pastLimit()) return
          const line = await answerVersion({ runner, clock }, version, asked, evidence)
          fs.appendFileSync(out, `${JSON.stringify(line)}\n`)
          tally.lines += 1
          tally.errors += line.error === null ? 0 : 1
          tally.costUsd += line.costUsd ?? 0
          host.stdout.write(`${workspace.name} ${id} ${version}: ${saidBy(line)} (${line.ms} ms)\n`)
        }
      })
    })
  }
  const left = planned.size - answered.size - (tally.lines - tally.errors)
  const errors = tally.errors === 0 ? "" : `, ${tally.errors} of them with an error`
  host.stdout.write(`wrote ${tally.lines} lines to ${out}${errors}; their calls cost $${tally.costUsd.toFixed(4)}\n`)
  host.stdout.write(`${answered.size} answers were there already, and ${left} are still to ask\n`)
  if (pastLimit()) host.stdout.write(`stopped: what this run wrote cost more than the limit of $${limitUsd}\n`)
  return left === 0 ? EXIT_DONE : EXIT_NOT_DONE
}

/**
 * What a question's versions drew on, for a line of the file beside the answers: which objects the search brought and which
 * tracker items had their history read, so that an answer can be told from a search that never found its evidence.
 */
function foundFor(
  { workspace, questionId }: Asked,
  { excerpts, items, retrievalMs, searches, factsMs }: Evidence
): Record<string, unknown> {
  return {
    workspace,
    questionId,
    retrievalMs: Math.round(retrievalMs),
    searches,
    factsMs: Math.round(factsMs),
    excerpts: excerpts.map(({ source, objectIds, ts }) => ({ source, objectIds, ts })),
    trackerItems: items.map(({ source, objectId }) => ({ source, objectId }))
  }
}

/** Puts one question to the versions and prints the answers under each other, a column each for the time, the answer and its sources. */
async function printOne(run: Run, workspace: Workspace, versions: readonly VersionName[], given: string): Promise<number> {
  const { host, clock, runner } = run
  const known = workspace.questions.find(({ id }) => id === given)
  const asked: Asked = {
    workspace: workspace.name,
    questionId: known?.id ?? ASKED_ID,
    question: known?.question ?? given,
    today: workspace.today
  }
  const withTracker = versions.some((version) => VERSIONS[version].tracker !== "none")
  const lines = await onOwnCore(run, workspace, async (client) => {
    const evidence = await gatherEvidence(client, clock, asked.question, withTracker)
    const histories = evidence.items.map(({ key }) => key).join(", ")
    const retrievalMs = Math.round(evidence.retrievalMs)
    host.stdout.write(`Question: ${asked.question}\n`)
    host.stdout.write(`search: ${evidence.excerpts.length} excerpts in ${retrievalMs} ms; tracker histories: ${histories || "none"}\n\n`)
    const answers: AnswerLine[] = []
    for (const version of versions) answers.push(await answerVersion({ runner, clock }, version, asked, evidence))
    return answers
  })
  const rows = lines.map((line) => [
    line.version,
    `${line.ms} ms`,
    saidBy(line),
    line.citations.map(({ source, objectId }) => `${source} ${objectId}`).join(", ")
  ])
  const widths = [0, 1, 2].map((column) => Math.max(...rows.map((row) => row[column]?.length ?? 0)))
  for (const row of rows)
    host.stdout.write(
      `${row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join("  ")
        .trimEnd()}\n`
    )
  return lines.every((line) => line.error === null) ? EXIT_DONE : EXIT_NOT_DONE
}

/** An answer in a few words: what it says, that nothing is recorded and what the check took away, or how it failed. */
function saidBy({ answer, notRecorded, draft, error }: AnswerLine): string {
  if (error !== null) return `error: ${error}`
  if (!notRecorded) return answer
  return draft === null || draft.notRecorded ? "not recorded" : `not recorded (the check withdrew: ${draft.answer})`
}

/**
 * Runs `use` against a core of its own on a temporary data folder, gone when it ends, that holds the workspace and has a vector for
 * every chunk. Whatever stops `use` is thrown on as a plain error: a core is never started a second time to ask again what was paid for.
 */
async function onOwnCore<T>({ apiKey, clock, seams }: Run, workspace: Workspace, use: (client: Client) => Promise<T>): Promise<T> {
  const temp = tempHome()
  const letWorkGoOn = seams.letWorkGoOn ?? (() => clock.sleep(EMBED_POLL_MS))
  try {
    return await withCore({ home: temp.home, client: CLIENT_NAME, devMethods: true, ...seams.core }, async (client) => {
      try {
        await client.call("secrets.set", { name: KEY_NAME, value: apiKey })
        const { chunks, heldBack } = await client.call("dev.seed", { path: workspace.dir })
        if (heldBack > 0) throw new Error(`${heldBack} events are dated after now and were not loaded`)
        await untilEmbedded(client, chunks, letWorkGoOn)
        return await use(client)
      } catch (err) {
        throw new Error(`the run on the workspace ${workspace.name} stopped: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err
        })
      }
    })
  } finally {
    temp.remove()
  }
}

/** Waits until every chunk has its vector: a search before that would not be by meaning, or not over all of the workspace. */
export async function untilEmbedded(client: Client, chunks: number, letWorkGoOn: () => Promise<void>): Promise<void> {
  for (let polls = 0; polls < MOST_EMBED_POLLS; polls += 1) {
    const { vectorSearch, models, vectors } = await client.call("health", {})
    if (!vectorSearch || !models.embedding)
      throw new Error("the core cannot search by meaning: it has no vector index or no embedding model")
    if (vectors.embedded === chunks && vectors.waiting === 0) return
    await letWorkGoOn()
  }
  throw new Error(`the chunks did not all get their vectors within ${MOST_EMBED_POLLS} looks at the core`)
}

/** Runs `work` on each item, `width` at a time, and starts none once `stop` says so; the first failure is thrown once all have ended. */
export async function inLanes<T>(items: readonly T[], width: number, stop: () => boolean, work: (item: T) => Promise<void>): Promise<void> {
  const waiting = [...items]
  let failed = false
  const lane = async (): Promise<void> => {
    for (let item = waiting.shift(); item !== undefined && !failed && !stop(); item = waiting.shift()) {
      try {
        await work(item)
      } catch (err) {
        failed = true
        throw err
      }
    }
  }
  const ended = await Promise.allSettled(Array.from({ length: width }, lane))
  for (const lane of ended) if (lane.status === "rejected") throw lane.reason
}

function keyOf(workspace: string, questionId: string, version: string): string {
  return JSON.stringify([workspace, questionId, version])
}

/**
 * What the file holds an answer of already, among what is planned. A planned line that holds an error is taken out of the file,
 * since it is asked again, and so is a line that cannot be read, as one a run was stopped in the middle of leaves it.
 */
function answeredIn(out: string, planned: ReadonlySet<string>): Set<string> {
  if (!fs.existsSync(out)) return new Set()
  const texts = fs.readFileSync(out, "utf8").split("\n")
  const read = texts.flatMap((text) => {
    const line = readJson(text, ANSWER_LINE_SCHEMA)
    return line === undefined ? [] : [{ text, line }]
  })
  const isPlanned = ({ workspace, questionId, version }: AnswerLine): boolean => planned.has(keyOf(workspace, questionId, version))
  const stay = read.filter(({ line }) => line.error === null || !isPlanned(line))
  const kept = stay.map(({ text }) => `${text}\n`).join("")
  if (kept !== texts.join("\n")) {
    // Written beside the file and moved over it, so that a stop in between loses no answer.
    fs.writeFileSync(`${out}.tmp`, kept)
    fs.renameSync(`${out}.tmp`, out)
  }
  const answered = stay.filter(({ line }) => line.error === null && isPlanned(line))
  return new Set(answered.map(({ line }) => keyOf(line.workspace, line.questionId, line.version)))
}

function metaNow(): Meta {
  const { fast, small } = ANSWER_MODELS
  return {
    provider: PROVIDER,
    models: {
      answer: fast.model,
      answerEffort: fast.effort,
      small: small.model,
      smallEffort: small.effort,
      checkEffort: CHECK_EFFORT,
      embedding: EMBEDDING_MODEL
    },
    topHits: TOP_HITS,
    mostTrackerItems: MOST_TRACKER_ITEMS,
    itemsInPlay: ITEMS_IN_PLAY,
    promptHash: PROMPT_HASH,
    everyKindPromptHash: EVERY_KIND_PROMPT_HASH,
    commit: commitNow()
  }
}

/** The commit the repository's code is at; null where no checkout says. */
export function commitNow(): string | null {
  return headCommit(REPOSITORY_ROOT)
}

/** Whether a kept meta file says what this run would say of everything but the commit: the answers of both are then made alike. */
function sameMaking(kept: string, { commit: _commit, ...making }: Meta): boolean {
  const { commit: _keptCommit, ...keptMaking } = z.looseObject({}).parse(JSON.parse(kept))
  return JSON.stringify(keptMaking) === JSON.stringify(making)
}

/** The commit a checkout or a worktree is at, read from its files; null where there is none to read. */
function headCommit(root: string): string | null {
  const dotGit = path.join(root, ".git")
  const stat = fs.statSync(dotGit, { throwIfNoEntry: false })
  if (stat === undefined) return null
  // A worktree's .git is a file that names its folder, whose `commondir` names the checkout's.
  const gitDir = stat.isDirectory()
    ? dotGit
    : path.resolve(
        root,
        fs
          .readFileSync(dotGit, "utf8")
          .replace(/^gitdir: /, "")
          .trim()
      )
  const read = (file: string): string | undefined => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : undefined)
  const head = read(path.join(gitDir, "HEAD"))
  if (head === undefined || !head.startsWith("ref: ")) return head ?? null
  const ref = head.slice("ref: ".length)
  const common = path.resolve(gitDir, read(path.join(gitDir, "commondir")) ?? ".")
  const packed = read(path.join(common, "packed-refs"))
    ?.split("\n")
    .find((line) => line.endsWith(` ${ref}`))
  return read(path.join(gitDir, ref)) ?? read(path.join(common, ref)) ?? packed?.split(" ")[0] ?? null
}
