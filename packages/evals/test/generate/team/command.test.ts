import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { run } from "../../../src/cli"
import { MOST_SEEDS, parseTeamArgs, runTeamGenerate, TEAM_SETS } from "../../../src/generate/team/command"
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
    [["practice", "test"], undefined],
    [["test", "--seeds", "9001-9003"], { set: "test", chatter: 2_000, seeds: [9001, 9002, 9003] }],
    [["test", "--seeds", "9001-9001", "--chatter", "0"], { set: "test", chatter: 0, seeds: [9001] }],
    [["test", "--chatter", "10000", "--seeds", "23-24"], { set: "test", chatter: 10_000, seeds: [23, 24] }],
    [["practice", "--seeds", "1001-1008"], undefined],
    [["practice", "--chatter", "0", "--seeds", "9001-9001"], undefined],
    [["test", "--seeds"], undefined],
    [["test", "--seeds", "9001"], undefined],
    [["test", "--seeds", "9003-9001"], undefined],
    [["test", "--seeds", "0-3"], undefined],
    [["test", "--seeds", "9001-9002", "--seeds", "9001-9002"], undefined],
    [["test", "--seeds", "9001-9002", "extra"], undefined]
  ])("reads %j as %j", (argv, options) => {
    expect(parseTeamArgs(argv)).toEqual(options)
  })

  test("takes 100 seeds at once, and refuses 101, saying how many, as it refuses a range far longer without making it", () => {
    expect(MOST_SEEDS).toBe(100)
    const hundred = parseTeamArgs(["test", "--seeds", "9001-9100"])

    expect(typeof hundred === "object" ? hundred.seeds : hundred).toEqual(Array.from({ length: 100 }, (_, index) => 9001 + index))
    expect(parseTeamArgs(["test", "--seeds", "9001-9101"])).toBe("--seeds 9001-9101 names 101 seeds, more than 100 at once")
    expect(parseTeamArgs(["test", "--seeds", "1-999999999"])).toBe("--seeds 1-999999999 names 999999999 seeds, more than 100 at once")
  })

  test.each([
    ["1000-1001", "1001"],
    ["1008-1009", "1008"],
    ["1003-1005", "1003, 1004, 1005"]
  ])("refuses --seeds %s for test, since it holds the practice seeds %s", (range, named) => {
    expect(parseTeamArgs(["test", "--seeds", range])).toBe(
      `--seeds ${range} holds the practice seeds ${named}, which test is never drawn on`
    )
  })

  test("takes a range that ends just before the first practice seed or starts just after the last", () => {
    expect(parseTeamArgs(["test", "--seeds", "999-1000"])).toEqual({ set: "test", chatter: 2_000, seeds: [999, 1000] })
    expect(parseTeamArgs(["test", "--seeds", "1009-1010"])).toEqual({ set: "test", chatter: 2_000, seeds: [1009, 1010] })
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

  test("asks its generator for each seed it is given, drawn as test draws, in place of the test set's own", () => {
    const dir = ownTempFolder()
    const { host, stdout } = fakeHost()
    const { generate, asked } = standIn()

    expect(runTeamGenerate({ set: "test", chatter: 0, seeds: [9001, 9002] }, host, { dir, generate })).toBe(0)

    expect(asked).toEqual([
      [9001, "test", 0],
      [9002, "test", 0]
    ])
    expect(fs.readdirSync(path.join(dir, "team-test", "chatter-0")).sort()).toEqual(["team-9001", "team-9002"])
    expect(stdout().split("\n").filter(Boolean)).toHaveLength(2)
  })

  test("asks for a seed of the test set's own list the same with or without the seeds given, so its files are the same", () => {
    const [seed = 0] = TEAM_SETS.test
    const listed = standIn()
    const given = standIn()

    runTeamGenerate({ set: "test", chatter: 2_000 }, fakeHost().host, { dir: ownTempFolder(), generate: listed.generate })
    runTeamGenerate({ set: "test", chatter: 2_000, seeds: [seed] }, fakeHost().host, { dir: ownTempFolder(), generate: given.generate })

    expect(given.asked).toEqual([[seed, "test", 2_000]])
    expect(listed.asked).toContainEqual([seed, "test", 2_000])
  })

  test("writes a seed it is given byte for byte as the test set's draw of that seed", () => {
    const dir = ownTempFolder()
    // The real generator, for the stand-in's seed alone: were the seeds given ignored, no workspace of the test set's is made.
    const generate: typeof generateTeamWorkspace = (seed, set, chatter) => {
      if (seed !== 23) throw new Error(`asked for the workspace of seed ${seed}, which this test never makes`)
      return generateTeamWorkspace(seed, set, chatter)
    }

    expect(runTeamGenerate({ set: "test", chatter: 0, seeds: [23] }, fakeHost().host, { dir, generate })).toBe(0)

    const folder = path.join(dir, "team-test", "chatter-0", "team-23")
    const written = Object.fromEntries(fs.readdirSync(folder).map((name) => [name, fs.readFileSync(path.join(folder, name), "utf8")]))
    expect(written).toEqual(workspaceFiles(STAND_IN.world))
    expect(STAND_IN.set).toBe("test")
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

  test("runs the seeds --seeds names on the test set's draw, and refuses them for practice", async () => {
    const dir = ownTempFolder()
    const { host } = fakeHost()
    const { generate, asked } = standIn()
    const seams = { generatedDir: dir, teamWorkspace: generate }

    expect(await run(["generate", "team", "test", "--seeds", "9001-9002", "--chatter", "0"], host, undefined, seams)).toBe(0)
    expect(await run(["generate", "team", "practice", "--seeds", "9001-9002"], fakeHost().host, undefined, seams)).toBe(2)

    expect(asked).toEqual([
      [9001, "test", 0],
      [9002, "test", 0]
    ])
  })

  test.each([
    ["1000-1001", "--seeds 1000-1001 holds the practice seeds 1001, which test is never drawn on"],
    ["1-999999999", "--seeds 1-999999999 names 999999999 seeds, more than 100 at once"]
  ])("refuses --seeds %s with why and the usage, exits with 2 and makes nothing", async (range, why) => {
    const dir = ownTempFolder()
    const { host, stdout, stderr } = fakeHost()
    const { generate, asked } = standIn()

    expect(await run(["generate", "team", "test", "--seeds", range], host, undefined, { generatedDir: dir, teamWorkspace: generate })).toBe(
      2
    )

    expect(stdout()).toBe("")
    expect(stderr().startsWith(`${why}\nusage: pnpm eval <command>\n`)).toBe(true)
    expect(asked).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })
})
