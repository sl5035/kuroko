import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { newestShown, objectKeyOf, readObjectTimes, readShown } from "../../src/analysis/inputs"
import { questionKeyOf } from "../../src/scoring/files"
import { object, question } from "../scoring/support"
import { ownTempFolder } from "../support"

function linesOf(items: readonly unknown[]): string {
  return items.map((item) => `${JSON.stringify(item)}\n`).join("")
}

function event(source: string, objectId: string, occurredAt: string): unknown {
  return { source, objectId, sourceVersion: occurredAt, occurredAt, op: "upsert", payload: { text: "made up" } }
}

describe("the evidence file", () => {
  test("is read as the objects of each question's excerpts, the last line of a question counting", () => {
    const file = path.join(ownTempFolder(), "answers.jsonl.evidence.jsonl")
    const excerpt = (source: string, objectIds: string[]): unknown => ({ source, objectIds, ts: "2026-07-01T10:00:00.000Z" })
    fs.writeFileSync(
      file,
      linesOf([
        { workspace: "w", questionId: "q1", retrievalMs: 300, excerpts: [excerpt("slack", ["m1"])], trackerItems: [] },
        { workspace: "w", questionId: "q2", retrievalMs: 300, excerpts: [excerpt("meeting", ["t/0", "t/1"]), excerpt("linear", ["i:1"])] },
        { workspace: "w", questionId: "q1", retrievalMs: 280, excerpts: [excerpt("slack", ["m2"])], trackerItems: [] }
      ])
    )

    const shown = readShown(file)

    expect(shown.get(questionKeyOf("w", "q1"))).toEqual([object("slack/m2")])
    expect(shown.get(questionKeyOf("w", "q2"))).toEqual([object("meeting/t/0"), object("meeting/t/1"), object("linear/i:1")])
  })
})

describe("the times of a workspace's objects", () => {
  test("are when each object last changed, across the streams the folder holds, by the workspace's name", () => {
    const dir = ownTempFolder()
    fs.writeFileSync(path.join(dir, "workspace.json"), JSON.stringify({ name: "tiny" }))
    fs.writeFileSync(
      path.join(dir, "docs.jsonl"),
      linesOf([event("gdrive", "document:plan", "2026-07-01T09:00:00.000Z"), event("gdrive", "document:plan", "2026-07-09T09:00:00.000Z")])
    )
    fs.writeFileSync(path.join(dir, "slack.jsonl"), linesOf([event("slack", "message:C1/1", "2026-07-05T10:00:00Z")]))

    const times = readObjectTimes(dir)

    expect(times.get(objectKeyOf("tiny", object("gdrive/document:plan")))).toBe(Date.parse("2026-07-09T09:00:00.000Z"))
    expect(times.get(objectKeyOf("tiny", object("slack/message:C1/1")))).toBe(Date.parse("2026-07-05T10:00:00Z"))
    expect(times.size).toBe(2)
  })
})

describe("whether the newest statement of a gold answer was shown", () => {
  const TIMES = new Map([
    [objectKeyOf("w", object("slack/old")), 1],
    [objectKeyOf("w", object("slack/new")), 3],
    [objectKeyOf("w", object("gdrive/doc")), 3]
  ])
  const asked = question("q", { evidence: [object("slack/old"), object("slack/new")] })
  const shownOf = (...names: string[]): Map<string, ReturnType<typeof object>[]> => new Map([[questionKeyOf("w", "q"), names.map(object)]])

  test("is yes when the newest of the evidence was among the excerpts, and no when only an older one was", () => {
    expect(newestShown(asked, shownOf("slack/new", "slack/other"), TIMES)).toBe(true)
    expect(newestShown(asked, shownOf("slack/old"), TIMES)).toBe(false)
  })

  test("is yes for any of the newest where several changed last at once", () => {
    const both = question("q", { evidence: [object("slack/new"), object("gdrive/doc")] })

    expect(newestShown(both, shownOf("gdrive/doc"), TIMES)).toBe(true)
  })

  test("cannot be told of a question with no evidence, none of it dated, or no line in the evidence file", () => {
    expect(newestShown(question("q"), shownOf("slack/new"), TIMES)).toBeNull()
    expect(newestShown(question("q", { evidence: [object("slack/unknown")] }), shownOf("slack/unknown"), TIMES)).toBeNull()
    expect(newestShown(asked, new Map(), TIMES)).toBeNull()
  })
})
