import type { PayloadOf } from "@kuroko/core/events"
import type { Citation } from "./line"
import { harmless, wrapped, type Shown } from "./prompt"
import type { WorkspaceVersion } from "./workspace"

/** One entry of the workspace as read-all is shown it: when it happened, what it says, and the object it is of. */
interface Entry {
  at: string
  text: string
  cited: Citation
}

type ItemPayload = PayloadOf<"issue" | "pull_request">

// As long as the core's title of a thread, which quotes the message that opened it.
const THREAD_TITLE_CHARS = 80

/**
 * Everything a workspace's people wrote and said, oldest first, each entry labelled W1, W2 and so on and dated to the minute:
 * every message with its channel, its thread and its author; every line of a meeting with the meeting and its speaker; each
 * document's first version whole, then each later save as the lines it removed and added; each item's making, and every change
 * of its fields its tracker recorded, on the change's own time. A person and a save that changed no line are no entry.
 */
export function showWorkspace(versions: readonly WorkspaceVersion[]): Shown {
  // What each message first said, by its id: a reply names its thread by the message that opened it, which came before it.
  const opened = new Map<string, string>()
  const before = new Map<string, WorkspaceVersion>()
  const entries = versions
    .toSorted((one, other) => compare(one.occurredAt, other.occurredAt))
    .flatMap((event) => {
      const key = JSON.stringify([event.source, event.objectId])
      const previous = before.get(key)
      before.set(key, event)
      if (event.kind === "message" && !opened.has(event.objectId)) opened.set(event.objectId, event.payload.text)
      return entriesOf(event, previous, opened)
    })
  const cited = new Map<string, Citation[]>()
  const pieces = entries
    .toSorted((one, other) => compare(one.at, other.at))
    .map((entry, index) => {
      const label = `W${index + 1}`
      cited.set(label, [entry.cited])
      return `[${label}] ${minuteOf(entry.at)} | ${harmless(entry.text)}`
    })
  return { block: wrapped(pieces), cited }
}

/** The entries one version of an object makes, given the version before it, if any, and the text of each message by its id. */
function entriesOf(event: WorkspaceVersion, previous: WorkspaceVersion | undefined, opened: ReadonlyMap<string, string>): Entry[] {
  const cited = { source: event.source, objectId: event.objectId }
  const at = event.occurredAt
  switch (event.kind) {
    case "person":
      return []
    case "message": {
      const { containerId, containerName, parentId, authorName, text } = event.payload
      const root = parentId === null ? undefined : opened.get(parentId)
      const thread = parentId === null ? "" : root === undefined ? ", reply in a thread" : `, reply in the thread "${titleOf(root)}"`
      return [{ at, cited, text: `${event.source} #${containerName ?? containerId}${thread} | ${authorName ?? "Someone"}: ${text}` }]
    }
    case "comment":
      return [{ at, cited, text: `${event.source} comment | ${event.payload.authorName ?? "Someone"}: ${event.payload.text}` }]
    case "transcript_segment": {
      const { meetingTitle, authorName, channel, text } = event.payload
      // Where nobody was named, the channel is the speaker: the microphone is the user, system audio is everyone else.
      const speaker = authorName ?? (channel === "microphone" ? "You" : "Them")
      return [{ at, cited, text: `meeting "${meetingTitle ?? "Meeting"}" | ${speaker}: ${text}` }]
    }
    case "document": {
      const where = `${event.source} document "${event.payload.title}"`
      const text = documentText(event.payload)
      if (previous?.kind !== "document")
        return [{ at, cited, text: `${where} | first version, by ${event.payload.authorName ?? "someone"}\n${text.trim()}` }]
      const saved = savedLines(documentText(previous.payload), text)
      return saved.length === 0 ? [] : [{ at, cited, text: [`${where} | saved`, ...saved].join("\n") }]
    }
    case "issue":
    case "pull_request": {
      const where = `${event.source} ${event.kind.replace("_", " ")} ${event.payload.key} "${event.payload.title}"`
      const made =
        previous === undefined
          ? [
              {
                at,
                cited,
                text: [`${where} | created by ${event.payload.authorName ?? "someone"}`, ...itemLines(event.payload)].join("\n")
              }
            ]
          : []
      const seen = new Set(previous?.kind === "issue" || previous?.kind === "pull_request" ? previous.payload.changes.map(changeKey) : [])
      const changes = event.payload.changes.filter((change) => !seen.has(changeKey(change)))
      return [...made, ...changes.map((change) => ({ at: change.at, cited, text: `${where} | ${changeLine(change)}` }))]
    }
  }
}

/** The lines a save removed, in the order they stood, then those it added; two lines are one where only their blanks differ. */
function savedLines(before: string, after: string): string[] {
  const [old, now] = [linesOf(before), linesOf(after)]
  return [...missingFrom(old, now).map((line) => `removed: ${line}`), ...missingFrom(now, old).map((line) => `added: ${line}`)]
}

/** The lines of `lines` that `other` does not hold, a line held twice counted twice. */
function missingFrom(lines: readonly string[], other: readonly string[]): string[] {
  const left = new Map<string, number>()
  for (const line of other) left.set(line, (left.get(line) ?? 0) + 1)
  return lines.filter((line) => {
    const count = left.get(line) ?? 0
    left.set(line, count - 1)
    return count === 0
  })
}

function linesOf(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "")
}

/** A document as the core cuts it: what it says, and one line of its fields when it has any. */
function documentText(document: PayloadOf<"document">): string {
  return [document.text, fieldsLine(document.fields ?? {})].filter((line) => line !== "").join("\n")
}

function itemLines(item: ItemPayload): string[] {
  return [item.text.trim(), fieldsLine(item.fields)].filter((line) => line !== "")
}

/** Fields as one line, each by its readable name, as the core writes an item's: "Status: Todo · Due date: 2026-11-14". */
function fieldsLine(fields: ItemPayload["fields"]): string {
  return Object.entries(fields)
    .map(
      ([name, value]) =>
        `${readable(name)}: ${value === null ? "none" : typeof value === "boolean" ? (value ? "yes" : "no") : String(value)}`
    )
    .join(" · ")
}

/** A change as the core writes it under an item's "History:", without the day: "due date 2026-09-04 → 2026-09-11". */
function changeLine({ field, from, to }: ItemPayload["changes"][number]): string {
  return `${readable(field).toLowerCase()} ${from ?? "none"} → ${to ?? "none"}`
}

function changeKey({ field, from, to, at }: ItemPayload["changes"][number]): string {
  return JSON.stringify([field, from, to, at])
}

/** "status" as "Status", "dueDate" and "due_date" as "Due date". */
function readable(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase()
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

function titleOf(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, THREAD_TITLE_CHARS).trimEnd()
}

/** "2026-10-10T09:15:00.000Z" as "2026-10-10 09:15". */
function minuteOf(time: string): string {
  return `${time.slice(0, "YYYY-MM-DD".length)} ${time.slice("YYYY-MM-DDT".length, "YYYY-MM-DDTHH:MM".length)}`
}

function compare(one: string, other: string): number {
  return one < other ? -1 : one > other ? 1 : 0
}
