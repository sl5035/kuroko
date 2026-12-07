import fs from "node:fs"
import { type Connector, type Cursor, cursorSchema, type SourceEvent } from "../../connectors/contract"
import { failureCode, isoTime } from "../../ingest/encoding"
import type { RecordedExchange } from "../recordedHttp"
import { recordedSourceFileSchema, recordedSourcePath } from "../recordedSource"
import { type AskedSource, openSession, type RecorderSeams } from "./session"
import { operationOf, readShape, type RecordedShape, shapeDifferences, shapeOf } from "./shape"
import type { Tape } from "./tape"
import { RECORDED } from "./write"

/** What a probe of a source is made with. */
export interface ProbeRequest extends AskedSource {
  /** A moment the counts are also given after, such as the one between a scenario's two groups of changes. */
  during?: string
  /** The folder the source's recordings lie under, in place of the repository's: what the source says is held against them. */
  root?: string
}

/** A connector on a tape of its own: what the check, and each read of every stream, asks the source through. */
interface Asking {
  tape: Tape
  connector: Connector
}

/** What one read of a stream came to. */
interface StreamRead {
  batches: number
  events: SourceEvent[]
  failures: number
  /** The cursor of the last batch, as the store would hand it back; undefined where the read yielded no batch. */
  cursor?: Cursor
  /** The latest moment a batch asked that the stream is not read again before. */
  pausedUntil?: string
  /** The code of what ended the read, where it did not end well. */
  endedAs?: string
}

// How often each stream is read: once from no cursor, then twice from the cursor of the read before, as two polls are.
const READS = 3
// The kept headers whose value is not printed: each is an address or a mark of what was said, and tells nothing of a limit.
const UNPRINTED: ReadonlySet<string> = new Set(["content-type", "date", "etag", "last-modified", "link", "location"])
// The file a source's responses are written in by hand, before anything of it is recorded.
const WRITTEN = "written"

/**
 * Asks a source as the connector asks it and says what came back as counts, statuses and the values of the headers that
 * tell of a limit: nothing a source's objects hold, and nothing is written. Resolves to whether every read ended well.
 */
export async function probe(request: ProbeRequest, seams: RecorderSeams): Promise<boolean> {
  const session = openSession(request, seams)
  const at = isoTime(seams.clock.now())
  const platform = session.standingAt(at)
  // Nothing calls a read of the probe's own off.
  const uncalled = new AbortController().signal
  const heard: RecordedExchange[] = []
  // A tape of its own for the check and for each read of the streams, which keeps any status: the source itself answers
  // every request, as it answers a poll.
  const asking = (): Asking => {
    const tape = session.tape(() => true)
    return { tape, connector: session.connector(tape, platform, { sync: "aside", check: "aside" }, "kept") }
  }
  // Says the requests a tape took from `from` on, and keeps them for the shape.
  const sayRequests = (tape: Tape, from = 0): void => {
    for (const exchange of tape.of("aside").slice(from)) {
      heard.push(exchange)
      seams.say(`  ${requestLine(exchange)}`)
    }
  }
  // Reads every stream three times, each from the cursor the read before left it, and resolves to whether every read ended well.
  const readStreams = async (): Promise<boolean> => {
    const cursors = new Map<string, Cursor>()
    // A stream whose connector asked for a pause is not read again: its next read would only be asked to wait.
    const paused = new Set<string>()
    for (let read = 1; read <= READS; read++) {
      const poll = asking()
      for (const stream of await poll.connector.streams()) {
        if (paused.has(stream)) continue
        const cursor = cursors.get(stream) ?? null
        const taken = poll.tape.of("aside").length
        const came = await readOf(poll, stream, cursor, at, uncalled)
        seams.say(readLine(read, stream, cursor, came))
        for (const line of countLines(came.events, request.during)) seams.say(`  ${line}`)
        sayRequests(poll.tape, taken)
        // A source that has refused is not asked again: the first read that ends in an error is the last.
        if (came.endedAs !== undefined) return false
        if (came.cursor !== undefined) cursors.set(stream, came.cursor)
        if (came.pausedUntil !== undefined) paused.add(stream)
      }
    }
    return true
  }

  seams.say(`probe of ${request.source} at ${at}`)
  const first = asking()
  const check = await checkOf(first, uncalled)
  for (const line of check.lines) seams.say(line)
  sayRequests(first.tape)
  if (!check.passed) seams.say("no stream is read: the check did not pass")
  const well = check.passed && (await readStreams())
  for (const line of shapeLines(knownShape(first.connector.source, request.root), shapeOf({ exchanges: heard }))) seams.say(line)
  return well
}

/**
 * A request in one line: its method, its host and path, the name of the query its body names, its status, and each kept header
 * that tells of a limit with its value. Nothing of a body is in it, and nothing an address holds behind its path.
 */
export function requestLine({ request, response }: RecordedExchange): string {
  const { host, pathname } = new URL(request.url)
  const query = operationOf(request)
  const limits = Object.entries(response.headers ?? {}).filter(([name]) => !UNPRINTED.has(name))
  const facts = [request.method, `${host}${pathname}`, ...(query === undefined ? [] : [query]), response.status]
  return [...facts, ...limits.map(([name, value]) => `${name}=${value}`)].join(" ")
}

/**
 * What the check of the credential came to, in lines that name nobody: the problem it found or that it passed, whether it says
 * who the credential acts as, and each container it offers by its id and its visibility. A check that throws is said by its code.
 */
async function checkOf({ tape, connector }: Asking, signal: AbortSignal): Promise<{ lines: string[]; passed: boolean }> {
  try {
    const { problem, identity, missing, containers } = await connector.check(signal)
    // What the recorder itself refused is no answer of the source, whatever the connector made of the refusal.
    if (tape.stopped !== undefined) throw tape.stopped
    const named = identity === null ? "no identity named" : "identity named"
    return {
      lines: [
        `check: ${problem ?? "passed"}; ${named}; ${missing.length} permissions missing; ${containers.length} containers offered`,
        ...containers.map(({ id, visibility }) => `  container ${id} ${visibility}`)
      ],
      passed: problem === null
    }
  } catch (err) {
    // An error's own words can quote what the source said: its code is all that is repeated.
    return { lines: [`check, ended as ${failureCode(err)}`], passed: false }
  }
}

/** Reads one stream from a cursor to a window that ends at `end`, and counts what came, also of a read that did not end well. */
async function readOf(
  { tape, connector }: Asking,
  stream: string,
  cursor: Cursor | null,
  end: string,
  signal: AbortSignal
): Promise<StreamRead> {
  const read: StreamRead = { batches: 0, events: [], failures: 0 }
  try {
    for await (const batch of connector.sync(stream, cursor, { end }, signal)) {
      read.batches += 1
      read.failures += batch.failures.length
      for (const event of batch.events) read.events.push(event)
      // As the store hands a cursor back: written as JSON and read again.
      read.cursor = cursorSchema.parse(JSON.parse(JSON.stringify(batch.cursor)))
      const { resumeAt } = batch
      // A pause is the connector's own pace and no failure: the read goes on to its end, and is counted whole.
      if (resumeAt !== undefined && (read.pausedUntil === undefined || resumeAt > read.pausedUntil)) read.pausedUntil = resumeAt
    }
    // What the recorder itself refused is no answer of the source, whatever the connector made of the refusal.
    if (tape.stopped !== undefined) throw tape.stopped
  } catch (err) {
    // An error's own words can quote what the source said: its code is all that is repeated.
    read.endedAs = failureCode(err)
  }
  return read
}

/** The line of one read of a stream: where it went on from, how many batches, events and failures it came to, a pause, and how it ended. */
function readLine(read: number, stream: string, cursor: Cursor | null, came: StreamRead): string {
  const from = cursor === null ? "no cursor" : `the cursor of read ${read - 1}`
  const counted = `${came.batches} batches, ${came.events.length} events, ${came.failures} failures`
  const paused = came.pausedUntil === undefined ? "" : `, paused until ${came.pausedUntil}`
  const ended = came.endedAs === undefined ? "" : `, ended as ${came.endedAs}`
  return `read ${read} of ${stream}, from ${from}: ${counted}${paused}${ended}`
}

/** A line for each kind of event and what it does to its object, sorted: how many there are, and how many happened after `during`. */
function countLines(events: readonly SourceEvent[], during: string | undefined): string[] {
  const counts = new Map<string, { all: number; later: number }>()
  for (const { kind, op, occurredAt } of events) {
    const count = counts.get(`${kind} ${op}`) ?? { all: 0, later: 0 }
    counts.set(`${kind} ${op}`, { all: count.all + 1, later: count.later + (during !== undefined && occurredAt > during ? 1 : 0) })
  }
  return [...counts]
    .sort(([first], [second]) => (first < second ? -1 : 1))
    .map(([group, { all, later }]) => `${group}: ${all}${during === undefined ? "" : `, ${later} after ${during}`}`)
}

/** The shape to hold a source's answers against: the one beside its recording, else that of the file written for it. */
function knownShape(source: string, root: string | undefined): { name: string; shape: RecordedShape } | undefined {
  const recorded = readShape(recordedSourcePath(source, RECORDED, root))
  if (recorded !== undefined) return { name: `${source}/${RECORDED}`, shape: recorded }
  const file = recordedSourcePath(source, WRITTEN, root)
  // A file that cannot be read as a recorded source's is none: a text that is no JSON is undefined, which fits no format.
  const written = fs.existsSync(file) ? recordedSourceFileSchema.safeParse(jsonOf(fs.readFileSync(file, "utf8"))).data : undefined
  return written === undefined ? undefined : { name: `${source}/${WRITTEN}`, shape: shapeOf(written) }
}

/**
 * What everything the source said shows against a shape that is known of it, among the kinds of request both hold: how many
 * paths are gone, of another type and new, and a line for each. Nothing is written: whoever reads it records the source again.
 */
function shapeLines(known: { name: string; shape: RecordedShape } | undefined, seen: RecordedShape): string[] {
  if (known === undefined) return ["shape: no recorded source to hold it against"]
  const { gone, retyped, added } = shapeDifferences(known.shape, seen)
  return [
    `shape, against ${known.name}: ${gone.length} paths gone, ${retyped.length} of another type, ${added.length} new`,
    ...gone.map((where) => `  gone: ${where}`),
    ...retyped.map((where) => `  another type: ${where}`),
    ...added.map((where) => `  new: ${where}`)
  ]
}

/** A text as the JSON it is, or undefined for a text that is none. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text, which here is what a source said: it is dropped.
    return undefined
  }
}
