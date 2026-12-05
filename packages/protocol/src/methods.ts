import * as z from "zod"
import { EVENT_NAME_SCHEMA } from "./events"
import { SECRET_NAMES, SECRET_VALUE_SCHEMA } from "./secrets"
import { MEETING_CHANNEL_SCHEMA, MEETING_MS_SCHEMA, SESSION_MS_SCHEMA, SESSION_STATE_SCHEMA } from "./session"
import { SETTING_CHANGES_SCHEMA, SETTINGS_SCHEMA, STT_PROVIDER_NAME_SCHEMA, WINDOW_SETTING_CHANGES_SCHEMA } from "./settings"

export interface MethodDefinition {
  params: z.ZodType
  result: z.ZodType
  /** Whether an interface window may call the method through the shell. */
  window: boolean
  /** Whether the method is for development only: a core serves it only when it was started to, and otherwise does not know it. */
  dev: boolean
}

const NOTHING_SCHEMA = z.strictObject({})
const TOPICS_SCHEMA = z.strictObject({ topics: z.array(EVENT_NAME_SCHEMA) })
const COUNT_SCHEMA = z.int().nonnegative()
/** UTC time in the fixed form YYYY-MM-DDTHH:MM:SS.sssZ, which plain string comparison orders. */
const TIME_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
/** Who can see a piece of text at its source, so the user knows what is safe to read aloud. */
const VISIBILITY_SCHEMA = z.enum(["public", "private", "dm"])
const SECRET_NAME_SCHEMA = z.enum(SECRET_NAMES)
/** Every setting as it stands: the stored value, or the default of a setting that was never changed. */
const ALL_SETTINGS_SCHEMA = z.strictObject({ settings: SETTINGS_SCHEMA })

const SEARCH_HIT_SCHEMA = z.strictObject({
  chunkId: z.string(),
  source: z.string(),
  // What the text is a piece of: a thread, a stretch of a channel, an issue, a document, a stretch of a meeting.
  unitKind: z.string(),
  title: z.string(),
  // A stretch of the text around what matched, on one line.
  snippet: z.string(),
  url: z.string().nullable(),
  ts: TIME_SCHEMA,
  visibility: VISIBILITY_SCHEMA,
  // How well the text matches; greater is better. A hit found by a key it names comes first whatever its score.
  score: z.number(),
  // The kinds of search that found the hit.
  legs: z.array(z.enum(["keyword"]))
})

const SPAN_SCHEMA = z.strictObject({
  objectId: z.string(),
  // The object's part of the text is `text.slice(start, end)`.
  start: COUNT_SCHEMA,
  end: COUNT_SCHEMA,
  // Whether the object still says this: false once a newer version of it has arrived, or it is gone.
  current: z.boolean()
})

const ACCOUNT_SCHEMA = z.strictObject({
  accountId: z.string(),
  source: z.string(),
  label: z.string(),
  status: z.enum(["connected", "paused", "error"]),
  // `lastError` is a short code, never a message.
  streams: z.array(z.strictObject({ stream: z.string(), lastOkAt: TIME_SCHEMA.nullable(), lastError: z.string().nullable() })),
  events: COUNT_SCHEMA,
  chunks: COUNT_SCHEMA,
  failures: COUNT_SCHEMA
})

const MEETING_ID_SCHEMA = z.string().min(1).max(100)

const MEETING_SCHEMA = z.strictObject({
  meetingId: z.string(),
  title: z.string().nullable(),
  startedAt: TIME_SCHEMA,
  // When the meeting was finished; null while it runs, and for one that was interrupted.
  endedAt: TIME_SCHEMA.nullable(),
  status: z.enum(["live", "paused", "finished", "interrupted"]),
  // False for a meeting that is used live and erased when it ends: only a running one can be listed.
  keep: z.boolean(),
  // How many lines the meeting holds, echoes included.
  lines: COUNT_SCHEMA
})

const MEETING_LINE_SCHEMA = z.strictObject({
  // The line's number in its meeting, from 1. The numbers follow the order the lines were said in, and one can stay unused.
  seq: z.int().positive(),
  channel: MEETING_CHANNEL_SCHEMA,
  startMs: MEETING_MS_SCHEMA,
  endMs: MEETING_MS_SCHEMA,
  text: z.string(),
  // Whether the microphone only picked up the other side's voice from the speakers; such a line is kept out of search.
  echo: z.boolean()
})

// Words a client heard itself, each channel's in the order they were said: a line that ends no later than its channel's
// last finished one is dropped as heard before. The end of a turn says when in `endMs`, and its text is not read.
// The times count from the start of the session, which for a meeting that is carried on is not the start of the meeting.
const TRANSCRIPT_EVENT_SCHEMA = z
  .strictObject({
    kind: z.enum(["partial", "final", "turnEnd"]),
    channel: MEETING_CHANNEL_SCHEMA,
    text: z.string().max(10_000),
    startMs: SESSION_MS_SCHEMA,
    endMs: SESSION_MS_SCHEMA
  })
  .refine(({ startMs, endMs }) => endMs >= startMs, { path: ["endMs"] })

/** Every method the core serves. A method with no parameters takes an empty object, and no object accepts an unknown key. */
export const METHODS = {
  hello: {
    params: z.strictObject({ client: z.string().min(1), protocolVersion: z.int() }),
    result: z.strictObject({
      protocolVersion: z.int(),
      coreVersion: z.string(),
      capabilities: z.array(z.string()),
      // The id of the core's process, which tells a client which core it has reached.
      pid: z.int().positive()
    }),
    window: false,
    dev: false
  },
  health: {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      status: z.enum(["ok", "degraded"]),
      coreVersion: z.string(),
      uptimeMs: z.number(),
      schemaVersion: z.int(),
      vectorSearch: z.boolean(),
      eventLoopDelayMs: z.strictObject({ p50: z.number(), p99: z.number() }),
      // The background work that waits, is being done, and has failed for good.
      jobs: z.strictObject({ pending: COUNT_SCHEMA, running: COUNT_SCHEMA, failed: COUNT_SCHEMA }),
      // The speech-to-text provider a session started now would use; null while none is set up with a key.
      sttProvider: STT_PROVIDER_NAME_SCHEMA.nullable(),
      // Where the meeting session stands; idle while no meeting is running.
      session: SESSION_STATE_SCHEMA
    }),
    window: true,
    dev: false
  },
  shutdown: { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  // Both answer with every topic the connection is subscribed to once the change is made.
  "events.subscribe": { params: TOPICS_SCHEMA, result: TOPICS_SCHEMA, window: false, dev: false },
  "events.unsubscribe": { params: TOPICS_SCHEMA, result: TOPICS_SCHEMA, window: false, dev: false },
  // Hands the core a key, or has it forget one when the value is null. A key comes from the shell or the command line,
  // never from a window, and no method answers with one.
  "secrets.set": {
    params: z.strictObject({ name: SECRET_NAME_SCHEMA, value: SECRET_VALUE_SCHEMA.nullable() }),
    result: NOTHING_SCHEMA,
    window: false,
    dev: false
  },
  // Says of every name a key can have whether the core holds one under it, in the order of the names.
  "secrets.status": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({ secrets: z.array(z.strictObject({ name: SECRET_NAME_SCHEMA, set: z.boolean() })) }),
    window: true,
    dev: false
  },
  "settings.get": { params: NOTHING_SCHEMA, result: ALL_SETTINGS_SCHEMA, window: true, dev: false },
  // Changes settings a window may change, and refuses any other key. Like settings.set it stores all of its changes or
  // none, and answers with every setting as it then stands.
  "settings.update": {
    params: z.strictObject({ changes: WINDOW_SETTING_CHANGES_SCHEMA }),
    result: ALL_SETTINGS_SCHEMA,
    window: true,
    dev: false
  },
  // Changes any of the settings, for the shell and the command line.
  "settings.set": {
    params: z.strictObject({ changes: SETTING_CHANGES_SCHEMA }),
    result: ALL_SETTINGS_SCHEMA,
    window: false,
    dev: false
  },
  "search.query": {
    params: z.strictObject({
      query: z.string().min(1).max(500),
      limit: z.int().min(1).max(50).default(10),
      // Only these sources; every source when omitted.
      sources: z.array(z.string().min(1)).optional(),
      // Only text dated then or later.
      since: TIME_SCHEMA.optional(),
      // Only text dated then or earlier.
      until: TIME_SCHEMA.optional()
    }),
    // Until vectors exist every hit comes from keyword search alone, and the result says so.
    result: z.strictObject({ hits: z.array(SEARCH_HIT_SCHEMA), vectorSearch: z.enum(["off"]) }),
    window: true,
    dev: false
  },
  // Answers `not_found` for an id no hit carries any more.
  "search.open": {
    params: z.strictObject({ chunkId: z.string().min(1) }),
    result: z.strictObject({
      text: z.string(),
      title: z.string(),
      url: z.string().nullable(),
      source: z.string(),
      ts: TIME_SCHEMA,
      visibility: VISIBILITY_SCHEMA,
      spans: z.array(SPAN_SCHEMA)
    }),
    window: true,
    dev: false
  },
  "sources.list": { params: NOTHING_SCHEMA, result: z.strictObject({ accounts: z.array(ACCOUNT_SCHEMA) }), window: true, dev: false },
  // Cuts every account's chunks again from the event log, in place, and answers once that is done.
  "index.rebuild": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      accounts: z.array(
        z.strictObject({
          accountId: z.string(),
          // The units cut again, and the chunks they were cut into.
          units: COUNT_SCHEMA,
          chunks: COUNT_SCHEMA,
          // Units that could not be derived: each keeps the chunks it had.
          failed: COUNT_SCHEMA
        })
      )
    }),
    window: false,
    dev: false
  },
  // Starts the core's one meeting session, and stores its meeting before it answers. Only the connection that starts a
  // session may feed it, and when that closes the session ends: a meeting that is kept is left interrupted, any other erased.
  "session.start": {
    params: z.strictObject({
      title: z.string().min(1).max(200).optional(),
      // False for a meeting that is used live and erased when it ends.
      keep: z.boolean().default(true),
      // "audio" has the core run speech-to-text on the frames it is sent; "transcript" takes the words of a client that already did.
      source: z.enum(["audio", "transcript"]),
      // An interrupted meeting to carry on in: it keeps its title, and its new lines follow the ones it holds.
      continues: MEETING_ID_SCHEMA.optional()
    }),
    result: z.strictObject({ meetingId: z.string() }),
    window: true,
    dev: false
  },
  // Closes the speech-to-text streams, which a provider bills for while they are open, until the session is resumed.
  "session.pause": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  "session.resume": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  // Waits for the last words, then ends the session. A meeting that is not kept is erased, having held so many lines.
  "session.finish": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({ meetingId: z.string(), lines: COUNT_SCHEMA }),
    window: true,
    dev: false
  },
  // Ends the session and erases its meeting, whether it was to be kept or not.
  "session.discard": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  "session.get": {
    params: NOTHING_SCHEMA,
    // The meeting is null while the session is idle.
    result: z.strictObject({ state: SESSION_STATE_SCHEMA, meetingId: z.string().nullable() }),
    window: true,
    dev: false
  },
  // For a session that takes transcript events: a replay, or a client that runs speech-to-text itself. A window has
  // only audio to send, so this is kept from windows.
  "session.transcriptEvent": { params: TRANSCRIPT_EVENT_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  "meetings.list": {
    params: z.strictObject({
      limit: z.int().min(1).max(200).default(50),
      // Only meetings that started before then: given the start of a page's last meeting, the page after it.
      before: TIME_SCHEMA.optional()
    }),
    // Newest first.
    result: z.strictObject({ meetings: z.array(MEETING_SCHEMA) }),
    window: true,
    dev: false
  },
  // Answers `not_found` for an id no meeting has.
  "meetings.get": {
    params: z.strictObject({ meetingId: MEETING_ID_SCHEMA }),
    result: z.strictObject({ meeting: MEETING_SCHEMA, lines: z.array(MEETING_LINE_SCHEMA) }),
    window: true,
    dev: false
  },
  // Erases a meeting before it answers: its lines, and what the event log and the search hold of them. The meeting in
  // session is refused with `conflict`: that one is discarded.
  "meetings.delete": { params: z.strictObject({ meetingId: MEETING_ID_SCHEMA }), result: NOTHING_SCHEMA, window: true, dev: false },
  // Loads a folder of made-up events as an account named after the folder, and answers once all of it can be searched.
  "dev.seed": {
    params: z.strictObject({ path: z.string().startsWith("/") }),
    result: z.strictObject({
      accountId: z.string(),
      streams: COUNT_SCHEMA,
      // What the account holds once the load is done.
      events: COUNT_SCHEMA,
      chunks: COUNT_SCHEMA,
      // Items that are not events in what has been read of the streams, by this load or an earlier one: they were left out.
      rejected: COUNT_SCHEMA,
      // Events left for a later load: each stream is read up to its first event dated after now.
      heldBack: COUNT_SCHEMA
    }),
    window: false,
    dev: true
  }
} as const satisfies Record<string, MethodDefinition>

export type MethodName = keyof typeof METHODS

/** What a caller passes. */
export type MethodParams<M extends MethodName> = z.input<(typeof METHODS)[M]["params"]>

/** What a caller gets back. */
export type MethodResult<M extends MethodName> = z.output<(typeof METHODS)[M]["result"]>

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(METHODS, name)
}

export const METHOD_NAMES: readonly MethodName[] = Object.keys(METHODS).filter(isMethodName)

/** The methods the shell may call for an interface window. */
export const WINDOW_METHODS: readonly MethodName[] = METHOD_NAMES.filter((name) => METHODS[name].window)
