import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { run } from "../../../src/cli"
import { parseTeamArgs, runTeamGenerate, TEAM_SETS } from "../../../src/generate/team/command"
import type { TeamSet } from "../../../src/generate/team/pools"
import { generateTeamWorkspace, type TeamWorkspace } from "../../../src/generate/team/workspace"
import { workspaceFiles } from "../../../src/workspaces/emit"
import { fakeHost, ownTempFolder } from "../../support"

// A seed of neither set stands in for every test seed: no test makes a workspace of the test set's own seeds.
const STAND_IN = generateTeamWorkspace(23, "test", 0)
const FILES = Object.keys(workspaceFiles(STAND_IN.world)).sort()

/** A generator that hands out the stand-in, and the seeds, sets and chatter it was asked for. */
function standIn(): { generate: typeof generateTeamWorkspace; asked: [number, TeamSet, number][] } {
  const asked: [number, TeamSet, number][] = []
  return {
    asked,
    generate: (seed, set, chatter) => {
      asked.push([seed, set, chatter])
      return STAND_IN
    }
  }
}

function broken(team: TeamWorkspace): TeamWorkspace {
  const [first, ...rest] = team.world.questions
  if (first === undefined) throw new Error("the workspace asks nothing")
  return { ...team, world: { ...team.world, questions: [{ ...first, answer: "Made-up answer" }, ...rest] } }
}

describe("parseTeamArgs", () => {
  test.each([
    [["practice"], { set: "practice", chatter: 2_000 }],
    [["test"], { set: "test", chatter: 2_000 }],
    [["practice", "--chatter", "0"], { set: "practice", chatter: 0 }],
    [["test", "--chatter", "10000"], { set: "test", chatter: 10_000 }],
    [[], undefined],
    [["wombat"], undefined],
    [["practice", "--chatter"], undefined],
    [["practice", "--chatter", "500"], undefined],
    [["practice", "--chatter", "2,000"], undefined],
    [["practice", "--chatty", "0"], undefined],
    [["practice", "--chatter", "0", "--chatter", "0"], undefined],
    [["practice", "test"], undefined]
  ])("reads %j as %j", (argv, options) => {
    expect(parseTeamArgs(argv)).toEqual(options)
  })
})

describe("runTeamGenerate", () => {
  test("writes every practice workspace, then prints the labels' shares, each as planned, and each workspace's size", () => {
    const dir = ownTempFolder()
    const { host, stdout, stderr } = fakeHost()

    expect(runTeamGenerate({ set: "practice", chatter: 0 }, host, { dir })).toBe(0)

    const folder = path.join(dir, "team-practice", "chatter-0")
    expect(fs.readdirSync(folder).sort()).toEqual(TEAM_SETS.practice.map((seed) => `team-${seed}`))
    for (const seed of TEAM_SETS.practice) expect(fs.readdirSync(path.join(folder, `team-${seed}`)).sort()).toEqual(FILES)
    expect(stderr()).toBe("")
    const shares = stdout()
      .split("\n")
      .filter((line) => /^(firstPlace|lastChangePlace|lastChangeWording|staleContainer|lookAlike) /.test(line))
      .map((line) => line.split(/\s+/))
    expect(shares).toHaveLength(15)
    for (const [, , planned, found] of shares) expect(found).toBe(planned)
    for (const seed of TEAM_SETS.practice)
      expect(stdout()).toMatch(new RegExp(`^team-${seed} +\\d+ +\\d+ +\\d+ +\\d+ +\\d+ +\\d+ +40 +15 +23 +6$`, "m"))
  })

  test("asks its generator for each test seed at the chatter asked, and prints neither shares nor sizes", () => {
    const dir = ownTempFolder()
    const { host, stdout } = fakeHost()
    const { generate, asked } = standIn()

    expect(runTeamGenerate({ set: "test", chatter: 10_000 }, host, { dir, generate })).toBe(0)

    expect(asked).toEqual(TEAM_SETS.test.map((seed) => [seed, "test", 10_000]))
    expect(fs.readdirSync(path.join(dir, "team-test", "chatter-10000")).sort()).toEqual(TEAM_SETS.test.map((seed) => `team-${seed}`))
    expect(stdout().split("\n").filter(Boolean)).toEqual(
      TEAM_SETS.test.map((seed) => `wrote team-${seed}, 84 questions, to ${path.join(dir, "team-test", "chatter-10000", `team-${seed}`)}`)
    )
  })

  test("refuses a workspace its audit fails, removes what an earlier run wrote for it, and names only the checks that failed", () => {
    const dir = ownTempFolder()
    const refused = path.join(dir, "team-test", "chatter-0", `team-${TEAM_SETS.test[2]}`)
    fs.mkdirSync(refused, { recursive: true })
    fs.writeFileSync(path.join(refused, "questions.json"), "[]\n")
    const { host, stdout, stderr } = fakeHost()
    const generate: typeof generateTeamWorkspace = (seed) => (seed === TEAM_SETS.test[2] ? broken(STAND_IN) : STAND_IN)

    expect(runTeamGenerate({ set: "test", chatter: 0 }, host, { dir, generate })).toBe(1)

    expect(fs.existsSync(refused)).toBe(false)
    expect(fs.readdirSync(path.join(dir, "team-test", "chatter-0"))).toHaveLength(TEAM_SETS.test.length - 1)
    expect(stderr()).toBe(`refused team-${TEAM_SETS.test[2]}, its truth audit failed: answer-stated 1\n`)
    expect(stdout()).not.toContain(`team-${TEAM_SETS.test[2]},`)
  })
})

describe("pnpm eval generate team", () => {
  test.each([
    [["practice"], "practice", 2_000],
    [["test", "--chatter", "0"], "test", 0]
  ] as const)("runs %j on its set at its chatter", async (argv, set, chatter) => {
    const dir = ownTempFolder()
    const { host } = fakeHost()
    const { generate, asked } = standIn()

    expect(await run(["generate", "team", ...argv], host, undefined, { generatedDir: dir, teamWorkspace: generate })).toBe(0)

    expect(asked).toEqual(TEAM_SETS[set].map((seed) => [seed, set, chatter]))
  })
})
