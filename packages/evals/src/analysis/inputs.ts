import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import { questionKeyOf, readLines, type Question, type SourceObject } from "../scoring/files"
import { STREAM_FILES } from "../workspaces/emit"

// What the analysis reads of a line of the evidence file: the objects of each excerpt a question's versions were shown.
const SHOWN_SCHEMA = z.looseObject({
  workspace: z.string(),
  questionId: z.string(),
  excerpts: z.array(z.looseObject({ source: z.string(), objectIds: z.array(z.string()) }))
})
// What the analysis reads of an event of a workspace's streams: the object it is of, and when it happened.
const EVENT_SCHEMA = z.looseObject({ source: z.string(), objectId: z.string(), occurredAt: z.iso.datetime({ offset: true }) })
const WORKSPACE_SCHEMA = z.looseObject({ name: z.string().min(1) })

/**
 * The objects of the excerpts each question's versions were shown, by what names the question. A question searched for again,
 * as in a run that went on after it stopped, is taken by its last line.
 */
export function readShown(evidenceFile: string): Map<string, SourceObject[]> {
  const shown = new Map<string, SourceObject[]>()
  for (const { workspace, questionId, excerpts } of readLines(evidenceFile, SHOWN_SCHEMA)) {
    const objects = excerpts.flatMap(({ source, objectIds }) => objectIds.map((objectId) => ({ source, objectId })))
    shown.set(questionKeyOf(workspace, questionId), objects)
  }
  return shown
}

/**
 * When each object of a workspace folder's event streams last changed, in milliseconds since the epoch, by what names the object
 * across the workspaces. A stream the folder does not hold has no events.
 */
export function readObjectTimes(workspaceDir: string): Map<string, number> {
  const { name } = WORKSPACE_SCHEMA.parse(JSON.parse(fs.readFileSync(path.join(workspaceDir, "workspace.json"), "utf8")))
  const times = new Map<string, number>()
  for (const file of Object.values(STREAM_FILES).map((stream) => path.join(workspaceDir, stream))) {
    if (!fs.existsSync(file)) continue
    for (const { source, objectId, occurredAt } of readLines(file, EVENT_SCHEMA)) {
      const key = objectKeyOf(name, { source, objectId })
      times.set(key, Math.max(times.get(key) ?? -Infinity, Date.parse(occurredAt)))
    }
  }
  return times
}

/** What names one object of one workspace. */
export function objectKeyOf(workspace: string, { source, objectId }: SourceObject): string {
  return JSON.stringify([workspace, source, objectId])
}

/**
 * Whether the newest statement of a question's gold answer was among the excerpts its versions were shown: the newest of its
 * evidence by when each object last changed, any of them where several share that moment. Null for a question with no evidence,
 * none of whose evidence has a time, or that no line of the evidence file names.
 */
export function newestShown(
  question: Pick<Question, "workspace" | "id" | "evidence">,
  shown: ReadonlyMap<string, readonly SourceObject[]>,
  times: ReadonlyMap<string, number>
): boolean | null {
  const excerpts = shown.get(questionKeyOf(question.workspace, question.id))
  const dated = question.evidence.flatMap((object) => {
    const time = times.get(objectKeyOf(question.workspace, object))
    return time === undefined ? [] : [{ object, time }]
  })
  if (excerpts === undefined || dated.length === 0) return null
  const newest = Math.max(...dated.map(({ time }) => time))
  return dated.some(
    ({ object, time }) =>
      time === newest && excerpts.some((excerpt) => excerpt.source === object.source && excerpt.objectId === object.objectId)
  )
}
