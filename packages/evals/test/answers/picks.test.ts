import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { readPicks } from "../../src/answers/picks"
import { ownTempFolder } from "../support"

function fileOf(text: string): string {
  const file = path.join(ownTempFolder(), "picks.jsonl")
  fs.writeFileSync(file, text)
  return file
}

const RETRIES = { workspace: "team-1", questionId: "retries", chunkIds: ["b", "a"] }
const OWNER = { workspace: "team-2", questionId: "retries", chunkIds: [] }

describe("a picks file", () => {
  test("names each question's chunks in their order, by its workspace and its id, and passes over a blank line", () => {
    const text = `${JSON.stringify(RETRIES)}\n\n${JSON.stringify(OWNER)}\n`

    const picks = readPicks(fileOf(text))

    expect(picks.of("team-1", "retries")).toEqual(["b", "a"])
    expect(picks.of("team-2", "retries")).toEqual([])
    expect(picks.of("team-1", "owner")).toBeUndefined()
    expect(picks.hash).toBe(createHash("sha256").update(text).digest("hex"))
  })

  test.each([
    ["no JSON", '{"workspace": "team-1",'],
    ["no question's chunks", JSON.stringify({ workspace: "team-1", questionId: "owner" })],
    ["chunks with another member beside them", JSON.stringify({ ...RETRIES, questionId: "owner", rank: 1 })]
  ])("is not read past a line that is %s, which is named", (_, line) => {
    const file = fileOf(`${JSON.stringify(RETRIES)}\n${line}\n`)

    expect(() => readPicks(file)).toThrow(`line 2 of ${file} names no question's picked chunks`)
  })

  test("is not read past a question it named before", () => {
    const file = fileOf(`${JSON.stringify(RETRIES)}\n${JSON.stringify(OWNER)}\n${JSON.stringify({ ...RETRIES, chunkIds: ["c"] })}\n`)

    expect(() => readPicks(file)).toThrow(`line 3 of ${file} names a question the file named before`)
  })
})
