import path from "node:path"
import { type Client, METHODS, type MethodParams, type MethodResult, RpcError } from "@kuroko/protocol"
import { z } from "zod"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Files } from "../platform/files"
import { describeLine } from "./print"

export interface ReplayRequest {
  /** The recording: a file of JSON lines, each the words a client heard and when in the session it sent them. */
  file: string
  /** Sends every event at once instead of at its recorded time. */
  fast: boolean
  /** Keeps the meeting; without it the meeting is erased when the replay ends. */
  keep: boolean
}

export interface ReplaySeams {
  client: Client
  /** Times the events: each is sent once so much of the clock has passed as its recording says. */
  clock: Clock
  /** Opens the folder the recording lies in, as the platform's `files` does. */
  files(root: string): Files
  stdout: { write(text: string): unknown }
  /** Ends the wait for the recording's next event when it aborts: the replay then rejects with its reason. */
  signal?: AbortSignal
}

interface Recorded {
  atMs: number
  event: MethodParams<"session.transcriptEvent">
}

const MOMENT_SCHEMA = z.looseObject({ atMs: z.int().nonnegative() })
const MOST_TITLE_CHARACTERS = 200

/**
 * Plays a recorded session through a session that takes transcript events, printing each line as the core stores it.
 * Resolves to how the meeting ended; if anything fails on the way, the session ends with the connection its caller closes.
 */
export async function replay(
  request: ReplayRequest,
  { client, clock, files, stdout, signal }: ReplaySeams
): Promise<MethodResult<"session.finish">> {
  const recording = await readRecording(files, request.file)
  await client.subscribe(["session.transcript"])
  const title = path.basename(request.file, path.extname(request.file)).slice(0, MOST_TITLE_CHARACTERS)
  const { meetingId } = await client.call("session.start", { title, keep: request.keep, source: "transcript" })
  // Listened for only from here on: what another client's session said before this one began is not this replay's to print.
  client.on("session.transcript", (line) => {
    if (line.final && line.meetingId === meetingId) stdout.write(describeLine(line))
  })
  const began = clock.monotonic()
  let sent = 0
  try {
    for (const { atMs, event } of recording) {
      const wait = request.fast ? 0 : atMs - (clock.monotonic() - began)
      if (wait > 0) await clock.sleep(wait, signal)
      await client.call("session.transcriptEvent", event)
      sent += 1
    }
    return await client.call("session.finish", {})
  } catch (err) {
    if (!(err instanceof RpcError) || err.code !== "unavailable") throw err
    // Not let out as it is: a command that only lost its core is run again from its start, and these lines would be stored twice.
    const lost = `the connection to the core was lost after ${sent} of ${recording.length} events`
    throw new KurokoError(`${lost}, ${leftOf(meetingId, request.keep)}`, { cause: err })
  }
}

/** What became of the meeting of a replay that lost its core, and what to do about it. */
function leftOf(meetingId: string, kept: boolean): string {
  if (!kept) return "and the meeting, which was not to be kept, is erased: replay the recording again"
  const erase = `erase it with \`kuroko meetings delete ${meetingId}\` before you replay the recording again`
  return `and meeting ${meetingId} holds the lines stored until then: ${erase}`
}

/** Reads a recording, or throws for a path that is no file and for a line that is no event, named by its number alone. */
async function readRecording(files: (root: string) => Files, file: string): Promise<Recorded[]> {
  const folder = files(path.dirname(file))
  const name = path.basename(file)
  const found = await folder.stat(name)
  if (found === null || found.isDirectory) throw new KurokoError("replay was given a path that is no file")
  const recording: Recorded[] = []
  for (const [index, line] of (await folder.readText(name)).split("\n").entries()) {
    if (line.trim() === "") continue
    const recorded = recordedEvent(line)
    // The line is not repeated: a recording holds what was said in a meeting.
    if (recorded === undefined) throw new KurokoError(`line ${index + 1} of the recording is not an event of a recorded session`)
    recording.push(recorded)
  }
  return recording
}

function recordedEvent(line: string): Recorded | undefined {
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
