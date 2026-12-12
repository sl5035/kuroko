import fs from "node:fs"
import path from "node:path"
import { FakeClock, startTestCore } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { LAST_DAY } from "../../../src/generate/plan"
import { statesValue } from "../../../src/generate/team/audit"
import { CHATTER_LEVELS } from "../../../src/generate/team/chatter"
import { TEAM_SETS } from "../../../src/generate/team/command"
import { type DecisionPlan, lastDay } from "../../../src/generate/team/plan"
import { headingOf, stated } from "../../../src/generate/team/tell"
import { generateTeamWorkspace, type TeamWorkspace } from "../../../src/generate/team/workspace"
import { emitWorkspace, SOURCES, workspaceFiles } from "../../../src/workspaces/emit"
import type { Happening } from "../../../src/world/timeline"
import { happenings, holds, ownTempFolder } from "../../support"

// The last test loads a whole workspace into a core of its own.
vi.setConfig({ testTimeout: 120_000 })

const [FIRST_SEED = 0, SECOND_SEED = 0] = TEAM_SETS.practice
const TEAMS = TEAM_SETS.practice.map((seed) => generateTeamWorkspace(seed, "practice", 0))

interface Said {
  text: string
  at: string
  home: string
  thread?: string
}

/** Every message and meeting line by its id, and every version of a document by its id and moment. */
function saidIn(team: TeamWorkspace): Map<string, Said> {
  const said = new Map<string, Said>()
  for (const happening of team.world.timeline) {
    if (happening.type === "message.posted") {
      said.set(happening.id, {
        text: happening.text,
        at: happening.at,
        home: happening.channel,
        ...(happening.thread === undefined ? {} : { thread: happening.thread })
      })
    }
    if (happening.type === "meeting.held") {
      for (const [index, line] of happening.lines.entries())
        said.set(`${happening.id}/${index}`, { text: line.text, at: happening.at, home: happening.id })
    }
  }
  return said
}

function sectionAt(team: TeamWorkspace, document: string, at: string, decision: DecisionPlan): string | undefined {
  const version = team.world.timeline.find(
    (happening) =>
      (happening.type === "document.written" ? happening.id : happening.type === "document.edited" ? happening.document : "") ===
        document && happening.at === at
  )
  if (version?.type !== "document.written" && version?.type !== "document.edited") return undefined
  return version.sections.find((section) => section.heading === headingOf(decision.topic.name))?.text
}

function decided(team: TeamWorkspace, decision: DecisionPlan) {
  return happenings(team.world, "decision.made").filter((made) => made.topic === decision.key)
}

function eachDecision(team: TeamWorkspace): { decision: DecisionPlan; slug: string }[] {
  return team.plans.flatMap((plan) => plan.decisions.map((decision) => ({ decision, slug: plan.slug })))
}

const topicWords = (decision: DecisionPlan): string => decision.topic.name.replace(/^the /, "")

describe.each(TEAMS.map((team, index): [number, TeamWorkspace] => [TEAM_SETS.practice[index] ?? 0, team]))(
  "the team workspace of seed %i",
  (_, team) => {
    const said = saidIn(team)

    test("makes every decision and change where its plan says, and nothing more", () => {
      for (const { decision, slug } of eachDecision(team)) {
        const place = team.places.get(slug)
        const made = decided(team, decision)
        expect(made.map((one) => one.value)).toEqual([decision.first.value, ...decision.changes.map((change) => change.value)])
        for (const [index, planned] of [decision.first, ...decision.changes].entries()) {
          const where = made[index]?.statedIn ?? ""
          if (planned.place === "document") expect(where).toBe(place?.document)
          if (planned.place === "chat") expect(said.get(where)?.home).toBe(place?.channel)
          if (planned.place === "meeting") expect(where.startsWith(place?.meetings ?? "-") && where.includes("/")).toBe(true)
        }
      }
    })

    test("words a change the same as the first statement, in other words that do not name the topic, or by the value alone", () => {
      for (const { decision, slug } of eachDecision(team)) {
        for (const [index, change] of decision.changes.entries()) {
          const made = decided(team, decision)[index + 1]
          const text = made === undefined ? undefined : (said.get(made.statedIn)?.text ?? sectionAt(team, made.statedIn, made.at, decision))
          expect(text).toBeDefined()
          const line = (text ?? "").toLowerCase()
          if (change.wording === "same") expect(line).toContain(stated(decision.topic.statement, change.value).toLowerCase())
          if (change.wording === "other") {
            expect(line).toContain(stated(decision.topic.restatement, change.value).toLowerCase())
            expect(holds(line, topicWords(decision))).toBe(false)
          }
          if (change.wording === "reference") {
            expect(holds(line, topicWords(decision))).toBe(false)
            expect(statesValue(line, change.value)).toBe(true)
            // An earlier line of the same thread or meeting names the topic.
            const here = said.get(made?.statedIn ?? "")
            const earlier = [...said.entries()].filter(
              ([where, one]) =>
                where !== made?.statedIn &&
                (here?.thread === undefined
                  ? one.home === here?.home && where.includes("/")
                  : where === here.thread || one.thread === here.thread)
            )
            expect(earlier.some(([, one]) => holds(one.text, topicWords(decision)) && one.at <= (made?.at ?? ""))).toBe(true)
          }
          expect(slug).not.toBe("")
        }
      }
    })

    test("saves the document again with the old value after a stale decision's change, and never after a control's", () => {
      for (const { decision, slug } of eachDecision(team).filter((one) => one.decision.stale !== null)) {
        const document = team.places.get(slug)?.document ?? ""
        const last = decided(team, decision).at(-1)
        const after = happenings(team.world, "document.edited").filter(
          (version) => version.document === document && version.at > (last?.at ?? "")
        )
        if (decision.stale === false) {
          expect(after).toEqual([])
          continue
        }
        const stale = team.notes.filter((note) => note.subject === decision.key && note.role === "stale" && note.at > (last?.at ?? ""))
        expect(stale.length).toBeGreaterThan(0)
        for (const note of stale) {
          expect(note.value).not.toBe(last?.value)
          expect(statesValue(sectionAt(team, document, note.at, decision) ?? "", note.value)).toBe(true)
        }
      }
    })

    test("dates each later line after the last change, states its value there, and leaves the answer at the last change's value", () => {
      for (const { decision } of eachDecision(team)) {
        const later = team.notes.filter((note) => note.subject === decision.key && ["echo", "proposal", "narrower"].includes(note.role))
        const last = decided(team, decision).at(-1)
        expect(later.map((note) => note.role)).toEqual(decision.lookAlike === undefined ? [] : [decision.lookAlike.kind])
        for (const note of later) {
          expect(note.at > (last?.at ?? "")).toBe(true)
          expect(statesValue(said.get(note.where)?.text ?? "", note.value)).toBe(true)
        }
        const now = team.world.questions.find(
          (question) => team.subjects.get(question.id) === decision.key && question.labels?.asks === "value-now"
        )
        expect(now?.answer).toBe(last?.value)
      }
    })

    test("asks 84 questions, each labelled for the analysis beside the fields an answerer reads", () => {
      const asked = team.world.questions
      const tally = (asks: string): number => asked.filter((question) => question.labels?.asks === asks).length
      expect([tally("value-now"), tally("value-before"), tally("changed-when"), tally("unanswerable")]).toEqual([48, 12, 6, 6])
      expect(asked.filter((question) => String(question.labels?.asks).startsWith("tracker-"))).toHaveLength(12)
      expect(asked).toHaveLength(84)
      const decisions = new Map(eachDecision(team).map(({ decision }) => [decision.key, decision]))
      for (const question of asked) {
        const decision = decisions.get(team.subjects.get(question.id) ?? "")
        expect(question.labels?.primary).toBe(question.labels?.asks === "value-now" && (decision?.changes.length ?? 0) > 0)
        expect(question.labels?.project).toEqual(expect.any(String))
        if (decision === undefined) {
          expect(question.labels).toMatchObject({
            changes: null,
            firstPlace: null,
            lastChangePlace: null,
            staleContainer: null,
            lookAlike: null
          })
          continue
        }
        expect(question.labels).toMatchObject({
          changes: decision.changes.length,
          firstPlace: decision.first.place,
          lastChangePlace: decision.changes.at(-1)?.place ?? null,
          lastChangeWording: decision.changes.at(-1)?.wording ?? null,
          staleContainer: decision.stale,
          lookAlike: decision.lookAlike?.kind ?? null,
          daysSinceLastChange: decision.changes.length > 0 ? LAST_DAY - lastDay(decision) : null
        })
        if (question.labels?.asks !== "value-now") expect(decision.changes.length).toBeGreaterThan(0)
      }
      // The answerer reads a question's id, kind and words: an id names the project and the topic, and the words never hold the answer.
      for (const question of asked.filter((one) => one.answer !== null))
        expect(statesValue(question.question, question.answer ?? "")).toBe(false)
      const written = JSON.parse(workspaceFiles(team.world)["questions.json"] ?? "[]") as { id: string; labels?: unknown }[]
      expect(written.map((question) => [question.id, question.labels])).toEqual(asked.map((question) => [question.id, question.labels]))
    })
  }
)

describe("the knob of chatter", () => {
  const levels = CHATTER_LEVELS.map((level) => generateTeamWorkspace(SECOND_SEED, "practice", level))
  const withoutChatter = (team: TeamWorkspace): Happening[] =>
    team.world.timeline.filter((happening) => !(happening.type === "message.posted" && team.chatter.has(happening.id)))

  test("adds exactly as many lines of chatter as asked, none of them stating a digit or another value", () => {
    for (const [index, team] of levels.entries()) {
      const chatter = happenings(team.world, "message.posted").filter((message) => team.chatter.has(message.id))
      expect(chatter).toHaveLength(CHATTER_LEVELS[index] ?? -1)
      expect(chatter.filter((message) => /\d/.test(message.text))).toEqual([])
    }
  })

  test("leaves everything else of the workspace as it is at every level", () => {
    const [none, ...more] = levels
    for (const team of more) {
      expect(withoutChatter(team)).toEqual(none?.world.timeline)
      expect(team.world.questions).toEqual(none?.world.questions)
    }
  })

  test("uses the topics' words in its lines, in the projects' channels and the team's", () => {
    const team = generateTeamWorkspace(SECOND_SEED, "practice", 2_000)
    const topics = team.plans.flatMap((plan) => plan.decisions.map(topicWords))
    const chatter = happenings(team.world, "message.posted").filter(
      (message) => team.chatter.has(message.id) && message.thread === undefined
    )
    expect(chatter.every((message) => topics.some((topic) => holds(message.text, topic)))).toBe(true)
    expect(chatter.some((message) => message.channel === team.teamChannel)).toBe(true)
  })
})

test("a team workspace loads whole into a core through the real ingest path", async () => {
  const team = generateTeamWorkspace(FIRST_SEED, "practice", 0)
  const dir = ownTempFolder()
  for (const [name, text] of Object.entries(workspaceFiles(team.world))) fs.writeFileSync(path.join(dir, name), text)
  const emitted = emitWorkspace(team.world)
  const testCore = await startTestCore({ devMethods: true, vecExtensionPath: null, clock: new FakeClock(Date.parse(team.world.end) + 1) })
  try {
    const seeded = await testCore.client.call("dev.seed", { path: dir })
    expect({ events: seeded.events, rejected: seeded.rejected, heldBack: seeded.heldBack }).toEqual({
      events: SOURCES.reduce((sum, source) => sum + emitted.events[source].length, emitted.people.length),
      rejected: 0,
      heldBack: 0
    })
  } finally {
    await testCore.stop()
  }
})
