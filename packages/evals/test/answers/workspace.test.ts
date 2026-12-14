import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { readVersions, readWorkspace } from "../../src/answers/workspace"
import { ownTempFolder } from "../support"
import { documentVersion, message, person } from "./events"

const FIRST = message("2026-08-12T10:00:00.000Z", "1.000000", "Ada Quill", "What should we cap webhook retries at?")
const SECOND = message("2026-08-12T10:05:00.000Z", "2.000000", "Ravi Moss", "Let's make it 5.", "message:C01/1.000000")
const NOTES = documentVersion("2026-08-11T10:57:00.000Z", "The cap is 5.")
const DELETED = {
  ...NOTES,
  sourceVersion: "2026-08-20T00:00:00.000Z",
  occurredAt: "2026-08-20T00:00:00.000Z",
  op: "tombstone",
  payload: null
}

function folderOf(files: Record<string, readonly unknown[] | string>): string {
  const dir = ownTempFolder()
  for (const [name, lines] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof lines === "string" ? lines : lines.map((line) => JSON.stringify(line)).join("\n"))
  }
  return dir
}

describe("a workspace folder's questions", () => {
  test("are read with their last day and with whether their labels mark them primary, and with nothing of their gold answers", () => {
    const question = { id: "retries", kind: "changed", question: "What is the cap on webhook retries?", answer: "3" }
    const dir = folderOf({
      "workspace.json": JSON.stringify({ name: "made-up", end: "2026-11-06T18:00:00.000Z" }),
      "questions.json": JSON.stringify([
        { ...question, labels: { primary: true, changes: 2 } },
        { ...question, id: "owner", labels: { changes: 0 } },
        { ...question, id: "budget" }
      ])
    })

    expect(readWorkspace(dir)).toEqual({
      dir,
      name: "made-up",
      today: "2026-11-06",
      questions: ["retries", "owner", "budget"].map((id) => ({
        id,
        kind: "changed",
        question: "What is the cap on webhook retries?",
        primary: id === "retries"
      }))
    })
  })
})

describe("the versions a workspace folder holds", () => {
  test("are read stream by stream in the order of their names, line by line, as a core loads the folder", () => {
    const dir = folderOf({
      "slack.jsonl": [FIRST, SECOND],
      "docs.jsonl": [NOTES, DELETED],
      "people.jsonl": [person("U01", "Ada Quill")],
      ".slack.jsonl": [NOTES],
      "workspace.json": [NOTES]
    })

    const versions = readVersions(dir)

    // A deletion holds no version; a hidden file and a file that is no stream are no part of the workspace.
    expect(versions.map(({ objectId }) => objectId)).toEqual([
      "document:design-notes",
      "slack:user:U01",
      "message:C01/1.000000",
      "message:C01/2.000000"
    ])
    expect(versions[0]).toMatchObject({ kind: "document", payload: { text: "The cap is 5." } })
  })

  test("pass over a blank line", () => {
    const dir = folderOf({ "slack.jsonl": `${JSON.stringify(FIRST)}\n\n${JSON.stringify(SECOND)}\n` })

    expect(readVersions(dir)).toHaveLength(2)
  })

  test.each([
    ["no event", JSON.stringify({ ...FIRST, kind: "reaction" })],
    ["not JSON", '{"source": "slack", "objectId":']
  ])("are not read past a line that is %s, which is named", (_, line) => {
    const dir = folderOf({ "slack.jsonl": `${JSON.stringify(FIRST)}\n${line}\n` })

    expect(() => readVersions(dir)).toThrow(`line 2 of slack.jsonl in ${dir} is no event`)
  })
})
