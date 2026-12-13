import fs from "node:fs"
import path from "node:path"
import type { Question, QuestionLabels } from "../../world/world"
import { workspaceFiles } from "../../workspaces/emit"
import { auditTeam } from "./audit"
import { CHATTER_LEVELS, type ChatterLevel, DEFAULT_CHATTER } from "./chatter"
import { PLANNED_SHARES } from "./plan"
import type { TeamSet } from "./pools"
import { generateTeamWorkspace, type TeamWorkspace } from "./workspace"

/** The seeds of each set of team workspaces: practice may be read and tuned on, and test is made only for the run that counts. */
export const TEAM_SETS = {
  practice: [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008],
  test: [2001, 2002, 2003, 2004, 2005, 2006, 2007, 2008, 2009, 2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2018, 2019, 2020]
} as const

export interface TeamOptions {
  set: TeamSet
  chatter: ChatterLevel
  /** The seeds to write in place of the set's own, drawn as the set draws: given for test alone. */
  seeds?: readonly number[]
}

const CHATTER_FLAG = "--chatter"
const SEEDS_FLAG = "--seeds"
const SEED_RANGE = /^([1-9]\d{0,8})-([1-9]\d{0,8})$/
/** The most seeds `--seeds` may name at once. */
export const MOST_SEEDS = 100

/**
 * Reads `<set> [--chatter <n>] [--seeds <first>-<last>]`, the second for test alone: undefined when it is anything else, and why
 * where the seeds are readable but refused.
 */
export function parseTeamArgs(argv: readonly string[]): TeamOptions | string | undefined {
  const [set, ...flags] = argv
  if (set !== "practice" && set !== "test") return undefined
  let chatter: ChatterLevel | undefined
  let seeds: number[] | undefined
  // Each flag once. A practice seed given as a range could be taken for a test one: practice is written from its own seeds only.
  for (let at = 0; at < flags.length; at += 2) {
    const [flag, value] = [flags[at], flags[at + 1]]
    if (flag === CHATTER_FLAG && chatter === undefined) {
      chatter = CHATTER_LEVELS.find((one) => String(one) === value)
      if (chatter === undefined) return undefined
    } else if (flag === SEEDS_FLAG && seeds === undefined && set === "test") {
      const range = seedRange(value)
      if (range === undefined || typeof range === "string") return range
      seeds = range
    } else {
      return undefined
    }
  }
  return { set, chatter: chatter ?? DEFAULT_CHATTER, ...(seeds === undefined ? {} : { seeds }) }
}

/**
 * The seeds from `<first>` to `<last>`, both included; undefined for anything else, a range that runs backwards among it, and why
 * for one too long or holding a practice seed, which test may never be drawn on.
 */
function seedRange(text: string | undefined): number[] | string | undefined {
  const [, first, last] = SEED_RANGE.exec(text ?? "") ?? []
  if (first === undefined || last === undefined || Number(first) > Number(last)) return undefined
  const count = Number(last) - Number(first) + 1
  if (count > MOST_SEEDS) return `--seeds ${first}-${last} names ${count} seeds, more than ${MOST_SEEDS} at once`
  const seeds = Array.from({ length: count }, (_, index) => Number(first) + index)
  const practice = seeds.filter((seed) => TEAM_SETS.practice.some((own) => own === seed))
  if (practice.length > 0) return `--seeds ${first}-${last} holds the practice seeds ${practice.join(", ")}, which test is never drawn on`
  return seeds
}

/**
 * Writes each workspace of a set, or of the seeds given in its place, that passes its truth audit into
 * `dir`/team-<set>/chatter-<n>/team-<seed>, and refuses the others by the number of problems of each check alone; for practice,
 * it then prints the labels' shares and each workspace's size.
 */
export function runTeamGenerate(
  options: TeamOptions,
  host: { stdout: { write(text: string): unknown }; stderr: { write(text: string): unknown } },
  seams: { dir: string; generate?: typeof generateTeamWorkspace }
): number {
  const generate = seams.generate ?? generateTeamWorkspace
  const written: [number, TeamWorkspace][] = []
  let refused = 0
  for (const seed of options.seeds ?? TEAM_SETS[options.set]) {
    const team = generate(seed, options.set, options.chatter)
    const folder = path.join(seams.dir, `team-${options.set}`, `chatter-${options.chatter}`, `team-${seed}`)
    const files = workspaceFiles(team.world)
    const problems = auditTeam(team)
    if (problems.length > 0) {
      // A folder an earlier run wrote for this seed would pass for this run's.
      fs.rmSync(folder, { recursive: true, force: true })
      const checks = [...new Set(problems.map((problem) => problem.check))]
      const counts = checks.map((check) => `${check} ${problems.filter((problem) => problem.check === check).length}`)
      host.stderr.write(`refused team-${seed}, its truth audit failed: ${counts.join(", ")}\n`)
      refused += 1
      continue
    }
    fs.mkdirSync(folder, { recursive: true })
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
    host.stdout.write(`wrote team-${seed}, ${team.world.questions.length} questions, to ${folder}\n`)
    written.push([seed, team])
  }
  if (options.set === "practice" && written.length > 0)
    host.stdout.write(`\n${sharesTable(written.map(([, team]) => team))}\n${sizesTable(written)}`)
  return refused === 0 ? 0 : 1
}

const text = (value: QuestionLabels[string] | undefined): string | undefined =>
  value === null || value === undefined ? undefined : String(value)
// What a question about a decision's value now counts toward in each label's shares; undefined where the label does not apply.
const SHARED: Readonly<Record<keyof typeof PLANNED_SHARES, (labels: QuestionLabels) => string | undefined>> = {
  firstPlace: (labels) => text(labels.firstPlace),
  lastChangePlace: (labels) => text(labels.lastChangePlace),
  lastChangeWording: (labels) => text(labels.lastChangeWording),
  staleContainer: (labels) => (labels.staleContainer === true ? "stale" : labels.staleContainer === false ? "control" : undefined),
  lookAlike: (labels) => text(labels.lookAlike) ?? "none"
}

function sharesTable(teams: readonly TeamWorkspace[]): string {
  const now = teams.flatMap((team) =>
    team.world.questions.flatMap((question) => (question.labels?.asks === "value-now" ? [question.labels] : []))
  )
  const rows = Object.entries(PLANNED_SHARES).flatMap(([label, planned]) => {
    const found = now.flatMap((labels) => SHARED[label as keyof typeof PLANNED_SHARES](labels) ?? [])
    return Object.entries(planned).map(([value, share]) => {
      const count = found.filter((one) => one === value).length
      return [label, value, percent(share), percent(count / found.length), `${count}/${found.length}`]
    })
  })
  return table(["label", "value", "planned %", "found %", "questions"], rows)
}

function sizesTable(written: readonly [number, TeamWorkspace][]): string {
  const rows = written.map(([seed, team]) => {
    const timeline = team.world.timeline
    let lines = 0
    let threads = 0
    let meetings = 0
    let versions = 0
    let issues = 0
    let characters = 0
    for (const happening of timeline) {
      if (happening.type === "message.posted") {
        lines += 1
        threads += happening.thread === undefined ? 1 : 0
        characters += happening.text.length
      }
      if (happening.type === "meeting.held") {
        meetings += 1
        lines += happening.lines.length
        characters += happening.lines.reduce((sum, line) => sum + line.text.length, 0)
      }
      if (happening.type === "document.written" || happening.type === "document.edited") {
        versions += 1
        characters += happening.sections.reduce((sum, section) => sum + section.heading.length + section.text.length, 0)
      }
      if (happening.type === "task.created") {
        issues += 1
        characters += happening.title.length + happening.description.length
      }
    }
    const kinds = (kind: Question["kind"]): string => String(team.world.questions.filter((question) => question.kind === kind).length)
    // About four characters of English make a token.
    const tokens = Math.round(characters / 4)
    return [`team-${seed}`, ...[lines, threads, meetings, versions, issues, tokens].map(String), ...QUESTION_KINDS.map(kinds)]
  })
  return table(["workspace", "lines", "threads", "meetings", "doc versions", "issues", "~tokens", ...QUESTION_KINDS], rows)
}

const QUESTION_KINDS: readonly Question["kind"][] = ["changed", "unchanged", "history", "unanswerable"]

function percent(share: number): string {
  return (share * 100).toFixed(1)
}

function table(header: readonly string[], rows: readonly string[][]): string {
  const widths = header.map((name, column) => Math.max(name.length, ...rows.map((row) => row[column]?.length ?? 0)))
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => cell.padEnd(widths[column] ?? 0))
      .join("  ")
      .trimEnd()
  return [line(header), ...rows.map(line)].map((one) => `${one}\n`).join("")
}
