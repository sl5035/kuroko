import fs from "node:fs"
import path from "node:path"
import type { SourceEvent } from "@kuroko/core/events"
import { FakeClock, startTestCore } from "@kuroko/core/testing"
import { describe, expect, test, vi } from "vitest"
import { run } from "../../src/cli"
import { GENERATED_SETS } from "../../src/generate/command"
import { THEMES } from "../../src/generate/themes"
import * as WORDING from "../../src/generate/wording"
import { generateWorld } from "../../src/generate/world"
import {
  type EmittedQuestion,
  type EmittedWorkspace,
  emitWorkspace,
  type ObjectRef,
  type Source,
  SOURCES,
  workspaceFiles
} from "../../src/workspaces/emit"
import type { World } from "../../src/world/world"
import { fakeHost, happenings, holds, ownTempFolder, searchableText } from "../support"

// The core test starts a whole core and loads a workspace of some two hundred events into it.
vi.setConfig({ testTimeout: 120_000 })

type Field = "assignee" | "dueDate" | "status"

interface Held {
  value: string
  from: string
}

interface Task {
  key: string
  title: string
  assignee: Held[]
  dueDate: Held[]
  status: Held[]
}

interface Generated {
  seed: number
  world: World
  emitted: EmittedWorkspace
  tasks: Task[]
}

const SEEDS = [...GENERATED_SETS.practice, ...GENERATED_SETS.test]
const DAY_MS = 86_400_000
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const FIELDS: readonly Field[] = ["assignee", "dueDate", "status"]
const TOPICS = new Map(THEMES.flatMap((theme) => theme.topics.map((topic) => [topic.question, topic.name])))

/** What applying a world's happenings in order leaves of each task: every value each field has had, oldest first. */
function replayed(world: World): Task[] {
  const tasks = happenings(world, "task.created").map((made): Task => {
    const held = (value: string): Held[] => [{ value, from: made.at }]
    return { key: made.task, title: made.title, assignee: held(made.assignee), dueDate: held(made.dueDate), status: held(made.status) }
  })
  for (const { task, field, to, at } of happenings(world, "task.changed")) {
    tasks.find((made) => made.key === task)?.[field].push({ value: to, from: at })
  }
  return tasks
}

const WORLDS: Generated[] = SEEDS.map((seed) => {
  const world = generateWorld(seed)
  return { seed, world, emitted: emitWorkspace(world), tasks: replayed(world) }
})
const EVERY_QUESTION = WORLDS.flatMap((generated) => generated.emitted.questions.map((question) => ({ ...generated, question })))

function fullName(world: World, id: string): string {
  return world.people.find((person) => person.id === id)?.name ?? id
}

/** A field's value as an answer gives it: a person by their full name, a day or a state as it is. */
function shown(world: World, field: Field, value: string | undefined): string | null {
  if (value === undefined) return null
  return field === "assignee" ? fullName(world, value) : value
}

/** The one task a question names, by its key or else by its title; of two titles it holds, the longer is the one it names. */
function taskOf({ tasks }: Generated, question: EmittedQuestion): Task {
  const byKey = tasks.filter((task) => holds(question.question, task.key))
  const byTitle = tasks.filter((task) => holds(question.question, task.title)).sort((one, other) => other.title.length - one.title.length)
  const task = byKey[0] ?? byTitle[0]
  if (task === undefined || byKey.length > 1) throw new Error(`${question.id} does not name one task`)
  return task
}

/** The field a question about a task asks for, which is the tracker's word for it among the question's terms. */
function fieldOf(question: EmittedQuestion): Field {
  const field = FIELDS.find((name) => question.terms.at(-1) === name)
  if (field === undefined) throw new Error(`${question.id} names no field of a task`)
  return field
}

/** The field a question asks for, where it asks for one of a task. */
function fieldOfOrNone(question: EmittedQuestion): Field | undefined {
  return FIELDS.find((name) => question.terms.at(-1) === name)
}

/** The calendar day a question names, written as 2026-09-14 or as September 14, 2026; undefined where it names none. */
function dayIn(question: string): string | undefined {
  const iso = /\d{4}-\d{2}-\d{2}/.exec(question)?.[0]
  const words = /([A-Z][a-z]+) (\d{1,2}), (\d{4})/.exec(question)
  if (iso !== undefined || words === null) return iso
  const month = String(MONTHS.indexOf(words[1] ?? "") + 1).padStart(2, "0")
  return `${words[3]}-${month}-${(words[2] ?? "").padStart(2, "0")}`
}

/** The ways a text may write a value so that it can be read there: a person by either name, a day with its month. */
function writtenAs(world: World, value: string): string[] {
  const person = world.people.find((one) => one.name === value)
  if (person !== undefined) return [person.name, ...person.aliases]
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return [value]
  const month = MONTHS[Number(value.slice(5, 7)) - 1] ?? ""
  const day = Number(value.slice(8, 10))
  const ordinal = `${day}${day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th"}`
  return [value, `${month} ${day}`, `${month.slice(0, 3)} ${day}`, `${day} ${month}`, `the ${ordinal} of ${month}`]
}

/**
 * Of the values a field or a topic has had, oldest first, those that held before the one the last replaced, each once;
 * one that came back as the last value, or as the one it replaced, is not among them.
 */
function heldBefore(values: (string | null)[]): string[] {
  const [answer, previous] = [values.at(-1), values.at(-2)]
  return [...new Set(values.slice(0, -2))].flatMap((value) => (value === null || value === answer || value === previous ? [] : [value]))
}

function versionsOf({ events }: EmittedWorkspace, ref: ObjectRef): SourceEvent[] {
  return events[ref.source].filter((event) => event.objectId === ref.objectId)
}

/** What the newest version of an object can be searched by; nothing for an object that is gone or was never there. */
function newestText(emitted: EmittedWorkspace, ref: ObjectRef): string {
  const newest = versionsOf(emitted, ref).at(-1)
  return newest === undefined ? "" : searchableText(newest)
}

function says(text: string, world: World, value: string): boolean {
  return writtenAs(world, value).some((form) => holds(text, form))
}

/** The text of every file in a folder, by name. */
function readFolder(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]))
}

describe("a generated world", () => {
  test("is the same, byte for byte, whenever it is made from the same seed", () => {
    for (const seed of [1, 4, 101, 108]) {
      expect(workspaceFiles(generateWorld(seed)), `seed ${seed}`).toEqual(workspaceFiles(generateWorld(seed)))
    }
  })

  test("differs from the world of another seed in every file but the one of the code host, which stays empty", () => {
    const [first, second] = [workspaceFiles(generateWorld(1)), workspaceFiles(generateWorld(2))]

    expect(Object.keys(first).filter((name) => first[name] === second[name])).toEqual(["github.jsonl"])
    expect(first["github.jsonl"]).toBe("")
  })

  test("is one project of twelve weeks with eight people, ten to twelve tasks and four states", () => {
    for (const { seed, world, tasks } of WORLDS) {
      const days = (Date.parse(world.end) + 1 - Date.parse(world.start)) / DAY_MS

      expect(
        { days, people: world.people.length, states: world.states.length, projects: happenings(world, "project.created").length },
        `seed ${seed}`
      ).toEqual({
        days: 84,
        people: 8,
        states: 4,
        projects: 1
      })
      expect(tasks.length, `seed ${seed}`).toBeGreaterThanOrEqual(10)
      expect(tasks.length, `seed ${seed}`).toBeLessThanOrEqual(12)
      expect(new Set(world.people.map((person) => person.aliases[0])).size, `seed ${seed}`).toBe(8)
      expect(new Set(world.people.flatMap((person) => [person.handle, ...person.aliases])).size, `seed ${seed}`).toBe(
        world.people.reduce((sum, person) => sum + 1 + person.aliases.length, 0)
      )
    }
  })

  test("ends before December 2026, so that a core of today loads all of it", () => {
    expect(WORLDS.filter(({ world }) => world.end >= "2026-12-01").map(({ seed }) => seed)).toEqual([])
  })

  test("tells what happened in order, all of it inside its twelve weeks", () => {
    for (const { seed, world } of WORLDS) {
      const times = world.timeline.map((happening) => happening.at)

      expect(times, `seed ${seed}`).toEqual([...times].sort())
      expect(
        times.filter((time) => time < world.start || time > world.end),
        `seed ${seed}`
      ).toEqual([])
    }
  })

  test("has a theme no other world of the two sets has, so the practice set shares none with the test set, and none is the billing migration", () => {
    const themes = WORLDS.map(({ world }) => world.description.split(": ")[1])
    const projects = WORLDS.map(({ world }) => happenings(world, "project.created")[0]?.name)

    expect(new Set(themes).size).toBe(12)
    expect(new Set(WORLDS.map(({ world }) => world.description.split(",")[0])).size).toBe(12)
    expect(new Set(projects).size).toBe(12)
    expect([...new Set(themes)].sort()).toEqual(THEMES.map((theme) => theme.blurb).sort())
    expect(WORLDS.filter(({ world }) => /billing/i.test(JSON.stringify(world.timeline))).map(({ seed }) => seed)).toEqual([])
  })

  test("shares neither its people nor its keys nor its first day with the world of the next seed", () => {
    for (const [index, { seed, world, tasks }] of WORLDS.entries()) {
      const next = WORLDS[index + 1]
      if (next === undefined) continue

      expect(
        next.world.people.map((person) => person.name),
        `seed ${seed}`
      ).not.toEqual(world.people.map((person) => person.name))
      expect(
        next.tasks.map((task) => task.key),
        `seed ${seed}`
      ).not.toEqual(tasks.map((task) => task.key))
    }
    expect(new Set(WORLDS.map(({ world }) => world.start)).size).toBeGreaterThanOrEqual(6)
  })

  test("makes most of its tasks on the first day and two or three later, each under a later key than those made before it", () => {
    for (const { seed, world } of WORLDS) {
      const made = happenings(world, "task.created")
      const numbers = made.map((task) => Number(task.task.split("-")[1]))
      const later = made.filter((task) => task.at.slice(0, 10) !== world.start.slice(0, 10))

      expect(numbers, `seed ${seed}`).toEqual([...numbers].sort((one, other) => one - other))
      expect(new Set(made.map((task) => task.task.split("-")[0])).size, `seed ${seed}`).toBe(1)
      expect([2, 3], `seed ${seed}`).toContain(later.length)
    }
  })

  test("has tasks that change owner once and twice, each time to somebody who never had it, and tasks that never do", () => {
    for (const { seed, tasks } of WORLDS) {
      const owners = tasks.map((task) => task.assignee.map((held) => held.value))

      expect(owners.filter((had) => had.length === 3).length, `seed ${seed}`).toBeGreaterThanOrEqual(2)
      expect(owners.filter((had) => had.length === 2).length, `seed ${seed}`).toBeGreaterThanOrEqual(3)
      expect(owners.filter((had) => had.length === 1).length, `seed ${seed}`).toBeGreaterThanOrEqual(3)
      expect(
        owners.filter((had) => new Set(had).size !== had.length),
        `seed ${seed}`
      ).toEqual([])
    }
  })

  test("has tasks whose due date slips once and twice, always to a later day that is not yet past, and tasks whose date holds", () => {
    for (const { seed, tasks } of WORLDS) {
      const dates = tasks.map((task) => task.dueDate)

      expect(dates.filter((had) => had.length === 3).length, `seed ${seed}`).toBeGreaterThanOrEqual(1)
      expect(dates.filter((had) => had.length === 2).length, `seed ${seed}`).toBeGreaterThanOrEqual(3)
      expect(dates.filter((had) => had.length === 1).length, `seed ${seed}`).toBeGreaterThanOrEqual(4)
      for (const had of dates) {
        expect(
          had.map((held) => held.value),
          `seed ${seed}`
        ).toEqual(had.map((held) => held.value).sort())
        expect(
          had.slice(1).filter((held) => held.value <= held.from.slice(0, 10)),
          `seed ${seed}`
        ).toEqual([])
      }
    }
  })

  test("moves its tasks forward through the states, one state at a time", () => {
    for (const { seed, world, tasks } of WORLDS) {
      const names = world.states.map((state) => state.name)

      for (const task of tasks) {
        expect(
          task.status.map((held) => held.value),
          `seed ${seed}, ${task.key}`
        ).toEqual(names.slice(0, task.status.length))
      }
    }
  })
})

describe("what a generated world says of its changes", () => {
  test("leaves the design document saying the old value after about four changes in ten of an owner or a due date", () => {
    let listed = 0
    let stale = 0
    for (const { world } of WORLDS) {
      const versions = world.timeline.flatMap((happening) =>
        happening.type === "document.written" || happening.type === "document.edited" ? [happening] : []
      )
      const changes = happenings(world, "task.changed").filter((change) => change.field !== "status")
      for (const change of changes) {
        const next = changes.find((later) => later.task === change.task && later.field === change.field && later.at > change.at)
        // The document as it stood for as long as the value did: just before the next change, or at the end.
        const standing = versions.findLast((version) => version.at < (next?.at ?? world.end))
        const plan = standing?.sections.find((section) => section.heading === "Plan")?.text ?? ""
        const row = plan.split("\n").find((line) => holds(line, change.task))
        if (row === undefined) continue
        listed += 1
        if (!says(row, world, shown(world, change.field, change.to) ?? "")) stale += 1
      }
    }

    expect(listed).toBeGreaterThanOrEqual(150)
    expect(stale / listed).toBeGreaterThanOrEqual(0.3)
    expect(stale / listed).toBeLessThanOrEqual(0.5)
  })

  test("says that every ticket is filed once the first day's tickets are, and has in the tracker before a meeting what the meeting says of a task", () => {
    let toldInMeetings = 0
    for (const { seed, world, tasks } of WORLDS) {
      const firstDay = world.start.slice(0, 10)
      const made = happenings(world, "task.created").filter((task) => task.at.slice(0, 10) === firstDay)
      const kickoff = happenings(world, "message.posted")[0]

      expect(
        made.filter((task) => task.at >= (kickoff?.at ?? "")),
        `seed ${seed}`
      ).toEqual([])
      expect(kickoff?.text, `seed ${seed}`).toContain(world.states[0]?.name)
      for (const meeting of happenings(world, "meeting.held").filter((held) => held.at.slice(0, 10) !== firstDay)) {
        const changes = happenings(world, "task.changed").filter((change) => change.at.slice(0, 10) === meeting.at.slice(0, 10))
        for (const change of changes.filter((one) => one.field !== "status")) {
          const title = tasks.find((task) => task.key === change.task)?.title ?? ""
          const value = shown(world, change.field, change.to) ?? ""
          const told = meeting.lines.filter(
            (line) => (holds(line.text, change.task) || holds(line.text, title)) && says(line.text, world, value)
          )
          if (told.length === 0) continue
          toldInMeetings += 1
          expect(change.at < meeting.at, `seed ${seed}: ${change.task} ${change.field}`).toBe(true)
        }
      }
    }

    expect(toldInMeetings).toBeGreaterThanOrEqual(20)
  })

  test("tells some changes in chat, some in a meeting, and some nowhere but in the tracker", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.kind === "changed" && question.basis === "tracker")
    const sources = asked.map(({ question }) => new Set(question.evidence.map((ref) => ref.source)))
    const share = (source: Source): number => sources.filter((said) => said.has(source)).length / sources.length
    const onlyTracker = sources.filter((said) => said.size === 1).length / sources.length

    expect(share("linear")).toBe(1)
    expect(share("slack")).toBeGreaterThanOrEqual(0.3)
    expect(share("meeting")).toBeGreaterThanOrEqual(0.05)
    expect(onlyTracker).toBeGreaterThanOrEqual(0.2)
    expect(onlyTracker).toBeLessThanOrEqual(0.5)
  })

  test("settles four or five topics, in chat, in a meeting or in the document, and replaces two or three of them", () => {
    for (const { seed, world } of WORLDS) {
      const settled = happenings(world, "decision.made")
      const topics = [...new Set(settled.map((decision) => decision.topic))]
      const replaced = topics.filter((topic) => settled.filter((decision) => decision.topic === topic).length === 2)

      expect([4, 5], `seed ${seed}`).toContain(topics.length)
      expect([2, 3], `seed ${seed}`).toContain(replaced.length)
      expect(settled.length, `seed ${seed}`).toBe(topics.length + replaced.length)
    }
    const places = WORLDS.flatMap(({ world }) => happenings(world, "decision.made").map((decision) => decision.statedIn.split("-")[0]))

    expect(new Set(places).size).toBeGreaterThanOrEqual(3)
  })

  test("has at least five wordings for each kind of sentence, and twelve themes of thirteen tasks and five topics", () => {
    const { KICKOFF_OPENED, MEETING_OPENED, MEETING_CLOSED, MEETING_SMALL_TALK, DOCUMENT_ANNOUNCED, PLAN_ROWS } = WORDING
    const { WEIGHING, RUNNING_LATE, SECOND_THOUGHTS, NOT_NOW, NO_SWAP, OFF_TOPIC } = WORDING
    const pools: Record<string, readonly unknown[]> = {
      ...Object.fromEntries(Object.entries(WORDING).filter(([, pool]) => Array.isArray(pool) && typeof pool[0] === "function")),
      ...{ KICKOFF_OPENED, MEETING_OPENED, MEETING_CLOSED, MEETING_SMALL_TALK, DOCUMENT_ANNOUNCED, PLAN_ROWS },
      ...{ WEIGHING, RUNNING_LATE, SECOND_THOUGHTS, NOT_NOW, NO_SWAP, OFF_TOPIC },
      ...Object.fromEntries(WORDING.STATE_IMPLIED.map((pool, index) => [`STATE_IMPLIED ${index}`, pool])),
      ...WORDING.ASKED
    }

    expect(Object.keys(pools).length).toBe(37)
    expect(
      Object.entries(pools)
        .filter(([name, pool]) => name !== "STATE_IMPLIED" && pool.length < 5)
        .map(([name]) => name)
    ).toEqual([])
    expect(THEMES.map((theme) => [theme.tasks.length, theme.topics.length])).toEqual(THEMES.map(() => [13, 5]))
    expect(THEMES.length).toBe(12)
    expect(THEMES.flatMap((theme) => theme.topics).filter((topic) => topic.values.length < 3)).toEqual([])
  })
})

describe("the questions of a generated world", () => {
  test("number about thirty, each under an id of its own", () => {
    for (const { seed, world } of WORLDS) {
      expect(world.questions.length, `seed ${seed}`).toBeGreaterThanOrEqual(27)
      expect(world.questions.length, `seed ${seed}`).toBeLessThanOrEqual(32)
      expect(new Set(world.questions.map((question) => question.id)).size, `seed ${seed}`).toBe(world.questions.length)
    }
  })

  test("are about ten of a tracker's fact that changed, three of a decision that changed, six of what held before, six of what never changed and five that nothing answers", () => {
    for (const { seed, world } of WORLDS) {
      const count = (kind: string, basis?: string | null): number =>
        world.questions.filter((question) => question.kind === kind && (basis === undefined || question.basis === basis)).length
      const within = (counted: number, low: number, high: number, what: string): void => {
        expect(counted, `seed ${seed}: ${what}`).toBeGreaterThanOrEqual(low)
        expect(counted, `seed ${seed}: ${what}`).toBeLessThanOrEqual(high)
      }

      within(count("changed", "tracker"), 9, 11, "changed, tracker")
      within(count("changed", "conversation"), 2, 4, "changed, conversation")
      within(count("history", "tracker"), 5, 7, "history")
      within(count("unchanged"), 5, 7, "unchanged")
      within(count("unanswerable", null), 5, 5, "unanswerable")
      expect(
        count("history", "conversation") + count("unanswerable", "tracker") + count("unanswerable", "conversation"),
        `seed ${seed}`
      ).toBe(0)
    }
  })

  test("are each of one kind: only a changed one has an earlier value, and only an unanswerable one lacks an answer, a basis and evidence", () => {
    for (const { seed, question } of EVERY_QUESTION) {
      expect(
        {
          answered: question.answer !== null,
          based: question.basis !== null,
          replacedAnother: question.previous !== null,
          supported: question.evidence.length > 0,
          hasTerms: question.terms.length > 0
        },
        `seed ${seed}: ${question.id}`
      ).toEqual({
        answered: question.kind !== "unanswerable",
        based: question.kind !== "unanswerable",
        replacedAnother: question.kind === "changed",
        supported: question.kind !== "unanswerable",
        hasTerms: true
      })
    }
  })

  test("name every piece of evidence, for an answer and for what it replaced, as an object the written files hold", () => {
    for (const { seed, world } of WORLDS) {
      const files = workspaceFiles(world)
      const held = new Set(
        Object.entries(files)
          .filter(([name]) => name.endsWith(".jsonl"))
          .flatMap(([, text]) => text.split("\n").filter((line) => line !== ""))
          .map((line) => JSON.parse(line) as { source: string; objectId: string })
          .map(({ source, objectId }) => `${source} ${objectId}`)
      )
      const questions = JSON.parse(files["questions.json"] ?? "[]") as EmittedQuestion[]

      expect(questions.length, `seed ${seed}`).toBe(world.questions.length)
      expect(new Set(questions.map((question) => Object.keys(question).join(" "))), `seed ${seed}`).toEqual(
        new Set(["id kind basis question answer previous earlier evidence previousEvidence terms"])
      )
      for (const question of questions) {
        const named = [...question.evidence, ...question.previousEvidence].map((ref) => `${ref.source} ${ref.objectId}`)

        expect(
          named.filter((object) => !held.has(object)),
          `seed ${seed}: ${question.id}`
        ).toEqual([])
        expect(new Set(named).size, `seed ${seed}: ${question.id}`).toBe(named.length)
      }
    }
  })

  test("of a tracker's fact of today answer with what applying the happenings in order leaves, and before that with what it replaced", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.basis === "tracker" && question.kind !== "history")

    expect(asked.length).toBeGreaterThanOrEqual(12 * 13)
    for (const generated of asked) {
      const { seed, world, question } = generated
      const field = fieldOf(question)
      const history = taskOf(generated, question)[field]

      const asked = { answer: question.answer, previous: question.previous, earlier: question.earlier, changed: history.length > 1 }
      expect(asked, `seed ${seed}: ${question.id}`).toEqual({
        answer: shown(world, field, history.at(-1)?.value),
        previous: question.kind === "changed" ? shown(world, field, history.at(-2)?.value) : null,
        earlier: heldBefore(history.map((held) => shown(world, field, held.value))),
        changed: question.kind === "changed"
      })
      expect(question.previous, `seed ${seed}: ${question.id}`).not.toBe(question.answer)
    }
  })

  test("of what a task's owner or due date was before answer with the value the one of today replaced", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.kind === "history" && dayIn(question.question) === undefined)

    expect(asked.length).toBeGreaterThanOrEqual(12 * 3)
    for (const generated of asked) {
      const { seed, world, question } = generated
      const field = fieldOf(question)
      const history = taskOf(generated, question)[field]

      expect(history.length, `seed ${seed}: ${question.id}`).toBeGreaterThan(1)
      expect(question.answer, `seed ${seed}: ${question.id}`).toBe(shown(world, field, history.at(-2)?.value))
      expect(question.answer, `seed ${seed}: ${question.id}`).not.toBe(shown(world, field, history.at(-1)?.value))
    }
  })

  test("of a task's owner on a named day answer with who owned it then, on a day at least three days from both ends of an owner's time that is over", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.kind === "history" && dayIn(question.question) !== undefined)

    expect(asked.length).toBeGreaterThanOrEqual(12)
    for (const generated of asked) {
      const { seed, world, question } = generated
      const owners = taskOf(generated, question).assignee
      const day = dayIn(question.question) ?? ""
      const index = owners.findLastIndex((held) => held.from.slice(0, 10) <= day)
      const [from, until] = [owners[index]?.from ?? "", owners[index + 1]?.from ?? ""]
      const daysBetween = (first: string, second: string): number =>
        (Date.parse(second.slice(0, 10)) - Date.parse(first.slice(0, 10))) / DAY_MS

      expect(fieldOf(question), `seed ${seed}: ${question.id}`).toBe("assignee")
      expect(question.answer, `seed ${seed}: ${question.id}`).toBe(shown(world, "assignee", owners[index]?.value))
      expect(index, `seed ${seed}: ${question.id}`).toBeLessThan(owners.length - 1)
      expect(daysBetween(from, day), `seed ${seed}: ${question.id}`).toBeGreaterThanOrEqual(3)
      expect(daysBetween(day, until), `seed ${seed}: ${question.id}`).toBeGreaterThanOrEqual(3)
    }
  })

  test("of a decision answer with the last value settled on its topic, and before that with the one it replaced", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.basis === "conversation")

    expect(asked.length).toBeGreaterThanOrEqual(12 * 4)
    for (const { seed, world, question } of asked) {
      const settled = happenings(world, "decision.made").filter((decision) => decision.topic === TOPICS.get(question.question))
      const places = question.evidence.map((ref) => ref.objectId)
      const stated = settled.map((decision) =>
        world.questions.find((asking) => asking.id === question.id)?.evidence.includes(decision.statedIn)
      )

      expect(settled.length, `seed ${seed}: ${question.id}`).toBeGreaterThanOrEqual(1)
      const { kind, answer, previous, earlier } = question
      expect({ kind, answer, previous, earlier }, `seed ${seed}: ${question.id}`).toEqual({
        kind: settled.length > 1 ? "changed" : "unchanged",
        answer: settled.at(-1)?.value,
        previous: settled.at(-2)?.value ?? null,
        earlier: heldBefore(settled.map((decision) => decision.value))
      })
      expect(question.previous, `seed ${seed}: ${question.id}`).not.toBe(question.answer)
      // The text in which the standing value was settled is evidence; where an earlier one was settled is not, unless it is the same text.
      expect(stated.at(-1), `seed ${seed}: ${question.id}`).toBe(true)
      expect(places.length, `seed ${seed}: ${question.id}`).toBeGreaterThan(0)
    }
    // Every topic a world settles is asked about.
    for (const { seed, world } of WORLDS) {
      const topics = new Set(happenings(world, "decision.made").map((decision) => decision.topic))
      const askedOf = world.questions
        .filter((question) => question.basis === "conversation")
        .map((question) => TOPICS.get(question.question))

      expect([...topics].sort(), `seed ${seed}`).toEqual([...askedOf].sort())
      expect(topics.size, `seed ${seed}`).toBeGreaterThanOrEqual(4)
    }
  })

  test("list as earlier what held before the value a changed answer replaced, and nothing for any other kind: no entry is the answer or what it replaced", () => {
    for (const { seed, question } of EVERY_QUESTION) {
      expect(
        question.earlier.filter((value) => value === question.answer || value === question.previous),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
      expect(new Set(question.earlier).size, `seed ${seed}: ${question.id}`).toBe(question.earlier.length)
      if (question.kind !== "changed") expect(question.earlier, `seed ${seed}: ${question.id}`).toEqual([])
    }
  })

  test("have an earlier value for every tracker's fact that changed twice or more, unless the older value came back as the answer", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.kind === "changed" && question.basis === "tracker")
    const older = asked.map((generated) => {
      const { world, question } = generated
      const field = fieldOf(question)
      const values = taskOf(generated, question)[field].map((held) => shown(world, field, held.value))
      return { ...generated, values, cameBack: values.slice(0, -2).every((value) => value === values.at(-1) || value === values.at(-2)) }
    })
    const changedTwice = older.filter(({ values }) => values.length >= 3)

    expect(changedTwice.length).toBeGreaterThanOrEqual(50)
    for (const { seed, question, values, cameBack } of older) {
      expect(question.earlier.length > 0, `seed ${seed}: ${question.id}`).toBe(values.length >= 3 && !cameBack)
      // A state is never gone back to and a task never returns to an owner: every value before the last two is an earlier one.
      expect(question.earlier, `seed ${seed}: ${question.id}`).toEqual(values.slice(0, -2))
    }
  })

  test("count as evidence for what was replaced every text that states only the value before or an earlier one, and nothing else", () => {
    let texts = 0
    for (const generated of EVERY_QUESTION.filter(({ question }) => question.kind === "changed")) {
      const { seed, world, emitted, question } = generated
      const replaced = [question.previous ?? "", ...question.earlier]
      const key = question.basis === "tracker" ? taskOf(generated, question).key : ""
      const stating = (ref: ObjectRef, values: string[]): boolean => {
        const newest = versionsOf(emitted, ref).at(-1)
        const author = newest?.op === "upsert" && "authorName" in newest.payload ? newest.payload.authorName : undefined
        // Of a document only the row of the task, or the sections that hold the question's terms, speak of what is asked.
        const parts = newestText(emitted, ref)
          .split(ref.source === "gdrive" && key !== "" ? "\n" : "\n\n## ")
          .filter((part) => ref.source !== "gdrive" || (key === "" ? question.terms.every((term) => holds(part, term)) : holds(part, key)))
        // In chat and in a meeting, whoever hands a task on is thereby said to have had it; a document's author is not.
        const handsOn = ref.source !== "gdrive" && fieldOfOrNone(question) === "assignee" && values.includes(author ?? "")
        return handsOn || parts.some((part) => values.some((value) => says(part, world, value)))
      }
      // A state that a text leaves to be understood is written out nowhere: "the pull request is up" names no state.
      const understood = fieldOfOrNone(question) === "status"

      texts += question.previousEvidence.length
      expect(
        question.previousEvidence.filter((ref) => stating(ref, [question.answer ?? ""])),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
      if (!understood) {
        expect(
          question.previousEvidence.filter((ref) => !stating(ref, replaced)),
          `seed ${seed}: ${question.id}`
        ).toEqual([])
      }
    }

    expect(texts).toBeGreaterThanOrEqual(200)
  })

  test("leave out of that evidence no message and no meeting line that names the task and writes out a value its field had before", () => {
    let found = 0
    for (const generated of EVERY_QUESTION.filter(({ question }) => question.kind === "changed" && question.basis === "tracker")) {
      const { seed, world, emitted, tasks, question } = generated
      const task = taskOf(generated, question)
      // A text that holds a longer title of another task, of which this title is a part, names that other task.
      const longer = tasks.filter((other) => other !== task && holds(other.title, task.title))
      const names = (text: string): boolean =>
        holds(text, task.key) || (holds(text, task.title) && !longer.some((other) => holds(text, other.title)))
      const replaced = [question.previous ?? "", ...question.earlier]
      const counted = (refs: ObjectRef[]): string[] => refs.map((ref) => ref.objectId)
      // A state is written as the tracker writes it: "Planned" is one, and "longer than planned" names none.
      const writesOut = (text: string, value: string): boolean =>
        fieldOf(question) === "status" ? new RegExp(`(?<![A-Za-z0-9])${value}(?![A-Za-z0-9])`).test(text) : says(text, world, value)
      const texts = [...emitted.events.slack, ...emitted.events.meeting].filter((event) => {
        const text = searchableText(event)
        return names(text) && replaced.some((value) => writesOut(text, value)) && !writesOut(text, question.answer ?? "")
      })

      found += texts.length
      expect(
        texts.map((event) => event.objectId).filter((id) => !counted(question.previousEvidence).includes(id)),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
    }

    expect(found).toBeGreaterThanOrEqual(120)
  })

  test("count for what was replaced, in a question of today, every text that a question of what held before counts for that value", () => {
    let shared = 0
    for (const generated of EVERY_QUESTION.filter(({ question }) => question.kind === "history")) {
      const { seed, question } = generated
      const task = taskOf(generated, question)
      const field = fieldOf(question)
      const ofToday = generated.emitted.questions.filter(
        (asked) => asked.kind === "changed" && asked.basis === "tracker" && fieldOf(asked) === field && taskOf(generated, asked) === task
      )
      for (const asked of ofToday) {
        const counted = [...asked.previousEvidence, ...asked.evidence].map((ref) => `${ref.source} ${ref.objectId}`)
        const texts = question.evidence.filter((ref) => ref.source !== "linear")

        shared += texts.length
        expect([asked.previous, ...asked.earlier], `seed ${seed}: ${question.id}`).toContain(question.answer)
        expect(
          texts.filter((ref) => !counted.includes(`${ref.source} ${ref.objectId}`)),
          `seed ${seed}: ${question.id}`
        ).toEqual([])
      }
    }

    expect(shared).toBeGreaterThanOrEqual(30)
  })

  test("of a tracker's fact count the task as evidence, whose newest version shows the answer of today as its field", () => {
    for (const generated of EVERY_QUESTION.filter(({ question }) => question.basis === "tracker")) {
      const { seed, world, emitted, question } = generated
      const task = taskOf(generated, question)
      const field = fieldOf(question)
      const issues = question.evidence.filter((ref) => ref.source === "linear")
      const newest = versionsOf(emitted, { source: "linear", objectId: `issue:${task.key}` }).at(-1)
      const fields = newest?.op === "upsert" && "fields" in newest.payload ? (newest.payload.fields ?? {}) : {}

      expect(issues, `seed ${seed}: ${question.id}`).toEqual([{ source: "linear", objectId: `issue:${task.key}` }])
      expect(fields[field], `seed ${seed}: ${question.id}`).toBe(shown(world, field, task[field].at(-1)?.value))
      expect(
        question.previousEvidence.filter((ref) => ref.source === "linear"),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
    }
  })

  test("of a value that was replaced find it written out in a text that is still there, among the evidence of either side", () => {
    const changed = EVERY_QUESTION.filter(({ question }) => question.kind === "changed")

    expect(changed.length).toBeGreaterThanOrEqual(12 * 11)
    for (const { seed, world, emitted, question } of changed) {
      const texts = [...question.previousEvidence, ...question.evidence].filter((ref) => ref.source !== "linear")
      const writtenOut = texts.filter((ref) => says(newestText(emitted, ref), world, question.previous ?? ""))

      expect(writtenOut.length, `seed ${seed}: ${question.id}`).toBeGreaterThan(0)
    }
  })

  test("keep apart, as evidence only for what was replaced, texts that do not write out the answer where they speak of the topic", () => {
    for (const generated of EVERY_QUESTION.filter(({ question }) => question.basis === "conversation")) {
      const { seed, world, emitted, question } = generated
      // A document speaks of much else: of it only the sections that hold the question's terms are about the topic.
      const aboutTopic = (ref: ObjectRef): string[] =>
        newestText(emitted, ref)
          .split("\n\n## ")
          .filter((part) => ref.source !== "gdrive" || question.terms.every((term) => holds(part, term)))
      const saying = question.previousEvidence.filter((ref) => aboutTopic(ref).some((part) => says(part, world, question.answer ?? "")))

      expect(
        question.previousEvidence.filter((ref) => aboutTopic(ref).length === 0),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
      expect(saying, `seed ${seed}: ${question.id}`).toEqual([])
    }
    for (const { seed, question } of EVERY_QUESTION) {
      const current = question.evidence.map((ref) => `${ref.source} ${ref.objectId}`)

      expect(
        question.previousEvidence.filter((ref) => current.includes(`${ref.source} ${ref.objectId}`)),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
      if (question.kind !== "changed") expect(question.previousEvidence, `seed ${seed}: ${question.id}`).toEqual([])
    }
  })

  test("of what held before count as evidence, beside the task, texts that write that value out, or in which that owner hands the task on", () => {
    for (const { seed, world, emitted, question } of EVERY_QUESTION.filter((asked) => asked.question.kind === "history")) {
      const texts = question.evidence.filter((ref) => ref.source !== "linear")
      const writtenBy = (ref: ObjectRef): string | undefined => {
        const newest = versionsOf(emitted, ref).at(-1)
        return newest?.op === "upsert" && "authorName" in newest.payload ? (newest.payload.authorName ?? undefined) : undefined
      }
      const unrelated = texts.filter(
        (ref) => !says(newestText(emitted, ref), world, question.answer ?? "") && writtenBy(ref) !== question.answer
      )

      expect(
        texts.filter((ref) => says(newestText(emitted, ref), world, question.answer ?? "")).length,
        `seed ${seed}: ${question.id}`
      ).toBeGreaterThan(0)
      expect(unrelated, `seed ${seed}: ${question.id}`).toEqual([])
    }
  })

  test("of a tracker's fact count the design document for the answer where its row of the task says it, and against it where the row says another", () => {
    let rows = 0
    for (const generated of EVERY_QUESTION.filter(({ question }) => question.basis === "tracker")) {
      const { seed, world, emitted, question } = generated
      const task = taskOf(generated, question)
      const rowOf = (ref: ObjectRef): string =>
        newestText(emitted, ref)
          .split("\n")
          .find((line) => holds(line, task.key)) ?? ""
      const documents = (refs: ObjectRef[]): ObjectRef[] => refs.filter((ref) => ref.source === "gdrive")

      rows += documents(question.evidence).length + documents(question.previousEvidence).length
      expect(
        documents(question.evidence).filter((ref) => !says(rowOf(ref), world, question.answer ?? "")),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
      expect(
        documents(question.previousEvidence).filter((ref) => rowOf(ref) === "" || says(rowOf(ref), world, question.answer ?? "")),
        `seed ${seed}: ${question.id}`
      ).toEqual([])
    }

    expect(rows).toBeGreaterThanOrEqual(100)
  })

  test("name the task by its key in about half of those that ask about one, and by its title in the others", () => {
    const asked = EVERY_QUESTION.filter(({ question }) => question.basis === "tracker")
    const byKey = asked.filter((generated) => holds(generated.question.question, taskOf(generated, generated.question).key))

    expect(byKey.length / asked.length).toBeGreaterThanOrEqual(0.4)
    expect(byKey.length / asked.length).toBeLessThanOrEqual(0.6)
  })

  test("find the terms of an answerable question, as whole words, in the newest version of one piece of its evidence", () => {
    for (const { seed, emitted, question } of EVERY_QUESTION.filter((asked) => asked.question.kind !== "unanswerable")) {
      const texts = question.evidence.map((ref) => `${ref.objectId}\n${newestText(emitted, ref)}`)

      expect(question.terms.length, `seed ${seed}: ${question.id}`).toBeGreaterThanOrEqual(2)
      expect(
        texts.filter((text) => question.terms.every((term) => holds(text, term))).length,
        `seed ${seed}: ${question.id}`
      ).toBeGreaterThan(0)
    }
  })

  test("that nothing answers ask for a task that does not exist, by a key and by a title, or for something no source says: no event holds a term of theirs", () => {
    for (const { seed, world, emitted } of WORLDS) {
      const unanswerable = world.questions.filter((question) => question.kind === "unanswerable")
      const everything = [...SOURCES.flatMap((source) => emitted.events[source]), ...emitted.people]
        .map((event) => JSON.stringify(event))
        .join("\n")

      expect(unanswerable.map((question) => question.id).slice(0, 2), `seed ${seed}`).toEqual(["missing-key", "missing-title"])
      // The key of the task that does not exist is no slip of the hand away from a key that does: it ends in other digits,
      // and is not a key's digits in another order.
      const digits = (key: string): string => [...(key.split("-")[1] ?? "")].sort().join("")
      const missing = unanswerable[0]?.terms[0] ?? ""
      const keys = happenings(world, "task.created").map((made) => made.task)
      expect(
        keys.filter((key) => key.slice(-2) === missing.slice(-2) || digits(key) === digits(missing)),
        `seed ${seed}`
      ).toEqual([])
      expect(missing.split("-")[0], `seed ${seed}`).toBe(keys[0]?.split("-")[0])
      // No word of the title of the task that does not exist is in a title or a description of one that does.
      const tracked = happenings(world, "task.created")
        .map((made) => `${made.title}\n${made.description}`)
        .join("\n")
      const title = unanswerable[1]?.terms[0] ?? ""
      expect(
        title.split(" ").filter((word) => word.length > 3 && holds(tracked, word)),
        `seed ${seed}`
      ).toEqual([])
      for (const question of unanswerable) {
        expect(
          question.terms.filter((term) => holds(everything, term)),
          `seed ${seed}: ${question.id}`
        ).toEqual([])
        expect(
          question.terms.some((term) => holds(question.question, term)),
          `seed ${seed}: ${question.id}`
        ).toBe(true)
      }
    }
  })
})

describe("a generated world in a core", () => {
  test("loads whole, and the fact timeline of a task that changed owner twice shows its three owners, each from the moment the tracker recorded", async () => {
    const generated = WORLDS[0]
    if (generated === undefined) throw new Error("no world was generated")
    const { world, emitted, tasks } = generated
    const task = tasks.find((made) => made.assignee.length === 3)
    if (task === undefined) throw new Error("no task of the world changed owner twice")
    const dir = path.join(ownTempFolder(), world.name)
    fs.mkdirSync(dir)
    for (const [name, text] of Object.entries(workspaceFiles(world))) fs.writeFileSync(path.join(dir, name), text)
    // Set after the world's last moment, so that the load holds all of it.
    const testCore = await startTestCore({ devMethods: true, vecExtensionPath: null, clock: new FakeClock(Date.parse(world.end) + 1) })
    try {
      const seeded = await testCore.client.call("dev.seed", { path: dir })
      const { subject, facts } = await testCore.client.call("facts.get", { key: task.key })
      const owners = facts.find((fact) => fact.predicate === "owner")

      expect({ events: seeded.events, rejected: seeded.rejected, heldBack: seeded.heldBack }).toEqual({
        events: SOURCES.reduce((sum, source) => sum + emitted.events[source].length, emitted.people.length),
        rejected: 0,
        heldBack: 0
      })
      expect(subject).toMatchObject({ type: "issue", label: task.key, source: "linear" })
      expect(owners?.history.toReversed().map((fact) => ({ owner: fact.text, from: fact.validFrom, until: fact.validTo }))).toEqual(
        task.assignee.map((held, index) => ({
          owner: fullName(world, held.value),
          from: held.from,
          until: task.assignee[index + 1]?.from ?? null
        }))
      )
      expect(owners?.current.map((fact) => fact.text)).toEqual([fullName(world, task.assignee.at(-1)?.value ?? "")])
    } finally {
      await testCore.stop()
    }
  })
})

describe("pnpm eval generate", () => {
  test.each([
    ["practice", [1, 2, 3, 4]],
    ["test", [101, 102, 103, 104, 105, 106, 107, 108]]
  ] as const)("writes the workspaces of the %s set, each into a folder named after its seed, and says where", async (set, seeds) => {
    const dir = ownTempFolder()
    const { host, stdout, stderr } = fakeHost()

    expect(await run(["generate", set], host, undefined, { generatedDir: dir })).toBe(0)

    expect(fs.readdirSync(dir)).toEqual([set])
    expect(fs.readdirSync(path.join(dir, set)).sort()).toEqual(seeds.map((seed) => `project-${seed}`).sort())
    for (const seed of seeds) {
      expect(readFolder(path.join(dir, set, `project-${seed}`)), `seed ${seed}`).toEqual(workspaceFiles(generateWorld(seed)))
    }
    expect(stderr()).toBe("")
    expect(
      stdout()
        .split("\n")
        .filter((line) => line !== "")
    ).toEqual(
      seeds.map(
        (seed) => `wrote project-${seed}, ${generateWorld(seed).questions.length} questions, to ${path.join(dir, set, `project-${seed}`)}`
      )
    )
  })
})
