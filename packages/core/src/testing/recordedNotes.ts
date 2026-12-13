import { CassetteError, readCassetteLine, requestKey } from "../models/cassette"
import type { LlmEvent, LlmRequest } from "../models/types"
import { UnscriptedCallError, type ReplyStep } from "./scriptedLlm"

/**
 * Answers readings for search from a recording a core's cassette kept, for a scripted provider's `noteReplyAlways`: a request takes
 * the next unused reply recorded for the same request, and fails when none is left. Throws for a line that is no reply a reading got.
 */
export function recordedNotes(lines: Iterable<string>): (request: LlmRequest) => ReplyStep[] {
  const replies = new Map<string, ReplyStep[][]>()
  let lineNumber = 0
  for (const text of lines) {
    lineNumber += 1
    if (text.trim() === "") continue
    const line = readCassetteLine(text, lineNumber)
    const noReply = new CassetteError(`line ${lineNumber} of the recording is no reply a reading for search got`)
    if (line.kind !== "stream" || line.failure !== undefined) throw noReply
    const steps = line.events.map((event) => stepOf(event, noReply))
    const kept = replies.get(line.key)
    if (kept === undefined) replies.set(line.key, [steps])
    else kept.push(steps)
  }
  return (request) => {
    const key = requestKey(request)
    // The key and the model are all that is said of the request: the rest of it is an excerpt.
    const missing = new UnscriptedCallError(`the recording has no unused reply for the request ${key} to the model ${request.model}`)
    return replies.get(key)?.shift() ?? [{ fail: missing }]
  }
}

/** A recorded event as the step that plays it again; a reading asks for no tool, so a call is no reply of one. */
function stepOf(event: LlmEvent, noReply: CassetteError): ReplyStep {
  if (event.type === "tool_call") throw noReply
  if (event.type === "text") return event.text
  return { end: event.usage === null ? { uncounted: true, stop: event.stop } : { ...event.usage, stop: event.stop } }
}
