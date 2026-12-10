import fs from "node:fs"
import path from "node:path"
import { METHODS, type MethodParams } from "@kuroko/protocol"
import { z } from "zod"

/** A turn of the other side as the labelled meeting's labels say it is: the core's tests of the meeting read the same format. */
export const MEETING_LABEL_SCHEMA = z.strictObject({
  /** The `endMs` of the system channel's turn end it labels: unique in the recording. */
  turnEndMs: z.int().nonnegative(),
  label: z.enum(["answerable", "unanswerable", "not_an_ask", "unfinished"]),
  /** For an ask: the id of the sample workspace's question it asks. */
  question: z.string().min(1).optional(),
  kind: z.enum(["owner", "status", "date", "decision", "location", "quantity", "other"]).optional()
})
export type MeetingLabel = z.infer<typeof MEETING_LABEL_SCHEMA>

const SESSIONS_DIR = path.resolve(import.meta.dirname, "../../../../fixtures/sessions")

/** The labelled meeting and its labels: fixtures/sessions/migration-standup.jsonl and .labels.json at the repository's root. */
export const MEETING_FILE = path.join(SESSIONS_DIR, "migration-standup.jsonl")
export const LABELS_FILE = path.join(SESSIONS_DIR, "migration-standup.labels.json")

/** A recorded event of a session as `kuroko replay` takes it, with the time it is sent at. */
export interface RecordedEvent {
  atMs: number
  event: MethodParams<"session.transcriptEvent">
}

const MOMENT_SCHEMA = z.looseObject({ atMs: z.int().nonnegative() })
const LABELS_SCHEMA = z.array(MEETING_LABEL_SCHEMA)

/** Reads a recording, or throws for a line that is no event, named by its number alone. */
export function readRecordedMeeting(file: string): RecordedEvent[] {
  const events: RecordedEvent[] = []
  for (const [index, line] of fs.readFileSync(file, "utf8").split("\n").entries()) {
    if (line.trim() === "") continue
    const recorded = recordedEvent(line)
    // The line is not repeated: a recording holds what was said in a meeting.
    if (recorded === undefined) throw new Error(`line ${index + 1} of ${path.basename(file)} is not an event of a recorded session`)
    events.push(recorded)
  }
  return events
}

/** Reads the labels, and throws unless there is one for each turn end of the system channel, in order, and no other. */
export function readMeetingLabels(file: string, events: readonly RecordedEvent[]): MeetingLabel[] {
  const name = path.basename(file)
  const labels = LABELS_SCHEMA.parse(JSON.parse(fs.readFileSync(file, "utf8")))
  const turnEnds = events.flatMap(({ event }) => (event.kind === "turnEnd" && event.channel === "system" ? [event.endMs] : []))
  const repeated = turnEnds.find((endMs, index) => turnEnds.indexOf(endMs) !== index)
  if (repeated !== undefined) throw new Error(`two turns of the other side end at ${repeated} ms, so no label can tell them apart`)
  const labelled = labels.map(({ turnEndMs }) => turnEndMs)
  for (const [index, turnEndMs] of labelled.entries()) {
    if (!turnEnds.includes(turnEndMs)) {
      throw new Error(`label ${index + 1} of ${name} is of ${turnEndMs} ms, where no turn of the other side ends`)
    }
    const first = labelled.indexOf(turnEndMs)
    if (first !== index) {
      throw new Error(`labels ${first + 1} and ${index + 1} of ${name} are both of the turn that ends at ${turnEndMs} ms`)
    }
  }
  const unlabelled = turnEnds.find((endMs) => !labelled.includes(endMs))
  if (unlabelled !== undefined) throw new Error(`the turn of the other side that ends at ${unlabelled} ms has no label in ${name}`)
  for (const [index, turnEndMs] of labelled.entries()) {
    if (turnEnds[index] !== turnEndMs) {
      throw new Error(`label ${index + 1} of ${name} is of the turn that ends at ${turnEndMs} ms, out of the turns' order`)
    }
  }
  return labels
}

function recordedEvent(line: string): RecordedEvent | undefined {
  const moment = MOMENT_SCHEMA.safeParse(parseJson(line))
  if (!moment.success) return undefined
  const { atMs, ...said } = moment.data
  const event = METHODS["session.transcriptEvent"].params.safeParse(said)
  return event.success ? { atMs, event: event.data } : undefined
}

/** The line as JSON, or undefined, which no JSON text gives, for a line that is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the line, so it is dropped: the line is reported by its number.
    return undefined
  }
}
