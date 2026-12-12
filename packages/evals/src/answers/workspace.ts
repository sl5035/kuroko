import fs from "node:fs"
import path from "node:path"
import { z } from "zod"

/** A question as the answerer reads it: it takes no part of the gold answer, so nothing of that can reach a prompt. */
export interface Question {
  id: string
  kind: string
  question: string
}

export interface Workspace {
  dir: string
  name: string
  /** The workspace's last day, as YYYY-MM-DD: the day its questions are asked on. */
  today: string
  questions: Question[]
}

const WORKSPACE_SCHEMA = z.looseObject({ name: z.string().min(1), end: z.iso.datetime() })
// Any text is a kind and a basis: both are for the scorer, and a workspace written before either was added is read all the same.
const QUESTIONS_SCHEMA = z.array(
  z.looseObject({ id: z.string().min(1), kind: z.string(), basis: z.string().nullable().optional(), question: z.string().min(1) })
)
const DAY_LENGTH = "YYYY-MM-DD".length

/** Reads what the answerer needs of a workspace folder: its name, its last day and its questions. */
export function readWorkspace(dir: string): Workspace {
  const absolute = path.resolve(dir)
  const { name, end } = WORKSPACE_SCHEMA.parse(readJson(path.join(absolute, "workspace.json")))
  const questions = QUESTIONS_SCHEMA.parse(readJson(path.join(absolute, "questions.json")))
  return {
    dir: absolute,
    name,
    today: end.slice(0, DAY_LENGTH),
    questions: questions.map(({ id, kind, question }) => ({ id, kind, question }))
  }
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}
