import type { SourceEvent } from "@kuroko/core/events"
import { describe, expect, test } from "vitest"
import type { DecisionPlan } from "../../src/generate/team/plan"
import { headingOf } from "../../src/generate/team/tell"
import { generateTeamWorkspace } from "../../src/generate/team/workspace"
import { readingTruth } from "../../src/reading/truth"
import { emitWorkspace } from "../../src/workspaces/emit"
import { happenings, only } from "../support"

const TEAM = generateTeamWorkspace(1001, "practice", 0)
const EMITTED = emitWorkspace(TEAM.world)
const TRUTH = readingTruth(TEAM)
const DECISIONS: DecisionPlan[] = TEAM.plans.flatMap((plan) => plan.decisions)
const SOURCE_OF_PLACE = { chat: "slack", meeting: "meeting", document: "gdrive" } as const

/** Every version of a document as its stream delivers it, oldest first. */
function versionsOf(objectId: string): (SourceEvent & { kind: "document" })[] {
  return EMITTED.events.gdrive.filter(
    (event): event is SourceEvent & { kind: "document" } => event.kind === "document" && event.objectId === objectId
  )
}

/** The text of a version: what the core stores of it and quotes a claim of it against. */
function textOf(event: SourceEvent): string {
  if (event.payload === null || !("text" in event.payload) || typeof event.payload.text !== "string") throw new Error("no text")
  return event.payload.text
}

/** The text a message or a meeting's line holds, by the object it went to. */
function lineText(objectId: string): string {
  const event = [...EMITTED.events.slack, ...EMITTED.events.meeting].find((one) => one.objectId === objectId)
  if (event === undefined) throw new Error(`no line ${objectId}`)
  return textOf(event)
}

describe("the statements of the generator's truth", () => {
  test("are each decision's first statement and every change of it, in order, where and in what words its plan has them", () => {
    for (const decision of DECISIONS) {
      const told = TRUTH.statements.filter((statement) => statement.decision === decision.key)
      const planned = [
        { value: decision.first.value, place: decision.first.place, wording: "first" },
        ...decision.changes.map(({ value, place, wording }) => ({ value, place, wording }))
      ]

      expect(told.map(({ value, place, wording }) => ({ value, place, wording }))).toEqual(planned)
      expect(told.map(({ object }) => object.source)).toEqual(planned.map(({ place }) => SOURCE_OF_PLACE[place]))
    }
    expect(TRUTH.statements).toHaveLength(DECISIONS.reduce((sum, decision) => sum + 1 + decision.changes.length, 0))
  })

  test("are each a line of chat or of a meeting that holds the value, or a version of the document whose section holds it", () => {
    for (const statement of TRUTH.statements) {
      if (statement.place !== "document") {
        expect(lineText(statement.object.objectId)).toContain(statement.value)
        continue
      }
      const version = only(versionsOf(statement.object.objectId).filter((event) => event.occurredAt === statement.at))
      const heading = `## ${headingOf(only(DECISIONS.filter(({ key }) => key === statement.decision)).topic.name)}\n\n`
      const text = textOf(version)
      expect(text.slice(text.indexOf(heading) + heading.length)).toMatch(new RegExp(`^[^#]*${escaped(statement.value)}`))
    }
  })

  test("leave out of the document's last version, which is the version the core reads, only a statement a later edit replaced", () => {
    const written = TRUTH.statements.filter(({ place }) => place === "document")

    for (const statement of written) {
      const last = versionsOf(statement.object.objectId).at(-1)
      const heading = `## ${headingOf(only(DECISIONS.filter(({ key }) => key === statement.decision)).topic.name)}\n\n`
      const text = last === undefined ? "" : textOf(last)
      const section = text.slice(text.indexOf(heading) + heading.length).split("\n\n## ")[0] ?? ""
      expect(statement.inLastVersion).toBe(section.includes(statement.value))
    }
    expect(written.filter(({ inLastVersion }) => !inLastVersion).length).toBeGreaterThan(0)
    expect(TRUTH.statements.filter(({ place, inLastVersion }) => place !== "document" && !inLastVersion)).toEqual([])
  })
})

describe("the look-alike lines of the generator's truth", () => {
  test("are each decision's later line that changes nothing, of the kind and place its plan has, on a line that holds its value", () => {
    const planned = DECISIONS.flatMap(({ key, lookAlike }) => (lookAlike === undefined ? [] : [{ key, ...lookAlike }]))

    expect(TRUTH.lookAlikes.map(({ decision, kind, place }) => ({ decision, kind, place })).sort(byDecision)).toEqual(
      planned.map(({ key, kind, place }) => ({ decision: key, kind, place })).sort(byDecision)
    )
    for (const lookAlike of TRUTH.lookAlikes) {
      const value = only(planned.filter(({ key }) => key === lookAlike.decision)).value
      expect(lookAlike.object.source).toBe(SOURCE_OF_PLACE[lookAlike.place])
      expect(lineText(lookAlike.object.objectId)).toContain(value)
    }
  })
})

describe("where a claim was read from, by the generator's truth", () => {
  test("is the statement or the look-alike line its message or meeting line holds, whatever its quote", () => {
    for (const statement of TRUTH.statements.filter(({ place }) => place !== "document")) {
      expect(TRUTH.originOf({ ...statement.object, occurredAt: statement.at, quoteStart: 3 })).toEqual({ statement })
    }
    for (const lookAlike of TRUTH.lookAlikes) {
      expect(TRUTH.originOf({ ...lookAlike.object, occurredAt: "2026-01-01T00:00:00.000Z", quoteStart: 0 })).toEqual({ lookAlike })
    }
  })

  test("is nothing for a line that states no value: the question that opens a thread, or a decision's reply", () => {
    const asked = happenings(TEAM.world, "message.posted").filter(({ text }) => DECISIONS.some(({ topic }) => topic.ask === text))
    const told = new Set([...TRUTH.statements, ...TRUTH.lookAlikes].map(({ object }) => object.objectId))
    const others = [...EMITTED.events.slack, ...EMITTED.events.meeting].filter(({ objectId }) => !told.has(objectId))

    expect(asked.length).toBeGreaterThan(0)
    expect(others.length).toBeGreaterThan(asked.length)
    for (const { source, objectId, occurredAt } of others)
      expect(TRUTH.originOf({ source, objectId, occurredAt, quoteStart: 0 })).toBeUndefined()
  })

  test("is, in the document, the statement of the decision whose section its quote starts in, as that version holds it", () => {
    const documents = [...new Set(TRUTH.statements.flatMap(({ place, object }) => (place === "document" ? [object.objectId] : [])))]

    for (const objectId of documents) {
      for (const version of versionsOf(objectId)) {
        const text = textOf(version)
        for (const decision of DECISIONS) {
          const heading = `## ${headingOf(decision.topic.name)}\n\n`
          const at = text.indexOf(heading)
          if (at < 0) continue
          const held = TRUTH.statements
            .filter((one) => one.decision === decision.key && one.place === "document" && one.at <= version.occurredAt)
            .at(-1)
          const claim = { source: "gdrive", objectId, occurredAt: version.occurredAt, quoteStart: at + heading.length + 2 }
          expect(held).toBeDefined()
          expect(TRUTH.originOf(claim)).toEqual({ statement: held })
        }
      }
    }
  })

  test("is nothing in the document outside a decision's section, nor in a version the document never had", () => {
    const statement = TRUTH.statements.find(({ place }) => place === "document")
    if (statement === undefined) throw new Error("no statement in a document")
    const [first] = versionsOf(statement.object.objectId)
    const text = first === undefined ? "" : textOf(first)
    const notes = versionsOf(statement.object.objectId).find((version) => textOf(version).includes("## Notes\n\n"))
    const notesText = notes === undefined ? "" : textOf(notes)

    expect(TRUTH.originOf({ ...statement.object, occurredAt: statement.at, quoteStart: text.indexOf("Author: ") })).toBeUndefined()
    expect(notes).toBeDefined()
    expect(
      TRUTH.originOf({ ...statement.object, occurredAt: notes?.occurredAt ?? "", quoteStart: notesText.indexOf("## Notes\n\n") + 12 })
    ).toBeUndefined()
    expect(TRUTH.originOf({ ...statement.object, occurredAt: "2020-01-01T00:00:00.000Z", quoteStart: 0 })).toBeUndefined()
  })
})

function byDecision(one: { decision: string }, other: { decision: string }): number {
  return one.decision.localeCompare(other.decision)
}

function escaped(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
