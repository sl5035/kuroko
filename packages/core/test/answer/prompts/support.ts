import fs from "node:fs"
import path from "node:path"
import { z } from "zod"

const WORKSPACES = path.resolve(import.meta.dirname, "../../../../../fixtures/workspaces")
const PEOPLE_SCHEMA = z.object({ people: z.array(z.object({ name: z.string(), aliases: z.array(z.string()) })) })
const ANSWERS_SCHEMA = z.array(z.object({ answer: z.string().nullable(), previous: z.string().nullable() }))
const DAY = /\d{4}-\d{2}-\d{2}/g

/**
 * What the made-up workspaces answer a question with: their people under every name, each answer of their question sets
 * with the one it replaced, and every day their files date.
 */
export function workspaceAnswers(): string[] {
  return fs.readdirSync(WORKSPACES).flatMap((workspace) => {
    const read = (file: string): string => fs.readFileSync(path.join(WORKSPACES, workspace, file), "utf8")
    const { people } = PEOPLE_SCHEMA.parse(JSON.parse(read("workspace.json")))
    const answers = ANSWERS_SCHEMA.parse(JSON.parse(read("questions.json"))).flatMap(({ answer, previous }) => [answer, previous])
    const days = fs.readdirSync(path.join(WORKSPACES, workspace)).flatMap((file) => read(file).match(DAY) ?? [])
    const all = [...people.flatMap(({ name, aliases }) => [name, ...aliases]), ...answers.flatMap((answer) => answer ?? []), ...days]
    return [...new Set(all)]
  })
}

/** Whether a text holds a phrase as whole words, in any case. */
export function holds(text: string, phrase: string): boolean {
  const literal = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\p{N}])${literal}(?![\\p{L}\\p{N}])`, "iu").test(text)
}
