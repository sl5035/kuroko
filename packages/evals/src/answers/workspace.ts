import fs from "node:fs"
import path from "node:path"
import { PAYLOAD_SCHEMAS, sourceEventSchema, type EventKind } from "@kuroko/core/events"
import { z } from "zod"
import { readJson as readJsonText } from "./prompt"

/** A question as the answerer reads it: it takes no part of the gold answer, so nothing of that can reach a prompt. */
export interface Question {
  id: string
  kind: string
  question: string
  /** Whether the question is one of those a comparison is decided on, as its labels say; false where it has none. */
  primary: boolean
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
  z.looseObject({
    id: z.string().min(1),
    kind: z.string(),
    basis: z.string().nullable().optional(),
    question: z.string().min(1),
    labels: z.looseObject({ primary: z.boolean().optional() }).optional()
  })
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
    questions: questions.map(({ id, kind, question, labels }) => ({ id, kind, question, primary: labels?.primary === true }))
  }
}

/** A version of an object as an event of a workspace holds it, its payload of the shape of its kind. */
function versionSchema<K extends EventKind>(kind: K) {
  return z.looseObject({
    source: z.string(),
    objectId: z.string(),
    occurredAt: z.string(),
    op: z.literal("upsert"),
    kind: z.literal(kind),
    payload: PAYLOAD_SCHEMAS[kind]
  })
}

const VERSION_SCHEMA = z.discriminatedUnion("kind", [
  versionSchema("message"),
  versionSchema("issue"),
  versionSchema("pull_request"),
  versionSchema("comment"),
  versionSchema("document"),
  versionSchema("transcript_segment"),
  versionSchema("person")
])

/** A version of an object a workspace holds. */
export type WorkspaceVersion = z.output<typeof VERSION_SCHEMA>

/**
 * Every version of an object a workspace folder holds, as a core loads the folder: each file `<stream>.jsonl` in it a stream, in
 * the order of their names, and each line of one an event, in the order of the lines. A deletion holds no version and is passed
 * over. Throws on a line that is no event.
 */
export function readVersions(dir: string): WorkspaceVersion[] {
  const streams = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl") && !name.startsWith("."))
    .sort()
  return streams.flatMap((stream) =>
    fs
      .readFileSync(path.join(dir, stream), "utf8")
      .split("\n")
      .flatMap((line, index) => {
        if (line.trim() === "") return []
        const event = readJsonText(line, sourceEventSchema)
        if (event === undefined) throw new Error(`line ${index + 1} of ${stream} in ${dir} is no event`)
        return event.op === "upsert" ? [VERSION_SCHEMA.parse(event)] : []
      })
  )
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}
