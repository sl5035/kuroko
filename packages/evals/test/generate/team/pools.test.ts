import { describe, expect, test } from "vitest"
import { TEAM_SETS } from "../../../src/generate/team/command"
import { LINE_KINDS, type PoolName, placesOf, POOLS, type TeamSet } from "../../../src/generate/team/pools"
import { TEAM_THEMES } from "../../../src/generate/team/topics"
import { generateTeamWorkspace, type TeamWorkspace } from "../../../src/generate/team/workspace"
import { happenings } from "../../support"

const POOL_NAMES = Object.keys(POOLS) as PoolName[]
// A seed of neither set: the test set's half of the wording is checked on it, never on the test set's own seeds.
const OTHER_SEED = 17

/** Every text of a workspace that a line may stand in: messages, meeting lines and the sections of each version of a document. */
function textsOf(team: TeamWorkspace): Map<string, string[]> {
  const texts = new Map<string, string[]>()
  const add = (where: string, text: string): void => void texts.set(where, [...(texts.get(where) ?? []), text])
  for (const message of happenings(team.world, "message.posted")) add(message.id, message.text)
  for (const meeting of happenings(team.world, "meeting.held"))
    for (const [index, line] of meeting.lines.entries()) add(`${meeting.id}/${index}`, line.text)
  for (const version of [...happenings(team.world, "document.written"), ...happenings(team.world, "document.edited")]) {
    const document = version.type === "document.written" ? version.id : version.document
    for (const section of version.sections) add(document, section.text)
  }
  return texts
}

describe("the pools of wording", () => {
  test("hold at least twelve hand-written forms for each kind of line", () => {
    for (const kind of LINE_KINDS) expect(POOLS[kind].length).toBeGreaterThanOrEqual(12)
  })

  test("split each pool in two by a fixed rule: practice takes the even places and test the odd ones", () => {
    for (const pool of POOL_NAMES) {
      const practice = placesOf(pool, "practice")
      const test = placesOf(pool, "test")
      expect(practice.every((place) => place % 2 === 0)).toBe(true)
      expect(test.every((place) => place % 2 === 1)).toBe(true)
      expect([...practice, ...test].sort((one, other) => one - other)).toEqual(POOLS[pool].map((_, place) => place))
    }
  })

  test("give the two sets themes of their own", () => {
    const practice = new Set(TEAM_THEMES.practice)
    expect(TEAM_THEMES.test.filter((team) => practice.has(team))).toEqual([])
    const words = (set: TeamSet): Set<string> => new Set(TEAM_THEMES[set].flatMap((team) => team.topics.map((topic) => topic.name)))
    const testTopics = words("test")
    expect([...words("practice")].filter((name) => testTopics.has(name))).toEqual([])
  })
})

describe.each([
  [TEAM_SETS.practice[0], "practice"],
  [TEAM_SETS.practice[4], "practice"],
  [OTHER_SEED, "test"]
] as const)("the lines of seed %i, %s", (seed, set) => {
  const team = generateTeamWorkspace(seed, set, 2_000)
  const texts = textsOf(team)

  test("come only from the set's half of each pool", () => {
    expect(team.rendered.length).toBeGreaterThan(2_000)
    const outside = team.rendered.filter((line) => line.place % 2 !== (set === "practice" ? 0 : 1))
    expect(outside).toEqual([])
    const used = new Set(team.rendered.map((line) => line.pool))
    expect(POOL_NAMES.filter((pool) => !used.has(pool))).toEqual([])
  })

  test("are what their form makes of their words, stand where they were recorded, and come from no form of the other half", () => {
    const other: TeamSet = set === "practice" ? "test" : "practice"
    for (const line of team.rendered) {
      expect(POOLS[line.pool][line.place]?.(line.words)).toBe(line.text)
      if (line.text !== "") expect(texts.get(line.where)?.some((text) => text.includes(line.text))).toBe(true)
      const elsewhere = placesOf(line.pool, other).filter((place) => POOLS[line.pool][place]?.(line.words) === line.text)
      expect(elsewhere).toEqual([])
    }
  })
})
