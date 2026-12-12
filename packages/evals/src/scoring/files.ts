import fs from "node:fs"
import path from "node:path"
import { z } from "zod"

/** The versions of the answerer that a run compares, in the order a table lists them. */
export const VERSIONS = ["rag", "rag-recheck", "rag-history", "timeline", "timeline-nocheck", "timeline-nodates", "timeline-small"] as const
export type Version = (typeof VERSIONS)[number]

/** The groups a question falls into: a changed answer by where its truth is kept, and the three other kinds. */
export const GROUPS = ["changed-tracker", "changed-conversation", "history", "unchanged", "unanswerable"] as const
export type Group = (typeof GROUPS)[number]

/** What names one object of a source, as a question names its evidence and an answer what it rests on. */
export interface SourceObject {
  source: string
  objectId: string
}

/** A question of a workspace with its gold answer, as the scoring reads it. */
export interface Question {
  workspace: string
  id: string
  kind: "changed" | "history" | "unchanged" | "unanswerable"
  group: Group
  question: string
  /** The gold answer; null for a question the records do not answer. */
  answer: string | null
  /** For a changed question, the value the answer replaced. */
  previous: string | null
  /** For a changed question, every value held before `previous`, oldest first; none where the answer changed once. */
  earlier: string[]
  evidence: SourceObject[]
  /** What states only a replaced value: an answer that cites it and nothing of `evidence` cites what is outdated. */
  previousEvidence: SourceObject[]
  /** What the analysis slices the answers by, such as where the last change was told; none for a workspace written before them. */
  labels: Labels
}

/** A question's labels by name, each a plain value, or null where it does not apply to the question. */
export type Labels = Readonly<Record<string, string | number | boolean | null>>

export type Answer = z.infer<typeof ANSWER_SCHEMA>
export type Grade = z.infer<typeof GRADE_SCHEMA>
export type HandGrade = z.infer<typeof HAND_GRADE_SCHEMA>
/** An answer named by its workspace, its question and its version, as a list of answers drawn for grading by hand holds it. */
export type Drawn = z.infer<typeof DRAWN_SCHEMA>

const SOURCE_OBJECT_SCHEMA = z.object({ source: z.string(), objectId: z.string() })
const WORKSPACE_SCHEMA = z.object({ name: z.string().min(1) })
const QUESTIONS_SCHEMA = z.array(
  z.object({
    id: z.string().min(1),
    kind: z.enum(["changed", "history", "unchanged", "unanswerable"]),
    basis: z.enum(["tracker", "conversation"]).nullish(),
    question: z.string(),
    answer: z.string().nullable(),
    previous: z.string().nullable(),
    earlier: z.array(z.string()).default([]),
    evidence: z.array(SOURCE_OBJECT_SCHEMA),
    previousEvidence: z.array(SOURCE_OBJECT_SCHEMA),
    // Any name and any plain value: the labels are the generator's to choose, and the analysis slices by whatever it finds.
    labels: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).default({})
  })
)
const ANSWER_SCHEMA = z.object({
  workspace: z.string(),
  questionId: z.string(),
  version: z.enum(VERSIONS),
  model: z.string(),
  answer: z.string(),
  notRecorded: z.boolean(),
  citations: z.array(SOURCE_OBJECT_SCHEMA),
  retrievalMs: z.number().nonnegative(),
  ms: z.number().nonnegative(),
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  costUsd: z.number().nonnegative().nullable(),
  error: z.enum(["provider_error", "bad_reply"]).nullable()
})
const VERDICT_SCHEMA = z.enum(["correct", "incorrect"])
const DRAWN_SCHEMA = z.object({ workspace: z.string(), questionId: z.string(), version: z.enum(VERSIONS) })
const GRADED_SCHEMA = DRAWN_SCHEMA.extend({ verdict: VERDICT_SCHEMA })
const GRADE_SCHEMA = GRADED_SCHEMA.extend({ grader: z.string() })
const HAND_GRADE_SCHEMA = GRADED_SCHEMA
// The objects of a tracker: a question that rests on one has its truth in a field the fact timeline holds.
const TRACKER_OBJECT = /^(issue|pull_request):/

/** Reads the questions of a workspace folder, each with the workspace's name and its group. */
export function readQuestions(workspaceDir: string): Question[] {
  const { name } = WORKSPACE_SCHEMA.parse(readJson(path.join(workspaceDir, "workspace.json")))
  return QUESTIONS_SCHEMA.parse(readJson(path.join(workspaceDir, "questions.json"))).map(({ basis, ...question }) => {
    return { workspace: name, ...question, group: groupOf(question.kind, basis ?? basisOf(question.evidence)) }
  })
}

/** Reads an answers file: one answer a line, a later line for the same question and version taking the place of an earlier one. */
export function readAnswers(file: string): Answer[] {
  const answers = new Map<string, Answer>()
  for (const answer of readLines(file, ANSWER_SCHEMA)) answers.set(keyOf(answer), answer)
  return [...answers.values()]
}

/** Reads a file of an AI grader's verdicts; none when the file does not exist. */
export function readGrades(file: string): Grade[] {
  return fs.existsSync(file) ? readLines(file, GRADE_SCHEMA) : []
}

/** Reads a file of grades given by hand; none when the file does not exist. */
export function readHandGrades(file: string): HandGrade[] {
  return fs.existsSync(file) ? readLines(file, HAND_GRADE_SCHEMA) : []
}

/** Reads a list of answers drawn for grading by hand, in its order. */
export function readDrawn(file: string): Drawn[] {
  return readLines(file, DRAWN_SCHEMA)
}

/** The file that names what each question's search found, written beside an answers file as its answers are. */
export function evidenceFileOf(answersFile: string): string {
  return `${answersFile}.evidence.jsonl`
}

/** The file an AI grader's verdicts on an answers file are kept in. */
export function gradesFileOf(answersFile: string): string {
  return `${answersFile}.grades.jsonl`
}

/** The file the grades given by hand to an answers file are kept in. */
export function handFileOf(answersFile: string): string {
  return `${answersFile}.hand.jsonl`
}

/** What names one answer across the files: its workspace, its question and its version. */
export function keyOf({ workspace, questionId, version }: { workspace: string; questionId: string; version: string }): string {
  return JSON.stringify([workspace, questionId, version])
}

/** What names one question across the workspaces. */
export function questionKeyOf(workspace: string, questionId: string): string {
  return JSON.stringify([workspace, questionId])
}

/** The questions by what names them; throws when two workspaces of one name hold the same question. */
export function questionsByKey(questions: readonly Question[]): Map<string, Question> {
  const byKey = new Map<string, Question>()
  for (const question of questions) {
    const key = questionKeyOf(question.workspace, question.id)
    if (byKey.has(key)) throw new Error(`the question ${question.id} of the workspace ${question.workspace} was read twice`)
    byKey.set(key, question)
  }
  return byKey
}

function groupOf(kind: Question["kind"], basis: "tracker" | "conversation"): Group {
  if (kind !== "changed") return kind
  return basis === "tracker" ? "changed-tracker" : "changed-conversation"
}

/** Where the truth of an answer is kept when its question does not say: in the tracker when its evidence names a tracker's item. */
function basisOf(evidence: readonly SourceObject[]): "tracker" | "conversation" {
  return evidence.some(({ objectId }) => TRACKER_OBJECT.test(objectId)) ? "tracker" : "conversation"
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

/** The lines of a JSON-lines file that hold anything, each read against the schema; an error names the file and the line. */
export function readLines<T>(file: string, schema: z.ZodType<T>): T[] {
  const read: T[] = []
  for (const [index, line] of fs.readFileSync(file, "utf8").split("\n").entries()) {
    if (line.trim() === "") continue
    try {
      read.push(schema.parse(JSON.parse(line)))
    } catch (err) {
      throw new Error(`line ${index + 1} of ${file} is not what the file is to hold`, { cause: err })
    }
  }
  return read
}
