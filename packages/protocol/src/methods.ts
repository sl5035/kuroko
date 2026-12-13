import * as z from "zod"
import { EVENT_NAME_SCHEMA } from "./events"
import { SECRET_NAMES, SECRET_VALUE_SCHEMA, SOURCE_SECRET_SLOT_SCHEMA } from "./secrets"
import { MEETING_CHANNEL_SCHEMA, MEETING_MS_SCHEMA, SESSION_MS_SCHEMA, SESSION_STATE_SCHEMA } from "./session"
import {
  MODEL_NAME_SCHEMA,
  MODEL_PROVIDER_SCHEMA,
  SETTING_CHANGES_SCHEMA,
  SETTINGS,
  SETTINGS_SCHEMA,
  STT_PROVIDER_NAME_SCHEMA,
  WINDOW_SETTING_CHANGES_SCHEMA
} from "./settings"
import {
  ABSTAIN_REASON_SCHEMA,
  ANSWER_ERROR_SCHEMA,
  ANSWER_ID_SCHEMA,
  ANSWER_LINE_SCHEMA,
  ANSWER_OUTCOMES,
  ANSWER_TIMINGS_SCHEMA,
  ANSWER_VERDICT_SCHEMA,
  DECISION_VERDICTS,
  LEG_STATUSES_SCHEMA,
  RANK_LEGS,
  SEARCH_LEG_SCHEMA,
  SUGGESTION_STATE_SCHEMA,
  TIME_SCHEMA,
  TRAIL_STEP_SCHEMA,
  TRAIL_TOOLS,
  VISIBILITY_SCHEMA
} from "./shapes"
import { SOURCE_NAME_SCHEMA } from "./sources"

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
// How many chunks a ranking puts in order for an answer: more than its evidence takes.
const MOST_RANKED = 100
const SECRET_NAME_SCHEMA = z.enum(SECRET_NAMES)
/** Every setting as it stands: the stored value, or the default of a setting that was never changed. */
const ALL_SETTINGS_SCHEMA = z.strictObject({ settings: SETTINGS_SCHEMA })

const ANSWER_REF_SCHEMA = z.strictObject({ answerId: ANSWER_ID_SCHEMA })
/** An excerpt an answer's lines cite, by its number in the answer; search.open opens one while its chunk is still there. */
const CITATION_SCHEMA = z.strictObject({ n: z.int().positive(), chunkId: z.string(), source: z.string() })
/** What one call made for an answer used, as the cost meter kept it, and nothing of what was said. */
const METERED_CALL_SCHEMA = z.strictObject({
  role: z.string().min(1),
  model: z.string(),
  // Every token sent, those the provider read from its cache among them.
  inputTokens: COUNT_SCHEMA,
  outputTokens: COUNT_SCHEMA,
  // In US dollars, priced as the call ended; null when the model's price is not known or the provider never said what it used.
  costUsd: z.number().nonnegative().nullable()
})
// Six megabytes of 1,024 kilobytes each, and the characters they take as base64, which writes three bytes as four characters.
const MAX_IMAGE_BYTES = 6 * 1024 * 1024
const MAX_IMAGE_CHARS = (MAX_IMAGE_BYTES / 3) * 4
// The characters alone: a pattern that counted them off in fours would overflow the stack on megabytes of text.
const BASE64_CHARACTERS = /^[A-Za-z0-9+/]+={0,2}$/
// What the base64 of each kind of picture begins with: the bytes every PNG and every JPEG opens with.
const IMAGE_OPENINGS = { "image/png": "iVBORw0KGgo", "image/jpeg": "/9j/" } as const
/** A picture as it travels: a PNG or a JPEG of at most 6 MB, as base64. */
const IMAGE_SCHEMA = z
  .strictObject({ mediaType: z.enum(["image/png", "image/jpeg"]), base64: z.string().max(MAX_IMAGE_CHARS).regex(BASE64_CHARACTERS) })
  .refine(({ mediaType, base64 }) => base64.length % 4 === 0 && base64.startsWith(IMAGE_OPENINGS[mediaType]))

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
  // The reciprocal ranks of its places in the legs' lists, added. The hits' order, not this, says which is best: a key's hits come
  // first, and a ranked search also orders by a hybrid search's first three and by whether a reading found a chunk settling nothing.
  score: z.number(),
  // The legs of the search that found the hit.
  legs: z.array(SEARCH_LEG_SCHEMA)
})

const SPAN_SCHEMA = z.strictObject({
  objectId: z.string(),
  // The object's part of the text is `text.slice(start, end)`.
  start: COUNT_SCHEMA,
  end: COUNT_SCHEMA,
  // Whether the object still says this: false once a newer version of it has arrived.
  current: z.boolean()
})

const ACCOUNT_ID_SCHEMA = z.string().min(1).max(100)
const ACCOUNT_REF_SCHEMA = z.strictObject({ accountId: ACCOUNT_ID_SCHEMA })
// A calendar event as Kuroko names it: the account whose calendar holds it, and the calendar's own id for it.
const CALENDAR_EVENT_REF_SCHEMA = z.strictObject({ accountId: ACCOUNT_ID_SCHEMA, eventId: z.string().min(1).max(1_024) })
// A meeting on the user's calendar as a window shows it. Its title is the invitation's own text: shown as text, never as a link.
const CALENDAR_MEETING_SCHEMA = z.strictObject({
  accountId: z.string(),
  eventId: z.string(),
  title: z.string(),
  startsAt: TIME_SCHEMA,
  endsAt: TIME_SCHEMA
})
// A time that exists: 30 February has the form of one, and stored, each connector would read it in its own way. It must read back
// as it was written, which is asked only of a text of the right form, so that one in another form is refused for that alone.
const EXISTING_TIME_SCHEMA = TIME_SCHEMA.refine(
  (time) => {
    const read = Date.parse(time)
    return !Number.isNaN(read) && new Date(read).toISOString() === time
  },
  { when: ({ issues }) => issues.length === 0 }
)
/** Something an account can be set to read, as a check of its credential offered it: a team, a repository, a channel. */
const CONTAINER_SCHEMA = z.strictObject({ id: z.string(), name: z.string(), visibility: VISIBILITY_SCHEMA })

const STREAM_SCHEMA = z.strictObject({
  stream: z.string(),
  lastOkAt: TIME_SCHEMA.nullable(),
  // A short code, never a message.
  lastError: z.string().nullable(),
  // How long ago the stream was last read to its window's end, in milliseconds; null until it has been, or when no job reads it.
  lagMs: COUNT_SCHEMA.nullable(),
  // When the stream is read next; a time that has come says it is due or being read. Null while nothing is queued for it.
  nextRunAt: TIME_SCHEMA.nullable(),
  // Until when the stream's source is asked nothing: it refused for asking too often, or Kuroko keeps a pace of its own.
  limitedUntil: TIME_SCHEMA.nullable(),
  // How many of its items are set aside to be read again by id; null for a stream no job reads.
  setAside: COUNT_SCHEMA.nullable(),
  // A sweep of the stream that changed nothing and waits to be confirmed: since `at`, `missing` of the `of` items Kuroko
  // holds of the stream were not among those its source lists. Null while no sweep waits.
  sweepHeld: z.strictObject({ at: TIME_SCHEMA, missing: COUNT_SCHEMA, of: COUNT_SCHEMA }).nullable(),
  // The last comparison with everything the source lists that was given up: when, and a short code, never a message. Null
  // once a later one ended compared or held, and for a stream no job reads.
  sweepFailed: z.strictObject({ at: TIME_SCHEMA, error: z.string() }).nullable()
})

const ACCOUNT_SCHEMA = z.strictObject({
  accountId: z.string(),
  source: z.string(),
  label: z.string(),
  // What was asked of the account: to be read, or to rest. What is wrong with it is told by its check, not here.
  status: z.enum(["connected", "paused", "error"]),
  // Whether the core connected the account itself. Every method that changes an account answers `not_found` for another.
  managed: z.boolean(),
  // Whether what to read has been chosen: until then nothing is read.
  configured: z.boolean(),
  // The ids of the containers chosen to be read, and the time nothing older than which is read; null reads everything.
  containers: z.array(z.string()),
  since: TIME_SCHEMA.nullable(),
  // Who the credential acts as, as the first check that named anyone did; null until one has.
  identity: z.strictObject({ ref: z.string(), name: z.string() }).nullable(),
  // Whether a check of the credential is under way or due.
  checking: z.boolean(),
  // The last check of the credential; null until one has ended.
  check: z
    .strictObject({
      at: TIME_SCHEMA,
      // Why that check could not be made, as a short code; null when the source answered it.
      error: z.string().nullable(),
      // What the source last said of the credential, at that check or an earlier one; null until it has answered one.
      answer: z
        .strictObject({
          // Null when the check passed.
          problem: z.enum(["auth_failed", "forbidden"]).nullable(),
          // The permissions the credential lacks, in the source's own names.
          missing: z.array(z.string()),
          // What can be chosen to be read.
          containers: z.array(CONTAINER_SCHEMA),
          // When the credential stops working, where the source says.
          expiresAt: TIME_SCHEMA.nullable()
        })
        .nullable()
    })
    .nullable(),
  // Whether the core holds each secret the account's source needs, by slot; none for an account the core does not run.
  secrets: z.array(z.strictObject({ slot: z.string(), held: z.boolean() })),
  // The credential last offered in place of the account's own since the core started; null when none was. `offerId` is
  // what its sources.replaceCredential answered, so a standing is never read as another offer's; `problem` says why one was refused.
  candidate: z
    .strictObject({ offerId: z.string(), state: z.enum(["checking", "accepted", "refused"]), problem: z.string().nullable() })
    .nullable(),
  streams: z.array(STREAM_SCHEMA),
  events: COUNT_SCHEMA,
  chunks: COUNT_SCHEMA,
  failures: COUNT_SCHEMA
})

// One stretch of a subject's timeline: a value, and from when to when it held.
const FACT_SCHEMA = z.strictObject({
  // Only an asserted stretch is a value the subject had: a proposed or a disputed one is what a weaker source said beside it.
  status: z.enum(["asserted", "proposed", "disputed"]),
  valueKind: z.enum(["none", "identity", "category", "date", "text"]),
  // What code compares: an identity's id for an owner, a state's id or its name in lower case, a day; empty for no value.
  valueKey: z.string(),
  // What a person reads: an owner's name as the accounts in use give it, else the source's own words; empty for no value.
  text: z.string(),
  // A status's category, and null for every other value.
  category: z.string().nullable(),
  // The stretch is `[validFrom, validTo)`, and open while `validTo` is null.
  validFrom: TIME_SCHEMA,
  validTo: TIME_SCHEMA.nullable(),
  // How `validFrom` is known: `recorded` as a change, `created` with the item, `observed` in a version that says nothing
  // of before, `stated` by a text, `said` by a speaker.
  basis: z.enum(["recorded", "created", "observed", "stated", "said"])
})

const PERSON_ID_SCHEMA = z.string().min(1).max(100)
/** A person as one source knows them: the source's name, what it calls them and their login there, either of which may be missing. */
const IDENTITY_SCHEMA = z.strictObject({
  identityId: z.string().min(1),
  source: z.string().min(1),
  name: z.string().nullable(),
  handle: z.string().nullable()
})
/** A person: what the accounts in use call them, null while none has named them, and their identities there, first seen first. */
const PERSON_SCHEMA = z.strictObject({
  personId: PERSON_ID_SCHEMA,
  name: z.string().nullable(),
  identities: z.array(IDENTITY_SCHEMA).min(1)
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

// A letter, a numeral, a mark of punctuation or a symbol: what a question that says anything holds at least one of.
const SAID = /[\p{L}\p{N}\p{P}\p{S}]/u

/**
 * Whether a question says anything. One of blanks alone, or of what cannot be seen, such as a zero-width space, says
 * nothing: `answer.ask` refuses it as it does an empty one, and it is no way to leave the question out.
 */
export function saysSomething(question: string): boolean {
  return SAID.test(question)
}

/** The most models `models.list` answers with: what a provider lists beyond is left out. */
export const MOST_LISTED_MODELS = 1_000

// One model as its provider lists it for the key the core holds, with what Kuroko knows of it.
const LISTED_MODEL_SCHEMA = z.strictObject({
  // As a setting names the model.
  id: MODEL_NAME_SCHEMA,
  // The provider's own name for it, or its id where the provider gives none.
  name: z.string().min(1).max(100),
  // What it serves: answers, vectors, or something Kuroko cannot tell, which can still be chosen.
  kind: z.enum(["answer", "embedding", "other"]),
  // Whether the provider has said that it is retiring the model.
  deprecated: z.boolean(),
  // Whether Kuroko has a price for it, its own or the price list's: a call to a model without one has no cost, and Usage
  // leaves it out of what it sums.
  priced: z.boolean()
})

/** How a check of the doctor came out: fine, worth a look, broken, or not known. */
export const DOCTOR_STATUSES = ["ok", "warn", "fail", "unknown"] as const

/**
 * The codes each kind of the core's checks answers with, a closed list per kind, so that a window can have words for every
 * one. A check's kind is its id up to the dot.
 */
export const DOCTOR_CODES = {
  store: ["store_ok", "store_checked", "store_damaged", "meeting_live"],
  vectors: ["vectors_ok", "vectors_off", "no_embedding_model"],
  clock: ["clock_ok", "clock_off", "clock_wrong", "no_server_time"],
  key: [
    "key_ok",
    "key_rejected",
    "key_restricted",
    "key_not_listed",
    "rate_limited",
    "no_reply",
    "unavailable",
    "not_configured",
    "check_failed",
    "meeting_live"
  ],
  source: [
    "source_ok",
    "key_rejected",
    "key_restricted",
    "rate_limited",
    "no_reply",
    "unavailable",
    "no_credential",
    "other_identity",
    "check_failed"
  ]
} as const

/** The codes of each kind of the core's checks, as types: the typecheck asks a table of words keyed by them for every code. */
export type DoctorCodes = { [Kind in keyof typeof DOCTOR_CODES]: (typeof DOCTOR_CODES)[Kind][number] }

/**
 * What one check of the doctor found: a code from the check's own closed list, never prose, so that a window owns the words.
 * Its fields are counts, sizes, times, codes and Kuroko's own names: nothing a source, a meeting or a person wrote.
 */
export const DOCTOR_CHECK_SCHEMA = z.strictObject({
  // The kind of check, such as "store"; a kind that checks several things adds a dot and the one it checked.
  id: z.string().regex(/^[a-z][a-z_]{0,31}(\.[A-Za-z0-9_-]{1,64})?$/),
  status: z.enum(DOCTOR_STATUSES),
  // Any code of this form, listed or not, so that a window can take the codes of a newer core than it knows.
  code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  fields: z.record(z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/), z.union([z.string().max(200), z.number(), z.boolean(), z.null()]))
})

export type DoctorCheck = z.output<typeof DOCTOR_CHECK_SCHEMA>

/** The most reads `audit.reads` answers with. */
export const MOST_AUDIT_READS = 200

/** A plain code as the core keeps one: a failure's code, a job's kind, a table's name. */
export const PLAIN_CODE_SCHEMA = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/)
const DAY_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
// The middle and the 95th percentile of a set of durations in milliseconds, each a value of the set.
const SPREAD_SCHEMA = z.strictObject({ p50: COUNT_SCHEMA, p95: COUNT_SCHEMA })
// One side of a pair of written decisions: the line, on one line, and its day on the Mac's calendar.
const DECISION_SIDE_SCHEMA = z.strictObject({
  line: z
    .string()
    .min(1)
    .max(2_000)
    .regex(/^[^\n\r\f\v\u2028\u2029]*$/),
  day: z.iso.date()
})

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
      session: SESSION_STATE_SCHEMA,
      // Whether a model that answers and a model that embeds are set up, each with the key of its provider.
      models: z.strictObject({ answer: z.boolean(), embedding: z.boolean() }),
      // The chunks whose vector the embedding model's index holds, and the chunks that wait for one.
      vectors: z.strictObject({ embedded: COUNT_SCHEMA, waiting: COUNT_SCHEMA }),
      // The chunks read for search, those that wait to be, those of them that wait after a failed try with the latest failure's code,
      // and the notes those readings wrote that wait for their vector in the embedding model's index.
      notes: z.strictObject({
        read: COUNT_SCHEMA,
        waiting: COUNT_SCHEMA,
        failing: COUNT_SCHEMA,
        failure: PLAIN_CODE_SCHEMA.nullable(),
        unembedded: COUNT_SCHEMA
      }),
      // When the newest backup was taken, whether an erasure still waits for a fresh one, whether the latest rewrite or copy
      // failed, and how the second folder stands.
      backups: z.strictObject({
        newestAt: TIME_SCHEMA.nullable(),
        owed: z.boolean(),
        failed: z.boolean(),
        secondFolder: z.enum(["none", "current", "behind", "unreachable"])
      })
    }),
    window: true,
    dev: false
  },
  shutdown: { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  // Tells the core that the Mac woke from sleep: every source is read at once. Sent by the shell, which alone hears of a wake.
  "system.resumed": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  // Runs the core's checks and answers with each one's status and code, in a fixed order, storing nothing. Those that ask a
  // provider or a source run side by side, each within 10 seconds, and the clock is read once they have ended. Run only when somebody asks.
  "doctor.run": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({ checks: z.array(DOCTOR_CHECK_SCHEMA) }),
    window: true,
    dev: false
  },
  // Has SQLite check every table of the database, one at a time, and answers with the store's check. It holds the core
  // while each table is read, so no window may ask for it, and nothing is checked while a meeting is in session.
  "doctor.checkStore": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({ check: DOCTOR_CHECK_SCHEMA }),
    window: false,
    dev: false
  },
  // What the core can say of itself for a diagnostics export: counts, sizes, times, codes and the settings of a fixed list,
  // and nothing a source, a meeting or a person said. It runs no check and asks no host.
  "diagnostics.report": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      store: z.strictObject({
        schemaVersion: z.int(),
        // The database's file as SQLite counts its pages, and the size of its log file (`-wal`) on disk.
        databaseBytes: COUNT_SCHEMA,
        logBytes: COUNT_SCHEMA,
        freePages: COUNT_SCHEMA,
        // How many rows each table holds, by the table's name; one whose name is of no plain form is counted under "other".
        rows: z.record(PLAIN_CODE_SCHEMA, COUNT_SCHEMA)
      }),
      jobs: z.array(
        z.strictObject({
          kind: PLAIN_CODE_SCHEMA,
          status: z.enum(["pending", "running", "failed"]),
          count: COUNT_SCHEMA,
          // When the pending one due first was due; null for running and failed jobs.
          oldestRunAt: TIME_SCHEMA.nullable(),
          // How many ended on each code, for failed jobs; empty for the others. A code of no plain form is counted as "other".
          errors: z.record(PLAIN_CODE_SCHEMA, COUNT_SCHEMA)
        })
      ),
      accounts: z.array(
        z.strictObject({
          // The source and the account's place among that source's accounts, oldest first: "github 1". Never its label.
          name: z.string(),
          source: z.string(),
          status: z.enum(["connected", "paused", "error", "disconnected"]),
          managed: z.boolean(),
          configured: z.boolean(),
          streams: COUNT_SCHEMA,
          events: COUNT_SCHEMA,
          chunks: COUNT_SCHEMA,
          setAside: COUNT_SCHEMA,
          lastOkAt: TIME_SCHEMA.nullable(),
          lastError: PLAIN_CODE_SCHEMA.nullable(),
          limitedUntil: TIME_SCHEMA.nullable(),
          checkedAt: TIME_SCHEMA.nullable(),
          checkProblem: z.enum(["auth_failed", "forbidden"]).nullable(),
          checkError: PLAIN_CODE_SCHEMA.nullable()
        })
      ),
      settings: z.strictObject({
        roles: SETTINGS["models.roles"].schema,
        embedding: SETTINGS["models.embedding"].schema,
        sttProvider: STT_PROVIDER_NAME_SCHEMA.nullable(),
        keyterms: z.boolean(),
        ownTerms: COUNT_SCHEMA,
        blockedTerms: COUNT_SCHEMA,
        withdraw: z.boolean(),
        notesLength: COUNT_SCHEMA,
        // The providers and sources with an address set in place of their own: their names, never the address.
        endpoints: z.strictObject({ models: z.array(z.string()), stt: z.array(z.string()), sources: z.array(z.string()) })
      }),
      // The last seven days of model calls, by day, role, provider, model, outcome and code.
      modelCalls: z.array(
        z.strictObject({
          day: DAY_SCHEMA,
          role: z.string(),
          provider: z.string(),
          model: z.string(),
          outcome: z.enum(["ok", "error", "cancelled", "timeout", "stalled"]),
          errorCode: PLAIN_CODE_SCHEMA.nullable(),
          calls: COUNT_SCHEMA,
          firstTokenMs: SPREAD_SCHEMA.nullable(),
          totalMs: SPREAD_SCHEMA
        })
      ),
      // The last seven days of speech-to-text streams, by day, provider and channel.
      speech: z.array(
        z.strictObject({
          day: DAY_SCHEMA,
          provider: z.string(),
          channel: MEETING_CHANNEL_SCHEMA,
          streams: COUNT_SCHEMA,
          openMs: COUNT_SCHEMA,
          audioMs: COUNT_SCHEMA,
          // Of them, those opened with key terms.
          keyterms: COUNT_SCHEMA
        })
      ),
      vectors: z
        .strictObject({ model: z.string(), dimensions: z.int().positive(), embedded: COUNT_SCHEMA, waiting: COUNT_SCHEMA })
        .nullable(),
      // The hosts the core may reach now that Kuroko's own tables name (the model providers', the speech-to-text
      // providers' and the sources'), sorted; and how many others it may reach, never named: an address set in place of one.
      hosts: z.array(z.string()),
      otherHosts: COUNT_SCHEMA,
      // Every host those tables name, whether the core may reach it now or not, sorted: of the hosts the core's log names, a
      // diagnostics export keeps these alone by name.
      knownHosts: z.array(z.string())
    }),
    window: false,
    dev: false
  },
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
  // The models a provider lists for the key the core holds, asked of the provider at each call and kept nowhere. Fails as
  // not_configured without the provider's key, and as provider_error with MODELS_NOT_LISTED when the provider refuses the key.
  "models.list": {
    params: z.strictObject({ provider: MODEL_PROVIDER_SCHEMA }),
    result: z.strictObject({ models: z.array(LISTED_MODEL_SCHEMA).max(MOST_LISTED_MODELS) }),
    window: true,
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
      until: TIME_SCHEMA.optional(),
      // Only these legs, fused by reciprocal rank, as an evaluation compares them. Omitted, the chunks are ranked as an answer's are.
      legs: z.array(SEARCH_LEG_SCHEMA).min(1).optional()
    }),
    // The result says how each leg ended, so that hits from keys and words alone are never taken for all there is to find.
    result: z.strictObject({ hits: z.array(SEARCH_HIT_SCHEMA), legs: LEG_STATUSES_SCHEMA }),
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
  // Makes an account of a source, which holds no secret and reads nothing until a check has passed and what to read is chosen.
  // Kept from windows: the shell pairs it with its credential. A source for development alone answers `not_found` elsewhere.
  "sources.connect": {
    params: z.strictObject({
      source: SOURCE_NAME_SCHEMA,
      // What the account is called; the source's name when omitted.
      label: z.string().min(1).max(100).optional(),
      // The source's own options, held to the schema its connector declares; none when omitted.
      options: z.unknown().optional()
    }),
    result: ACCOUNT_REF_SCHEMA,
    window: false,
    dev: false
  },
  // Hands the core one secret of an account, which it keeps in memory: from the shell or the command line, never from a window.
  // Answers `conflict` for another value than the one held once a check has named who the account acts as.
  "sources.setSecret": {
    params: z.strictObject({ accountId: ACCOUNT_ID_SCHEMA, slot: SOURCE_SECRET_SLOT_SCHEMA, value: SECRET_VALUE_SCHEMA }),
    result: NOTHING_SCHEMA,
    window: false,
    dev: false
  },
  // Queues a check of the account's credential and answers at once: the outcome is in sources.list once sources.changed says so.
  "sources.check": { params: ACCOUNT_REF_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  // Sets what the account reads: containers the last check offered, and how far back. Answers `conflict` until a check has passed.
  "sources.configure": {
    params: z.strictObject({
      accountId: ACCOUNT_ID_SCHEMA,
      containers: z.array(z.string().min(1).max(500)).max(5_000),
      since: EXISTING_TIME_SCHEMA.nullable()
    }),
    result: NOTHING_SCHEMA,
    window: true,
    dev: false
  },
  // Each answers `conflict` for an account whose reading has not been set up; reading a paused account now is refused the same way.
  "sources.pause": { params: ACCOUNT_REF_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  "sources.resume": { params: ACCOUNT_REF_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  "sources.syncNow": { params: ACCOUNT_REF_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  // Has every stream of the account compared now with everything its source lists, where that falls due daily. Answers at
  // once; `conflict` as sources.syncNow does. Kept from windows: the command line asks, to see a deletion arrive.
  "sources.sweepNow": { params: ACCOUNT_REF_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  // Lets the sweep of one stream that sources.list shows as held go on: each missing item is asked for by id, and the source's
  // answer decides what becomes of it. `at` names the sweep as listed; `conflict` when no sweep of that time waits.
  "sources.confirmSweep": {
    params: z.strictObject({ accountId: ACCOUNT_ID_SCHEMA, stream: z.string().min(1).max(1_000), at: TIME_SCHEMA }),
    result: NOTHING_SCHEMA,
    window: true,
    dev: false
  },
  // Takes the account out of every listing at once, and everything read through it in the background. The shell drops
  // its credential from the vault, so this is kept from windows.
  "sources.remove": { params: ACCOUNT_REF_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  // Offers a credential in place of the account's own and answers at once with the offer's id. The core checks it and uses it
  // only if it acts as the account's identity: sources.list then says, under that id, accepted or refused.
  "sources.replaceCredential": {
    params: z.strictObject({
      accountId: ACCOUNT_ID_SCHEMA,
      secrets: z.partialRecord(SOURCE_SECRET_SLOT_SCHEMA, SECRET_VALUE_SCHEMA).refine((secrets) => Object.keys(secrets).length > 0)
    }),
    result: z.strictObject({ offerId: z.string() }),
    window: false,
    dev: false
  },
  // What the fact timeline holds of the one thing a name names, such as an issue's key: of each property what is asserted
  // now, what that replaced and every believed stretch. A name that names nothing, a person or two things has no subject.
  "facts.get": {
    params: z.strictObject({ key: z.string().min(1).max(200) }),
    result: z.strictObject({
      subject: z
        .strictObject({
          id: z.string(),
          type: z.enum(["issue", "pull_request", "document", "project", "repository", "channel", "topic"]),
          // What a person calls it: an issue's key, a project's title.
          label: z.string(),
          // Null for a topic, which no source holds.
          source: z.string().nullable()
        })
        .nullable(),
      // The properties that have a stretch, in the order they are declared in.
      facts: z.array(
        z.strictObject({
          predicate: z.string(),
          // Whether the property holds one value at a time: false for the owners of an item whose source lets it have several.
          single: z.boolean(),
          // One stretch, or one for each of several owners; none where nothing is asserted now, as when each of several has left.
          current: z.array(FACT_SCHEMA),
          // The value the current one took the place of: null where there was none, and for a property that holds several at once.
          replaced: FACT_SCHEMA.nullable(),
          // Newest first: what holds, what held, and what is only proposed or disputed.
          history: z.array(FACT_SCHEMA)
        })
      )
    }),
    window: false,
    dev: false
  },
  // Who may be one person by their names alone, each pair once, and the merges an undo can take back now, each list newest
  // first. Nothing of an account on its way out.
  "people.list": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      // A merge moves `person` into `into`.
      suggestions: z.array(z.strictObject({ person: PERSON_SCHEMA, into: PERSON_SCHEMA })),
      // Of each identity a merge of the user's moved, the newest merge no undo took back, while the identity is where it put it.
      merges: z.array(z.strictObject({ decision: z.int().positive(), at: TIME_SCHEMA, identity: IDENTITY_SCHEMA, into: PERSON_SCHEMA }))
    }),
    window: true,
    dev: false
  },
  // Moves every identity a person has in an account in use to another person, as the user decided, and rewrites no fact.
  // Answers `not_found` for a person no account in use knows.
  "people.merge": {
    params: z
      .strictObject({ personId: PERSON_ID_SCHEMA, intoPersonId: PERSON_ID_SCHEMA })
      .refine(({ personId, intoPersonId }) => personId !== intoPersonId),
    result: NOTHING_SCHEMA,
    window: true,
    dev: false
  },
  // Puts the identity a merge moved back with the person it left, once every later merge of it is undone. Answers `not_found`
  // for a number no row of an identity in use has, and `conflict` for any other number `people.list` does not list.
  "people.undo": { params: z.strictObject({ decision: z.int().positive() }), result: NOTHING_SCHEMA, window: true, dev: false },
  // Asks a question, a meeting or both, or an answer to ask again, and answers at once with the answer's id; an unknown id is `not_found`.
  // A meeting alone may get the answer prepared for its line before anyone asked: what that answer told so far comes first, then the rest.
  "answer.ask": {
    params: z
      .strictObject({
        // Left out, the question is the last thing the other side said in the meeting's last two minutes: when it said
        // nothing there, the call is refused with `invalid_params` and the message key NO_QUESTION_HEARD.
        question: z.string().min(1).max(2_000).refine(saysSomething).optional(),
        // The meeting the question is asked in. Its last lines go to the model as the conversation so far, which says
        // what the question is about, and a line may rest on, as `meeting` says. The answer goes when the meeting does.
        meetingId: MEETING_ID_SCHEMA.optional(),
        // The user's screen as the question is asked, for a question about what it shows. A line of the answer may then
        // rest on the image in place of an excerpt, which the line says as `screenOnly`.
        image: IMAGE_SCHEMA.optional(),
        // An answer whose question is asked once more as it was asked: in its meeting, and as the line the core took
        // there, where it took one. It comes alone: the core holds that question, whatever its length, and no picture of it.
        again: ANSWER_ID_SCHEMA.optional()
      })
      .refine(({ question, meetingId, again }) => question !== undefined || meetingId !== undefined || again !== undefined, {
        path: ["question"]
      })
      .refine(
        ({ question, meetingId, image, again }) =>
          again === undefined || (question === undefined && meetingId === undefined && image === undefined),
        { path: ["again"] }
      ),
    result: ANSWER_REF_SCHEMA,
    window: true,
    dev: false
  },
  // Stops an answer that is being worked out, which then ends as cancelled.
  "answer.cancel": {
    params: ANSWER_REF_SCHEMA,
    // False when no such answer was running: it had ended already, or never was.
    result: z.strictObject({ cancelled: z.boolean() }),
    window: true,
    dev: false
  },
  // Keeps what the user made of an answer; a later verdict replaces the one before it. Answers `not_found` for an id no answer has and
  // for an answer prepared before anyone asked that is not shown yet.
  "answer.feedback": {
    params: z.strictObject({ answerId: ANSWER_ID_SCHEMA, verdict: ANSWER_VERDICT_SCHEMA }),
    result: NOTHING_SCHEMA,
    window: true,
    dev: false
  },
  // Answers with an answer as it is stored, or `not_found` for an id no answer has and for an answer prepared before anyone asked that
  // is not shown yet.
  "answer.get": {
    params: ANSWER_REF_SCHEMA,
    result: z.strictObject({
      answerId: ANSWER_ID_SCHEMA,
      askedAt: TIME_SCHEMA,
      question: z.string(),
      state: z.enum(["running", ...ANSWER_OUTCOMES]),
      // Why nothing is recorded, for an answer that ended as not_recorded; null for any other.
      reason: ABSTAIN_REASON_SCHEMA.nullable(),
      // What failed, for an answer that ended as failed; null for any other.
      error: ANSWER_ERROR_SCHEMA.nullable(),
      // The lines that were shown, each of which had passed its checks; none once a source the answer's model was sent has been deleted.
      lines: z.array(ANSWER_LINE_SCHEMA),
      // The excerpts those lines cite, in the order of their numbers.
      citations: z.array(CITATION_SCHEMA),
      // Null while the answer runs, and for one its core died in the middle of.
      timings: ANSWER_TIMINGS_SCHEMA.nullable(),
      // What the user made of the answer; null until they say.
      verdict: ANSWER_VERDICT_SCHEMA.nullable(),
      // The steps of its deeper search, in the order they ran; none for an answer that did not follow up, and none once its
      // text is erased.
      trail: z.array(TRAIL_STEP_SCHEMA)
    }),
    window: true,
    dev: false
  },
  // What the model calls made at `since` or later used, by day and by role, and what the speech-to-text streams opened
  // at `since` or later came to, by day and by provider; the earliest day first, and every call and stream when omitted.
  "usage.summary": {
    params: z.strictObject({ since: TIME_SCHEMA.optional() }),
    result: z.strictObject({
      usage: z.array(
        z.strictObject({
          // The day in UTC.
          day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          role: z.string(),
          calls: COUNT_SCHEMA,
          // Every token sent, those the provider read from its cache among them.
          inputTokens: COUNT_SCHEMA,
          cachedTokens: COUNT_SCHEMA,
          outputTokens: COUNT_SCHEMA,
          // In US dollars, of the calls whose price is known; null when none of them has one.
          costUsd: z.number().nonnegative().nullable()
        })
      ),
      // What the speech-to-text streams opened at `since` or later came to, by day and by provider, the earliest day first.
      speech: z.array(
        z.strictObject({
          // The day in UTC on which the streams were opened.
          day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          provider: z.string(),
          streams: COUNT_SCHEMA,
          // How long the streams were open, and how much audio they were sent, in milliseconds: a provider bills one or the other.
          openMs: COUNT_SCHEMA,
          audioMs: COUNT_SCHEMA,
          // In US dollars, of the streams whose price is known; null when none of them has one.
          costUsd: z.number().nonnegative().nullable()
        })
      )
    }),
    window: true,
    dev: false
  },
  // Where the cap on what Kuroko spends by itself stands over the last 24 hours: what counts toward it, what is shown beside
  // it and never counts, and whether the work it holds is paused. A cost is of the calls and streams whose cost is known.
  "usage.budget": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      // The most that work Kuroko starts by itself may cost in any 24 hours, in US dollars.
      capUsd: z.number().nonnegative(),
      // What that work's model calls that began in the last 24 hours cost: the sum the cap is held to.
      unpromptedUsd: z.number().nonnegative(),
      // Those of its calls whose cost is not known, which no sum holds: a model with no price, or a call cut off early.
      unpricedCalls: COUNT_SCHEMA,
      // What the model calls of answers and searches the user asked for cost in the same 24 hours, never counted.
      askedUsd: z.number().nonnegative(),
      // What the speech-to-text streams opened in the same 24 hours came to, never counted.
      speechUsd: z.number().nonnegative(),
      // Why the embedding of new and changed items is held: the cap is reached, which holds all work Kuroko starts by itself, or the
      // embedding model has no price; null while nothing holds it.
      paused: z.enum(["over_cap", "unpriced_model"]).nullable()
    }),
    window: true,
    dev: false
  },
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
  // Reads every issue's and pull request's own record again from the event log and folds every key of the fact timeline again,
  // writing only what differs from what is stored, and answers once that is done.
  "facts.rebuild": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      // Items whose record was read again, and of them those whose stored claims were not what the log gives, which were replaced.
      items: COUNT_SCHEMA,
      itemsReplaced: COUNT_SCHEMA,
      // Items not read because a reading of each waited in the queue, which was left to read it.
      itemsOwed: COUNT_SCHEMA,
      // Keys whose believed versions changed when the claims of the items replaced were folded.
      keysChangedByItems: COUNT_SCHEMA,
      // Keys folded again, and of them those whose believed versions, or their evidence, were not what their claims give, which were
      // written again.
      keys: COUNT_SCHEMA,
      keysRewritten: COUNT_SCHEMA,
      // What writing those keys again took: versions retracted, versions stored, versions kept whose evidence was linked again.
      versionsRetracted: COUNT_SCHEMA,
      versionsInserted: COUNT_SCHEMA,
      versionsRelinked: COUNT_SCHEMA,
      // Items and keys that could not be read or folded: each keeps what it had, and the core's log names the error.
      failed: COUNT_SCHEMA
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
      continues: MEETING_ID_SCHEMA.optional(),
      // The calendar event whose cue the user clicked to start: the meeting is matched to it while it is a meeting on the calendar.
      event: CALENDAR_EVENT_REF_SCHEMA.optional()
    }),
    result: z.strictObject({ meetingId: z.string() }),
    // No window runs a session, by this method or by pause, resume, finish and discard: the client that starts one
    // owns it and feeds it. In the app that is the shell, which starts and stops the capture with the session.
    window: false,
    dev: false
  },
  // Closes the speech-to-text streams, which a provider bills for while they are open, until the session is resumed.
  "session.pause": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  "session.resume": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
  // Waits for the last words, then ends the session. A meeting that is not kept is erased, having held so many lines.
  "session.finish": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({ meetingId: z.string(), lines: COUNT_SCHEMA }),
    window: false,
    dev: false
  },
  // Ends the session and erases its meeting, whether it was to be kept or not.
  "session.discard": { params: NOTHING_SCHEMA, result: NOTHING_SCHEMA, window: false, dev: false },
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
  // The chip that shows, if any, and whether chips are paused: for a window made while one shows.
  "suggestion.get": { params: NOTHING_SCHEMA, result: SUGGESTION_STATE_SCHEMA, window: true, dev: false },
  // Shows the answer a chip offered as the answer events, what was told of it first, before this answer; one shown already stays as is.
  // Answers `not_found` for an id no answer has, one of another meeting, one no chip offered, and one an erasure emptied: its chip goes.
  "suggestion.open": { params: ANSWER_REF_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  // Takes the chip away: its topic gets no chip again, and three chips in a row dismissed or expired pause chips. Nothing for a
  // chip that has gone.
  "suggestion.dismiss": { params: ANSWER_REF_SCHEMA, result: NOTHING_SCHEMA, window: true, dev: false },
  // What a window shows of the user's calendar now: the meeting Listen is cued for, the event the meeting in session is
  // matched to, and the other meetings under way it could be, nearest first. All three are empty while both switches are off.
  "calendar.events": {
    params: NOTHING_SCHEMA,
    result: z.strictObject({
      cue: CALENDAR_MEETING_SCHEMA.nullable(),
      match: CALENDAR_MEETING_SCHEMA.nullable(),
      candidates: z.array(CALENDAR_MEETING_SCHEMA)
    }),
    window: true,
    dev: false
  },
  // Matches the meeting in session to another meeting on the calendar, or to none, and builds its brief again. Answers
  // `conflict` while no meeting is in session and `not_found` for an event that is no meeting on the calendar.
  "calendar.match": {
    params: z.strictObject({ event: CALENDAR_EVENT_REF_SCHEMA.nullable() }),
    result: NOTHING_SCHEMA,
    window: true,
    dev: false
  },
  // What was sent from this Mac at `since` or later, by provider and kind, with no content: the model calls made or tried,
  // by role (a call an open breaker turned away is none), and the speech-to-text streams, by channel.
  "audit.sends": {
    params: z.strictObject({ since: TIME_SCHEMA }),
    result: z.strictObject({
      models: z.array(
        z.strictObject({
          provider: z.string(),
          role: z.string(),
          calls: COUNT_SCHEMA,
          // Of them, those that did not end well: refused, failed, cut off or called off.
          failed: COUNT_SCHEMA,
          lastAt: TIME_SCHEMA
        })
      ),
      speech: z.array(
        z.strictObject({
          provider: z.string(),
          channel: MEETING_CHANNEL_SCHEMA,
          streams: COUNT_SCHEMA,
          audioMs: COUNT_SCHEMA,
          // Of them, those that were also sent names to listen for: the user's own terms and names from the sources.
          keyterms: COUNT_SCHEMA,
          lastAt: TIME_SCHEMA
        })
      )
    }),
    window: true,
    dev: false
  },
  // What was read from the memory at `since` or later, newest first: an entry for each answer, or for each read that served
  // none, with every excerpt read as it stands now, or as gone.
  "audit.reads": {
    params: z.strictObject({ since: TIME_SCHEMA, limit: z.int().min(1).max(MOST_AUDIT_READS).optional() }),
    result: z.strictObject({
      reads: z.array(
        z.strictObject({
          // When the first of its excerpts was read.
          at: TIME_SCHEMA,
          // Who read: "answer", "dev.checkLine", or another part of Kuroko by the name it records.
          actor: z.string(),
          // What the read was for, as the reader named it: an answer's id; null for a read that named nothing.
          purposeRef: z.string().nullable(),
          // The question of the answer it was for, while that answer is kept and shown; null otherwise.
          question: z.string().nullable(),
          // How many excerpts were read, one read twice counted twice.
          reads: COUNT_SCHEMA,
          // Each excerpt once, in the order first read: its source and title now; both null for one that is gone, or whose
          // account is being removed.
          excerpts: z.array(z.strictObject({ source: z.string().nullable(), title: z.string().nullable() }))
        })
      )
    }),
    window: true,
    dev: false
  },
  // Loads a folder of made-up events as an account named after the folder, and answers once all of it can be searched.
  "dev.seed": {
    params: z.strictObject({ path: z.string().startsWith("/") }),
    result: z.strictObject({
      accountId: z.string(),
      streams: COUNT_SCHEMA,
      // What the account holds once the load is done.
      events: COUNT_SCHEMA,
      chunks: COUNT_SCHEMA,
      // Items that are not events, and events the log refused, in what has been read of the streams, by this load or an
      // earlier one: they were left out.
      rejected: COUNT_SCHEMA,
      // Events left for a later load: each stream is read up to its first event dated after now.
      heldBack: COUNT_SCHEMA
    }),
    window: false,
    dev: true
  },
  // Embeds a question with the embedding model in use as a search by meaning does, but in one try and free of the search's
  // time limits, and answers how long the provider took by the core's clock: for timing a model on a key.
  "dev.embedQuestion": {
    params: z.strictObject({ text: z.string().min(1).max(1_000) }),
    // The length of the vector the provider gave, and the time unrounded.
    result: z.strictObject({ model: z.string(), dimensions: COUNT_SCHEMA, ms: z.number().nonnegative() }),
    window: false,
    dev: true
  },
  // Puts one line to the checker as an answer's line would be put to it, over the excerpts named. For measuring the checker
  // on lines written by hand: nothing of it is stored but the record of what was read.
  "dev.checkLine": {
    params: z.strictObject({
      question: z.string().min(1).max(2_000),
      line: z.strictObject({
        // An answer's line is on one line. A break in one written by hand would open a line of its own in what the checker reads.
        text: z
          .string()
          .min(1)
          .max(2_000)
          .regex(/^[^\n\r\f\v\u2028\u2029]*$/),
        // The numbers of the excerpts the line cites, as the pack below numbers them from 1.
        cites: z.array(z.int().min(1).max(8)).min(1).max(8)
      }),
      // The pack, in its order: each entry names the one chunk that holds an object, by its title too where several do.
      pack: z
        .array(z.strictObject({ source: z.string().min(1), objectId: z.string().min(1), title: z.string().min(1).optional() }))
        .min(1)
        .max(8)
    }),
    // Either way `chunks` holds the ids of the chunks that were packed, in the pack's order: what each excerpt of the call was.
    result: z.discriminatedUnion("outcome", [
      // The line fails a check made in code, so it would never be shown, and no model was asked.
      z.strictObject({
        outcome: z.literal("dropped"),
        check: z.enum(["citation", "number", "name", "link"]),
        chunks: z.array(z.string().min(1)).min(1).max(8)
      }),
      // What the check came to, with a line the check contradicts or finds replaced told as withdrawn.
      z.strictObject({
        outcome: z.literal("settled"),
        state: z.enum(["confirmed", "not_confirmed", "withdrawn"]),
        reason: z.enum([
          "supported",
          "not_stated",
          "contradicted",
          "superseded",
          "unordered",
          "bad_pointer",
          "pointer_mismatch",
          "unavailable"
        ]),
        chunks: z.array(z.string().min(1)).min(1).max(8)
      })
    ]),
    window: false,
    dev: true
  },
  // Puts the unit that holds an object to the extraction model, as the background work would but as asked work, and stores what code
  // keeps of the reply as it does, also for a unit already read in its state. For measuring extraction on units written by hand.
  "dev.extractUnit": {
    params: z.strictObject({ accountId: z.string().min(1), source: z.string().min(1), objectId: z.string().min(1) }),
    result: z.discriminatedUnion("outcome", [
      z.strictObject({
        outcome: z.literal("read"),
        // The statements the model listed.
        proposed: COUNT_SCHEMA,
        // Those that passed every check made in code, in the reply's order, as code read them.
        passed: z.array(
          z.strictObject({
            // The line's number in the unit, from 1.
            line: z.int().min(1),
            speechAct: z.enum(["states", "decides", "commits", "reports"]),
            // An item by the key people name it by, or null for a decision on a question no known item covers.
            subject: z.string().min(1).nullable(),
            predicate: z.enum(["owner", "status", "due_date", "decision"]),
            // The owner's name now, the status's category, the day as YYYY-MM-DD, or the decision's sentence.
            value: z.string()
          })
        ),
        // The claims stored of them: a decision's too, on its topic.
        stored: COUNT_SCHEMA,
        // How many statements each check dropped.
        dropped: z.strictObject({
          not_a_line: COUNT_SCHEMA,
          quote: COUNT_SCHEMA,
          speech_act: COUNT_SCHEMA,
          subject: COUNT_SCHEMA,
          owner: COUNT_SCHEMA,
          due_date: COUNT_SCHEMA,
          decision_words: COUNT_SCHEMA,
          status: COUNT_SCHEMA,
          duplicate: COUNT_SCHEMA
        })
      }),
      // The model was asked and its reply gave nothing code could read, or the provider refused the request.
      z.strictObject({ outcome: z.literal("unanswered"), why: z.enum(["unreadable", "refused", "bad_request"]) }),
      // Nothing was asked: the object or its unit is gone, the object is in no unit (a person) or its unit is an item's own, a direct
      // message's or too long, no model serves the role, its account is on its way out, or the unit changed while the model read it.
      z.strictObject({
        outcome: z.literal("skipped"),
        why: z.enum(["gone", "not_read", "direct_message", "too_long", "no_model", "being_removed", "superseded"])
      })
    ]),
    window: false,
    dev: true
  },
  // Puts two decisions on one question to the model that judges whether the later replaces the earlier, as the background
  // reading does, and answers with what code made of its reply. For measuring the verdict on pairs written by hand.
  "dev.judgeDecisions": {
    params: z.strictObject({
      // The question both decide, as a topic is called.
      question: z.string().min(1).max(300),
      // The earlier decision, then the later: each the line it was written in, and its day.
      older: DECISION_SIDE_SCHEMA,
      newer: DECISION_SIDE_SCHEMA
    }),
    result: z.discriminatedUnion("outcome", [
      // What code keeps of the verdict: compatible wherever a quote of the reply does not stand in its line.
      z.strictObject({ outcome: z.literal("judged"), verdict: z.enum(DECISION_VERDICTS), quotesFound: z.boolean() }),
      // The model was asked and its reply gave nothing code could read, or the provider refused the request.
      z.strictObject({ outcome: z.literal("unanswered"), why: z.enum(["unreadable", "refused", "bad_request"]) }),
      // Nothing was asked: no model serves the verdict's role.
      z.strictObject({ outcome: z.literal("skipped"), why: z.literal("no_model") })
    ]),
    window: false,
    dev: true
  },
  // The units of an account that the reading for claims reads, oldest first by the time of their newest version, each named by an object
  // it holds as dev.extractUnit takes one: for having every unit of a loaded workspace read once, in the order it reached its state.
  "dev.listUnits": {
    params: z.strictObject({ accountId: z.string().min(1) }),
    result: z.strictObject({ units: z.array(z.strictObject({ source: z.string().min(1), objectId: z.string().min(1) })) }),
    window: false,
    dev: true
  },
  // Packs the hits of a search as the fast path packs its own, with the records they bring and the marks they carry, and asks no model:
  // for showing a model outside the core what the product adds to those hits.
  "dev.packEvidence": {
    params: z.strictObject({
      // The hits in their order, as search.query answers them: each chunk's id and the legs that found it.
      hits: z.array(z.strictObject({ chunkId: z.string().min(1), legs: z.array(SEARCH_LEG_SCHEMA).min(1) })).max(50),
      // How each leg of that search ended.
      legs: LEG_STATUSES_SCHEMA,
      // Whether an excerpt that states a decision a later written one replaced is marked; the core's own setting when left out.
      replacedDecisionMarks: z.boolean().optional(),
      // Whether a decision's record lists the proposals still open after it, and so joins while one is; the core's own when left out.
      spokenInRecords: z.boolean().optional(),
      // How many excerpts the pack may hold, records included: the fast path's own eight when left out, so that an evaluation can show
      // every hit beside the records they bring.
      mostExcerpts: z.int().min(1).max(12).optional()
    }),
    result: z.strictObject({
      // In the pack's order and under its numbers: the hits' chunks, then the records they brought.
      excerpts: z
        .array(
          z.strictObject({
            n: z.int().min(1).max(12),
            // A hit's chunk, the record of an issue or a pull request a hit names, or the record of a topic whose decision a hit states.
            kind: z.enum(["hit", "item_record", "topic_record"]),
            // The chunk a hit is cut from, or the chunk a record is cited as.
            chunkId: z.string().min(1),
            // The label as the checks read it, without its number.
            label: z.string(),
            // What the label line the model reads adds after the label, such as the mark of a replaced value; empty for none.
            marks: z.string(),
            text: z.string(),
            // Whether the pack had no room for all of the chunk's text.
            cut: z.boolean()
          })
        )
        .max(12),
      // The evidence block as the fast path's request to its model holds it.
      evidence: z.string(),
      // The hits that were not packed, in their order: a hit whose chunk changed since it was cut, a hit beside one that changed, every
      // hit where none was found by key or by word while the search by word ended well and answer.withdraw is off, and a hit the pack
      // had no room for.
      dropped: z.array(z.strictObject({ chunkId: z.string().min(1), why: z.enum(["changed", "source_stale", "nothing_found", "no_room"]) }))
    }),
    window: false,
    dev: true
  },
  // Ranks a question's chunks as an answer's search does, and fills the evidence from them as the fast path would, asking no model but the
  // embedding of the question: for measuring what the ranking puts before an answer's model. Nothing of it is stored.
  "dev.rankEvidence": {
    params: z.strictObject({ question: z.string().min(1).max(2_000).refine(saysSomething) }),
    result: z.strictObject({
      // The first chunks in the ranking's order, each with why it stands there.
      hits: z
        .array(
          z.strictObject({
            chunkId: z.string().min(1),
            // Its place in the ranking, from 1.
            rank: z.int().min(1).max(MOST_RANKED),
            // The legs that found it.
            found: z.array(z.enum(RANK_LEGS)).min(1),
            // Whether the question names its item by key: such chunks come first.
            named: z.boolean(),
            // Whether it settles something: true where a reading found a statement in it or it is an issue's or a pull request's own
            // record, false where a reading found none, null where it was not read. Only false puts it behind the others.
            settled: z.boolean().nullable(),
            // The cosine of its own vector with the question's, and of its nearest note's; null where it has none.
            own: z.number().nullable(),
            note: z.number().nullable(),
            // What it is ordered by in its group, unless it is reserved: the reciprocal ranks of its places by meaning and by word, added.
            score: z.number(),
            // Whether it is one of the first three a hybrid search of the words and the chunks' own vectors gives, which follow the
            // chunks the question names whatever they settle.
            reserved: z.boolean()
          })
        )
        .max(MOST_RANKED),
      legs: LEG_STATUSES_SCHEMA,
      // The chunks the evidence was filled with, in its order: what an answer's model would be shown.
      shown: z.array(z.string().min(1)).max(MOST_RANKED),
      // How many hits' chunks the fill read, and how many of those were gone or changed since they were cut.
      opened: COUNT_SCHEMA,
      stale: COUNT_SCHEMA,
      // What the ranking took, without the wait for the question's vector.
      rankMs: z.number().nonnegative()
    }),
    window: false,
    dev: true
  },
  // Runs an answer's deeper search on a question at once, as asked work, with no fast path before it and so no first excerpts, and with
  // the tools named: for measuring that search on its own. Nothing of it is stored but the record of what was read and the meter's rows.
  "dev.deepAnswer": {
    params: z.strictObject({
      question: z.string().min(1).max(2_000).refine(saysSomething),
      // Each once. Without timeline, the fact timeline has no part in what the tools show: no record, and no excerpt marked as
      // stating a value or a decision that a later one replaced.
      tools: z
        .array(z.enum(TRAIL_TOOLS))
        .min(1)
        .refine((tools) => new Set(tools).size === tools.length)
    }),
    result: z.strictObject({
      // What the record of what was read and the meter's rows name the run by; no answer is stored under it.
      answerId: ANSWER_ID_SCHEMA,
      state: z.enum(ANSWER_OUTCOMES).exclude(["cancelled"]),
      // Why nothing is recorded, for a run that ended as not_recorded; deep_unavailable where the model for deep answers cannot be
      // offered tools. Null for any other.
      reason: ABSTAIN_REASON_SCHEMA.nullable(),
      // What the provider failed with, for a run that ended as failed; null for any other. A failure of the core's own fails the call.
      error: ANSWER_ERROR_SCHEMA.exclude(["internal", "interrupted"]).nullable(),
      // As answer.get gives an answer's.
      lines: z.array(ANSWER_LINE_SCHEMA),
      citations: z.array(CITATION_SCHEMA),
      trail: z.array(TRAIL_STEP_SCHEMA),
      // The calls made for it, in the order the meter kept them.
      calls: z.array(METERED_CALL_SCHEMA),
      // From its start to its end, by the core's clock.
      ms: z.number().nonnegative()
    }),
    window: false,
    dev: true
  },
  // The calls made for an answer, in the order the cost meter kept them, a call an open breaker turned away left out; none for an id no
  // answer has. The embedding of the question for its first search names no answer, and is not among them.
  "dev.answerCalls": {
    params: ANSWER_REF_SCHEMA,
    result: z.strictObject({ calls: z.array(METERED_CALL_SCHEMA) }),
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
