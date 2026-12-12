import { describe, expect, test } from "vitest"
import { auditTeam, statesValue } from "../../../src/generate/team/audit"
import { TEAM_SETS } from "../../../src/generate/team/command"
import type { DecisionPlan } from "../../../src/generate/team/plan"
import { generateTeamWorkspace, type TeamWorkspace } from "../../../src/generate/team/workspace"
import type { Happening } from "../../../src/world/timeline"
import { happenings } from "../../support"

const [SEED = 0] = TEAM_SETS.practice
// Seeds of neither set: the test set's themes and wording are audited on these, never on the test set's own seeds.
const OTHER_SEEDS = [3, 58]

function checksOf(team: TeamWorkspace): string[] {
  return [...new Set(auditTeam(team).map((problem) => problem.check))].sort()
}

function withTimeline(team: TeamWorkspace, timeline: Happening[]): TeamWorkspace {
  return { ...team, world: { ...team.world, timeline } }
}

/** A decision of the workspace that `matches`, with its project's slug, and its last change. */
function find(team: TeamWorkspace, matches: (decision: DecisionPlan) => boolean) {
  for (const plan of team.plans) {
    for (const decision of plan.decisions.filter(matches)) {
      const last = happenings(team.world, "decision.made").findLast((made) => made.topic === decision.key)
      const place = team.places.get(plan.slug)
      if (last !== undefined && place !== undefined) return { decision, last, place }
    }
  }
  throw new Error("no decision matches")
}

describe("statesValue", () => {
  test.each([
    ["the queue holds 5 now", "5", true],
    ["5, not 8", "5", true],
    ["kept for 30 days.", "30 days", true],
    ["25 runs", "5", false],
    ["at 5:30", "5", false],
    ["up to 5.5 seconds", "5", false],
    ["slips to 5 October", "5", false],
    ["due Sep 5", "5", false],
    ["the mobile 4.0 release", "4", false]
  ])("finds a value only where it stands whole: %s, %s", (text, value, found) => {
    expect(statesValue(text, value)).toBe(found)
  })
})

describe("the truth audit", () => {
  test.each([...TEAM_SETS.practice.map((seed) => [seed, "practice"] as const), ...OTHER_SEEDS.map((seed) => [seed, "test"] as const)])(
    "finds no problem in the workspace of seed %i, %s",
    (seed, set) => {
      expect(auditTeam(generateTeamWorkspace(seed, set, 2_000))).toEqual([])
    }
  )

  const team = generateTeamWorkspace(SEED, "practice", 2_000)

  test("finds an answer that no text noted as stating it states", () => {
    const [first, ...rest] = team.world.questions
    if (first === undefined) throw new Error("the workspace asks nothing")
    const broken = { ...team, world: { ...team.world, questions: [{ ...first, answer: `${first.answer ?? ""} and more` }, ...rest] } }
    expect(checksOf(broken)).toEqual(["answer-stated"])
  })

  test("finds a decision the world makes that its plan does not", () => {
    const { last } = find(team, (decision) => decision.changes.length > 0)
    expect(
      checksOf(
        withTimeline(
          team,
          team.world.timeline.filter((happening) => happening !== last)
        )
      )
    ).toContain("decisions")
  })

  test("finds a text after the last change that names the topic and states another value", () => {
    const { decision, last, place } = find(team, (one) => one.changes.length > 0)
    const other = decision.topic.values.find((value) => value !== last.value) ?? ""
    const said: Happening = {
      type: "message.posted",
      at: new Date(Date.parse(last.at) + 60_000).toISOString(),
      by: last.by,
      channel: place.channel,
      id: "made-up-late-line",
      text: `For the record, ${decision.topic.name} is ${other}.`
    }
    expect(checksOf(withTimeline(team, [...team.world.timeline, said]))).toEqual(["after-last"])
  })

  test("finds a later line that is missing", () => {
    const { decision } = find(team, (one) => one.lookAlike?.kind === "echo")
    const notes = team.notes.filter((note) => !(note.subject === decision.key && note.role === "echo"))
    expect(checksOf({ ...team, notes })).toContain("look-alike")
  })

  test("finds the document saved after a change that was to leave it unsaved", () => {
    const { last, place } = find(team, (one) => one.stale === false)
    const latest = [...happenings(team.world, "document.written"), ...happenings(team.world, "document.edited")]
      .filter((version) => (version.type === "document.written" ? version.id : version.document) === place.document)
      .at(-1)
    if (latest === undefined) throw new Error("the project has no document")
    const saved: Happening = {
      type: "document.edited",
      at: new Date(Date.parse(last.at) + 3_600_000).toISOString(),
      by: latest.by,
      document: place.document,
      sections: latest.sections
    }
    expect(checksOf(withTimeline(team, [...team.world.timeline, saved]))).toContain("stale")
  })

  test("finds the document not saved again after a change that was to leave it stale", () => {
    const { last, place } = find(team, (one) => one.stale === true)
    const unsaved = team.world.timeline.filter(
      (happening) => !(happening.type === "document.edited" && happening.document === place.document && happening.at > last.at)
    )
    expect(checksOf(withTimeline(team, unsaved))).toContain("stale")
  })

  test("finds chatter that holds a digit, even one that is no value", () => {
    const [one] = team.chatter
    const timeline = team.world.timeline.map((happening) =>
      happening.type === "message.posted" && happening.id === one
        ? { ...happening, text: `${happening.text} See v2 of the notes.` }
        : happening
    )
    expect(checksOf(withTimeline(team, timeline))).toEqual(["chatter"])
  })

  test("finds a word of an unanswerable question in a text", () => {
    const unanswerable = team.world.questions.find((question) => question.kind === "unanswerable")
    const said: Happening = {
      type: "message.posted",
      at: team.world.end,
      by: team.world.people[0]?.id ?? "",
      channel: team.teamChannel,
      id: "made-up-unanswerable-line",
      text: `Has anyone seen ${unanswerable?.terms[0] ?? ""}?`
    }
    expect(checksOf(withTimeline(team, [...team.world.timeline, said]))).toEqual(["unanswerable"])
  })
})
