import { describeIssues } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { z } from "zod"
import { fieldChangeSchema, PAYLOAD_SCHEMAS, STATUS_CATEGORIES } from "../../src/connectors/contract"

const AT = "2026-10-10T09:00:00.000Z"

/** A change of status as a source that gives no id and no category writes it. */
const CHANGE = { field: "status", from: "Todo", to: "In Progress", at: AT, actorRef: null }

/** What an issue and a pull request both hold, with nothing beside their fields. */
const TRACKED = {
  url: "https://tracker.example.test/issue-1",
  createdAt: AT,
  authorName: "Theo Brandt",
  key: "ENG-142",
  title: "Rotate the signing keys",
  text: "The keys expire at the end of the quarter.",
  containerId: "team-platform",
  fields: { status: "In Progress", assignee: "Theo Brandt" },
  changes: []
}

/** A document as every source wrote it before a document could have fields. */
const DOCUMENT = {
  url: "https://docs.example.test/doc-1",
  createdAt: AT,
  authorName: "Maya Okafor",
  title: "Launch plan",
  text: "We launch in two steps.",
  containerId: null
}

/** Where a value breaks a schema and how; the empty string when it fits. */
function faultOf(schema: z.ZodType, value: unknown): string {
  const parsed = schema.safeParse(value)
  return parsed.success ? "" : describeIssues(parsed.error)
}

describe("the status categories", () => {
  test("are five, the same for every source", () => {
    expect(STATUS_CATEGORIES).toEqual(["backlog", "todo", "started", "done", "canceled"])
  })
})

describe("a change", () => {
  test("takes the source's ids and categories, set, null or left out, and refuses an empty id, a sixth category and an unknown key", () => {
    const set = { ...CHANGE, fromRef: "state-todo", toRef: "state-started", fromCategory: "todo", toCategory: "started" }
    const first = { ...CHANGE, from: null, fromRef: null, fromCategory: null, toRef: "state-started", toCategory: "started" }
    const last = { ...CHANGE, to: null, fromRef: "state-todo", fromCategory: "todo", toRef: null, toCategory: null }

    expect([CHANGE, set, first, last].map((change) => fieldChangeSchema.parse(change))).toEqual([CHANGE, set, first, last])
    expect(faultOf(fieldChangeSchema, { ...CHANGE, fromRef: "" })).toBe("fromRef: too_small")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, toRef: "" })).toBe("toRef: too_small")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, fromCategory: "in_progress" })).toBe("fromCategory: invalid_value")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, toCategory: "in_progress" })).toBe("toCategory: invalid_value")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, toName: "In Progress" })).toBe("(root): unrecognized_keys")
  })

  // A source with one owner writes a reassignment as one change; a source with several writes one for each person.
  test("of owner names a person and their id on each side, or on one side with null on the other", () => {
    const reassigned = {
      field: "assignee",
      from: "Maya Okafor",
      to: "Theo Brandt",
      at: AT,
      actorRef: "linear:user:u-maya",
      fromRef: "linear:user:u-maya",
      toRef: "linear:user:u-theo"
    }
    const joined = { field: "assignee", from: null, to: "Priya Raman", at: AT, actorRef: null, fromRef: null, toRef: "github:user:502" }
    const left = { field: "assignee", from: "Priya Raman", to: null, at: AT, actorRef: null, fromRef: "github:user:502", toRef: null }

    expect([reassigned, joined, left].map((change) => fieldChangeSchema.parse(change))).toEqual([reassigned, joined, left])
  })
})

describe("what an item carries beside its fields", () => {
  test.each([
    ["an issue", PAYLOAD_SCHEMAS.issue],
    ["a pull request", PAYLOAD_SCHEMAS.pull_request]
  ])("%s takes the ids of its current values and the category of its state, and refuses what is neither", (_item, schema) => {
    const whole = {
      ...TRACKED,
      refs: { assignee: ["linear:user:u-theo", "linear:user:u-maya"], status: "state-started" },
      statusCategory: "started"
    }
    const unplaced = { ...TRACKED, refs: {}, statusCategory: null }

    expect([TRACKED, whole, unplaced].map((payload) => schema.parse(payload))).toEqual([TRACKED, whole, unplaced])
    expect(faultOf(schema, { ...TRACKED, refs: { lead: "linear:user:u-maya" } })).toBe("refs: unrecognized_keys")
    expect(faultOf(schema, { ...TRACKED, refs: { assignee: [""] } })).toBe("refs.assignee.0: too_small")
    expect(faultOf(schema, { ...TRACKED, refs: { assignee: "linear:user:u-theo" } })).toBe("refs.assignee: invalid_type")
    expect(faultOf(schema, { ...TRACKED, refs: { status: "" } })).toBe("refs.status: too_small")
    expect(faultOf(schema, { ...TRACKED, statusCategory: "open" })).toBe("statusCategory: invalid_value")
  })

  test("a document takes fields and the same beside them, still fits with none of it, and refuses a history and a key", () => {
    const project = {
      ...DOCUMENT,
      fields: { status: "In Progress", lead: "Maya Okafor", targetDate: "2026-11-14", progress: 0.4, paused: false, milestone: null },
      refs: { status: "state-started" },
      statusCategory: "started"
    }

    expect([DOCUMENT, project].map((payload) => PAYLOAD_SCHEMAS.document.parse(payload))).toEqual([DOCUMENT, project])
    expect(faultOf(PAYLOAD_SCHEMAS.document, { ...DOCUMENT, changes: [] })).toBe("(root): unrecognized_keys")
    expect(faultOf(PAYLOAD_SCHEMAS.document, { ...DOCUMENT, key: "ENG-142" })).toBe("(root): unrecognized_keys")
  })
})
