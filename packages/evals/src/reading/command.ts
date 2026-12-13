import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { homePaths, readDecisionClaims } from "@kuroko/core/bench"
import { readWorkspace } from "../answers/workspace"
import type { EvalHost } from "../cli"
import { CHATTER_LEVELS, type ChatterLevel } from "../generate/team/chatter"
import { TEAM_SETS } from "../generate/team/command"
import type { TeamSet } from "../generate/team/pools"
import { generateTeamWorkspace, type TeamWorkspace } from "../generate/team/workspace"
import { homeFiles, readPrepared, workspaceHash, type Linking, type Prepared } from "../prepare/homes"
import { workspaceFiles } from "../workspaces/emit"
import { readingReport } from "./report"
import { pooledScore, scoreReading, type ReadingScore } from "./score"
import { readingTruth } from "./truth"

export const READING = "reading"

export interface ReadingOptions {
  workspaces: string[]
  homes: string
  /** Where the result goes: `<out>.json`, and its tables in `<out>.md`. */
  out: string
}

/** What a home's reading came to, with how its preparation read its chunks for search. */
export interface HomeReading extends ReadingScore {
  chunks: Pick<Prepared, "chunks" | "read" | "unanswered" | "notes">
}

/** What every home of a workspace read, against the truth of the seed and chatter that generate it. */
export interface WorkspaceReading {
  workspace: string
  seed: number
  set: TeamSet
  chatter: ChatterLevel
  homes: Record<Linking, HomeReading>
}

export interface ReadingResult {
  workspaces: WorkspaceReading[]
  /** Every workspace's home of each setting of linking as one. */
  pooled: Record<Linking, ReadingScore>
}

/** A workspace with the generator's own making of it and its two homes, ready to be read. */
interface Measured {
  name: string
  seed: number
  set: TeamSet
  chatter: ChatterLevel
  team: TeamWorkspace
  homes: Record<Linking, { home: string; prepared: Prepared }>
}

const EXIT_DONE = 0
const EXIT_REFUSED = 1
const TEAM_NAME = /^team-(\d+)$/
const LOADED_STREAM = /^[^.].*\.jsonl$/

/** Reads the arguments of `reading`, or returns undefined when they cannot be understood. */
export function parseReadingArgs(args: string[]): ReadingOptions | undefined {
  let values: Record<string, string | string[] | boolean | undefined>
  try {
    values = parseArgs({
      args,
      options: { workspace: { type: "string", multiple: true }, homes: { type: "string" }, out: { type: "string" } },
      strict: true,
      allowPositionals: false
    }).values
  } catch (err) {
    if (err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")) return undefined
    throw err
  }
  const { workspace: workspaces = [], homes, out } = values
  if (!Array.isArray(workspaces) || workspaces.length === 0 || typeof homes !== "string" || typeof out !== "string") return undefined
  return homes === "" || out === "" ? undefined : { workspaces, homes, out }
}

/**
 * Measures how each workspace's homes read it against the truth its generator holds for the workspace's seed: the statements of a value
 * a claim was read from, the look-alike lines read as a decision, and how the claims of each decision were filed on topics. Writes
 * `<out>.json` and `<out>.md`, and prints the tables. Refuses, before reading anything, a workspace the generator does not write exactly
 * so for a seed of a set and a level of chatter, and a home not prepared, or prepared from other files.
 */
export function runReading(options: ReadingOptions, host: EvalHost): number {
  const measured: Measured[] = []
  const problems: string[] = []
  for (const dir of options.workspaces) {
    const found = measuredOf(dir, options.homes)
    if (Array.isArray(found)) problems.push(...found)
    else measured.push(found)
  }
  if (problems.length > 0) {
    for (const problem of problems) host.stderr.write(`${problem}\n`)
    return EXIT_REFUSED
  }
  const workspaces = measured.map(({ name, seed, set, chatter, team, homes }): WorkspaceReading => {
    const truth = readingTruth(team)
    const read = (linking: Linking): HomeReading => {
      const { home, prepared } = homes[linking]
      const { chunks, read: chunksRead, unanswered, notes } = prepared
      return { ...scoreReading(truth, readDecisionClaims(homePaths(home).dbFile)), chunks: { chunks, read: chunksRead, unanswered, notes } }
    }
    return { workspace: name, seed, set, chatter, homes: { on: read("on"), off: read("off") } }
  })
  const pooled = (linking: Linking): ReadingScore => pooledScore(workspaces.map(({ homes }) => homes[linking]))
  const result: ReadingResult = { workspaces, pooled: { on: pooled("on"), off: pooled("off") } }
  const report = readingReport(result)
  fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true })
  fs.writeFileSync(`${options.out}.json`, `${JSON.stringify(result, null, 2)}\n`)
  fs.writeFileSync(`${options.out}.md`, report)
  host.stdout.write(report)
  return EXIT_DONE
}

/** A workspace with the generator's making of it and its prepared homes; else every reason it cannot be measured. */
function measuredOf(dir: string, homes: string): Measured | string[] {
  const { name } = readWorkspace(dir)
  const seed = Number(TEAM_NAME.exec(name)?.[1] ?? Number.NaN)
  const set = (["practice", "test"] as const).find((one) => TEAM_SETS[one].some((held) => held === seed))
  if (set === undefined) return [`${dir} holds ${name}, which is no team workspace of a seed of a set`]
  const generated = madeAgain(dir, seed, set)
  if (generated === undefined) return [`${dir} holds other files than the generator writes for ${name} at any level of chatter`]
  const hash = workspaceHash(dir)
  const prepared = (linking: Linking): { home: string; prepared: Prepared } | string => {
    const files = homeFiles(homes, name, linking)
    const kept = readPrepared(files)
    if (kept === undefined) return `${files.home} is not prepared`
    return kept.workspaceHash === hash ? { home: files.home, prepared: kept } : `${files.home} was prepared from other files than ${dir}`
  }
  const on = prepared("on")
  const off = prepared("off")
  if (typeof on === "string" || typeof off === "string") return [on, off].filter((one) => typeof one === "string")
  return { name, seed, set, chatter: generated.chatter, team: generated.team, homes: { on, off } }
}

/** The generator's making of a workspace at the level of chatter whose files the folder holds exactly, and no other stream beside them. */
function madeAgain(dir: string, seed: number, set: TeamSet): { team: TeamWorkspace; chatter: ChatterLevel } | undefined {
  const names = fs.readdirSync(dir)
  const texts = new Map<string, string>()
  const textOf = (name: string): string | undefined => {
    if (!texts.has(name) && names.includes(name)) texts.set(name, fs.readFileSync(path.join(dir, name), "utf8"))
    return texts.get(name)
  }
  for (const chatter of CHATTER_LEVELS) {
    const team = generateTeamWorkspace(seed, set, chatter)
    const files = workspaceFiles(team.world)
    const others = names.filter((name) => LOADED_STREAM.test(name) && !Object.hasOwn(files, name))
    if (others.length === 0 && Object.entries(files).every(([name, text]) => textOf(name) === text)) return { team, chatter }
  }
  return undefined
}
