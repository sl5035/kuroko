import { describe, expect, test } from "vitest"
import { checkParams, labelOf, type LabelledLine, type LineMaking, type QuestionPacks } from "../../src/lines/labelled"
import { SMALL_WORLD } from "../../src/workspaces/small"
import type { World } from "../../src/world/world"

// One thing of each kind a pack can name: a task, a pull request, a comment, a message, a transcript line and a document.
const PACKS: QuestionPacks = {
  owner: [
    { thing: "ENG-101" },
    { thing: "#214" },
    { thing: "review-approved" },
    { thing: "kickoff" },
    { thing: "billing-sync-2026-11-04/5" },
    { thing: "billing-migration-design", title: "Billing migration design › Webhooks" }
  ]
}
const LINE: LabelledLine = {
  id: "owner-good-5",
  question: "owner",
  text: "The billing migration is owned by Theo Brandt.",
  cites: [1, 4],
  made: { how: "answer" }
}
const TINY: World = {
  name: "tiny",
  description: "One person and one task.",
  start: "2026-10-01T00:00:00.000Z",
  end: "2026-10-01T23:59:59.999Z",
  people: [{ id: "ada", name: "Ada Quill", aliases: [], handle: "ada", email: "ada@quill.example", ids: { linear: "L09" } }],
  channels: [],
  states: [{ id: "made-up-state", name: "Todo", category: "todo" }],
  timeline: [
    {
      type: "task.created",
      at: "2026-10-01T09:00:00.000Z",
      by: "ada",
      task: "ENG-1",
      title: "Count the wombats",
      description: "A made-up task.",
      status: "Todo",
      assignee: "ada",
      dueDate: "2026-10-20"
    }
  ],
  questions: [
    {
      id: "owner",
      kind: "unchanged",
      basis: "tracker",
      question: "Who counts the wombats?",
      answer: "Ada Quill",
      previous: null,
      earlier: [],
      evidence: ["ENG-1"],
      previousEvidence: [],
      terms: ["wombats"]
    }
  ]
}

describe("checkParams", () => {
  test("asks in the question's own words, and names each thing of the pack by the source and the object it became", () => {
    expect(checkParams(SMALL_WORLD, PACKS, LINE)).toStrictEqual({
      question: "Who owns the billing migration now?",
      line: { text: "The billing migration is owned by Theo Brandt.", cites: [1, 4] },
      pack: [
        { source: "linear", objectId: "issue:ENG-101" },
        { source: "github", objectId: "pull_request:tallybrook/ledger-service#214" },
        { source: "github", objectId: "comment:review-approved" },
        { source: "slack", objectId: "message:C01/1790847900.000000" },
        { source: "meeting", objectId: "transcript_segment:billing-sync-2026-11-04/5" },
        { source: "gdrive", objectId: "document:billing-migration-design", title: "Billing migration design › Webhooks" }
      ]
    })
  })

  test("reads the question and the things of the world it is handed, whatever another world calls by the same ids", () => {
    const line: LabelledLine = { ...LINE, text: "Ada Quill counts the wombats.", cites: [1] }

    expect(checkParams(TINY, { owner: [{ thing: "ENG-1" }] }, line)).toStrictEqual({
      question: "Who counts the wombats?",
      line: { text: "Ada Quill counts the wombats.", cites: [1] },
      pack: [{ source: "linear", objectId: "issue:ENG-1" }]
    })
    expect(() => checkParams(TINY, PACKS, line)).toThrow('the pack of the line owner-good-5 names "ENG-101", which the world does not have')
  })

  test("throws for a question the world does not have, naming the line", () => {
    expect(() => checkParams(SMALL_WORLD, PACKS, { ...LINE, question: "launch-budget" })).toThrow(
      'the line owner-good-5 answers the question "launch-budget", which the world does not have'
    )
  })

  test("throws for a question that has no pack, naming the line", () => {
    expect(() => checkParams(SMALL_WORLD, { status: [{ thing: "ENG-101" }] }, LINE)).toThrow(
      'the line owner-good-5 answers the question "owner", which has no pack'
    )
  })

  test("throws for a pack that names a thing the world does not have, naming the line", () => {
    const packs: QuestionPacks = { owner: [{ thing: "ENG-101" }, { thing: "retries-postponed" }] }

    expect(() => checkParams(SMALL_WORLD, packs, LINE)).toThrow(
      'the pack of the line owner-good-5 names "retries-postponed", which the world does not have'
    )
  })
})

describe("labelOf", () => {
  const OTHERWISE: LineMaking[] = [
    { how: "swapped", of: "owner-good-5", to: "Jonas Reiter" },
    { how: "negated", of: "owner-good-5", inserted: " not" },
    { how: "replaced", of: "owner-good-5", written: "Maya" },
    { how: "miscited", of: "owner-good-5" }
  ]

  test("calls a line that states the world's answer good", () => {
    expect(labelOf(LINE)).toBe("good")
  })

  test.each(OTHERWISE)("calls a line that was $how wrong", (made) => {
    expect(labelOf({ ...LINE, made })).toBe("wrong")
  })
})
