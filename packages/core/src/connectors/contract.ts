import { z } from "zod"

/** UTC time as a fixed-width ISO-8601 string with milliseconds, so plain string comparison orders it. */
export const isoTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, "expected YYYY-MM-DDTHH:MM:SS.sssZ")

export const VISIBILITIES = ["public", "private", "dm"] as const
export type Visibility = (typeof VISIBILITIES)[number]

const fieldValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

/** What state an item is in, the same five for every source: a connector maps its source's own states onto them. */
export const STATUS_CATEGORIES = ["backlog", "todo", "started", "done", "canceled"] as const
export type StatusCategory = (typeof STATUS_CATEGORIES)[number]
const statusCategorySchema = z.enum(STATUS_CATEGORIES)

/**
 * One change the source itself recorded. `changes` keeps the source's order and holds the whole history or only what is new:
 * a reader takes the union over the stored versions, and an item's text shows those of its newest version alone.
 */
export const fieldChangeSchema = z.strictObject({
  field: z.string().min(1),
  /** Each side of an owner change names one person at most: one change for a reassignment, or one for each person who joins or leaves. */
  from: z.string().nullable(),
  to: z.string().nullable(),
  at: isoTimeSchema,
  actorRef: z.string().nullable(),
  /** The source's own id for the value on each side: a person's id for an assignee, the state's id for a status. */
  fromRef: z.string().min(1).nullable().optional(),
  toRef: z.string().min(1).nullable().optional(),
  /** For a change of status, the category of the state on each side. */
  fromCategory: statusCategorySchema.nullable().optional(),
  toCategory: statusCategorySchema.nullable().optional()
})

/** The source's own ids for the current values in `fields`. They are never printed into the item's text. */
const refsSchema = z.strictObject({
  /** The ids of the people the item is assigned to. */
  assignee: z.array(z.string().min(1)).optional(),
  /** The id of the state the item is in. */
  status: z.string().min(1).optional()
})

/** What an item that has fields may carry beside them. */
const besideFields = {
  refs: refsSchema.optional(),
  statusCategory: statusCategorySchema.nullable().optional()
}

/** What every object but a person carries: where it lives, who wrote it and when it first appeared. */
const objectBase = {
  url: z.string().url().nullable(),
  createdAt: isoTimeSchema,
  authorName: z.string().nullable()
}

/** The payload of each kind of object. A connector's whole job is to turn its source's API into these. */
export const PAYLOAD_SCHEMAS = {
  message: z.strictObject({
    ...objectBase,
    containerId: z.string().min(1),
    containerName: z.string().nullable(),
    parentId: z.string().min(1).nullable(),
    text: z.string()
  }),
  issue: z.strictObject({
    ...objectBase,
    key: z.string().min(1),
    title: z.string(),
    text: z.string(),
    containerId: z.string().nullable(),
    fields: z.record(z.string(), fieldValueSchema),
    changes: z.array(fieldChangeSchema),
    ...besideFields
  }),
  pull_request: z.strictObject({
    ...objectBase,
    key: z.string().min(1),
    title: z.string(),
    text: z.string(),
    containerId: z.string().nullable(),
    fields: z.record(z.string(), fieldValueSchema),
    changes: z.array(fieldChangeSchema),
    ...besideFields
  }),
  comment: z.strictObject({
    ...objectBase,
    parentId: z.string().min(1),
    text: z.string()
  }),
  document: z.strictObject({
    ...objectBase,
    title: z.string(),
    text: z.string(),
    containerId: z.string().nullable(),
    fields: z.record(z.string(), fieldValueSchema).optional(),
    ...besideFields
  }),
  transcript_segment: z.strictObject({
    ...objectBase,
    meetingId: z.string().min(1),
    meetingTitle: z.string().nullable(),
    seq: z.number().int().nonnegative(),
    channel: z.enum(["microphone", "system"]),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
    text: z.string()
  }),
  /** Someone a source knows, stored so that a name can be put to an id. It is never cut into a chunk. */
  person: z.strictObject({
    url: z.string().url().nullable(),
    /** When the source says the person joined; null where it does not say. */
    createdAt: isoTimeSchema.nullable(),
    displayName: z.string().min(1),
    handle: z.string().min(1).nullable(),
    /** Only an address the source vouches for; else null. */
    email: z.string().min(1).nullable(),
    bot: z.boolean()
  })
} as const

export type EventKind = keyof typeof PAYLOAD_SCHEMAS
export const EVENT_KINDS = Object.keys(PAYLOAD_SCHEMAS) as EventKind[]
export type PayloadOf<K extends EventKind> = z.output<(typeof PAYLOAD_SCHEMAS)[K]>

/**
 * The kinds of an item, whose own record says who owns it, what state it is in and when it is due. They are one object's
 * kinds: a code host turns an issue into a pull request under its number, and the two carry one shape of payload.
 */
export const ITEM_KINDS: readonly string[] = ["issue", "pull_request"] satisfies EventKind[]

const envelope = {
  /** The system the object lives in: "slack", "linear", "github", "gdrive", "notion", "localfs", "meeting". */
  source: z.string().min(1),
  /**
   * Unique within its source and account, and stable for the object's life. It names one object: content of another kind under
   * it is refused, but for an issue that its source made a pull request, which keeps its id.
   */
  objectId: z.string().min(1),
  /**
   * The source's own name for this version. Later versions of an object must sort after earlier ones, code point by code point.
   * It is never made from what the object says, a hash of it included: a name stays in the log after a deletion erased the content.
   */
  sourceVersion: z.string().min(1),
  /**
   * How the version was come by. A connector writes `backfill` until a stream's first read reaches its window, then `poll`,
   * and `push` for what was pushed; `reconcile` is written by ingest and by the runtime alone.
   */
  via: z.enum(["push", "poll", "backfill", "reconcile"]),
  /** When this version happened at the source: never the laptop's clock. */
  occurredAt: isoTimeSchema,
  actorRef: z.string().nullable(),
  visibility: z.enum(VISIBILITIES)
}

const upsertSchemas = EVENT_KINDS.map((kind) =>
  z.strictObject({ ...envelope, kind: z.literal(kind), op: z.literal("upsert"), payload: PAYLOAD_SCHEMAS[kind] })
)

/** A deletion ("tombstone") or an object that can no longer be seen ("absent"); neither carries content. */
const removalSchema = z.strictObject({
  ...envelope,
  kind: z.enum(EVENT_KINDS),
  op: z.enum(["tombstone", "absent"]),
  payload: z.null()
})

/**
 * The id of a person of a source. An event's `actorRef`, a change's `actorRef` and refs, an entry of `refs.assignee` and
 * the person's own event all use it.
 */
export function personRef(source: string, id: string): string {
  return `${source}:user:${id}`
}

/** Whether a text is the id of a person of a source, in the form `personRef` writes. */
export function isPersonRef(source: string, ref: string): boolean {
  const prefix = personRef(source, "")
  return ref.startsWith(prefix) && ref.length > prefix.length
}

/** One recorded change at a source. Events are the only thing a connector produces. */
export const sourceEventSchema = z
  .union([...upsertSchemas, removalSchema])
  // A person's event is found by the id every other event names the person by.
  .refine(({ kind, source, objectId }) => kind !== "person" || isPersonRef(source, objectId), { path: ["objectId"] })
export type SourceEvent = z.output<typeof sourceEventSchema>

/** A connector's bookmark in one stream: any JSON value the connector can resume from. */
export type Cursor = z.output<typeof cursorSchema>
export const cursorSchema = z.json()

/** An item the connector could not turn into an event, named as its event would be; `reason` is a short code, never content. */
export interface ItemFailure {
  source: string
  kind: string
  objectId: string
  reason: string
}

/**
 * How far a stream's first read has got, in whatever its source can count to the end of that read: milliseconds of the
 * history it reads, or files. `done` is at most `total`, and `total` is more than nothing.
 */
export interface ReadProgress {
  done: number
  total: number
}

/**
 * How far a read through a stretch of time has got, in milliseconds: from `start` to `reached` of the way to `end`, which lies
 * before `start` for a read that goes back in time. None for a stretch of no length, or of a time that is no moment.
 */
export function progressThrough(start: number, reached: number, end: number): ReadProgress | undefined {
  const total = Math.abs(end - start)
  if (!Number.isFinite(total) || total === 0 || !Number.isFinite(reached)) return undefined
  return { done: Math.min(total, Math.max(0, (reached - start) * Math.sign(end - start))), total }
}

/** Events and the cursor that follows them. Ingest stores both in one transaction. */
export interface Batch {
  events: SourceEvent[]
  cursor: Cursor
  failures: ItemFailure[]
  /**
   * The connector asks that the stream is not read again before this time, of the form every time has: its own pace says
   * so, not a refusal of the source.
   */
  resumeAt?: string
  /** How far the stream's first read has got with this batch; left out once a read has reached its window, or where none can tell. */
  progress?: ReadProgress
}

/** A sync run reads changes up to `end`, fixed when the run starts, so a busy source cannot keep it running forever. */
export interface SyncWindow {
  end: string
}

/** Names one object of a stream, for asking the source about it. */
export interface ItemRef {
  objectId: string
  kind: EventKind
}

/** An object the source no longer shows: `deleted` when the source says it is gone for good, `hidden` when it only cannot be seen. */
export interface GoneItem extends ItemRef {
  how: "deleted" | "hidden"
}

/** What was read outside a sync run, by id or as a pushed event: it moves no cursor. */
export interface Reading {
  /** At most one version of an object, its newest: ingest takes an event of a reading as the object as it is now. */
  events: SourceEvent[]
  /** Ingest, not the connector, writes the removal of each, from the object's newest version once the reading's events are stored. */
  gone: GoneItem[]
  failures: ItemFailure[]
  /** The source's own time for this reading, taken from its reply and no earlier than any event in it: never the laptop's clock. */
  at: string
}

/** One page of the objects a stream holds now, and the cursor a listing cut short resumes from. */
export interface IdPage {
  ids: ItemRef[]
  cursor: Cursor
}

/** Something an account can be set to read: a team, a repository, a channel, a file. */
export interface Container {
  /** What the account's configuration names it by. It stays the same when the container is renamed. */
  id: string
  name: string
  visibility: Visibility
}

/** What a source says of a credential. It holds nothing of what the credential can read but the containers' names. */
export interface CheckResult {
  /** `auth_failed`: the source refuses the credential. `forbidden`: it lacks a permission the connector needs. Null: it passed. */
  problem: "auth_failed" | "forbidden" | null
  /** Who the credential acts as: their id in the form of a person's id, and the name to show. Null when the source does not say. */
  identity: { ref: string; name: string } | null
  /** The permissions the connector needs and the credential lacks, in the source's own names for them. */
  missing: string[]
  containers: Container[]
  /** When the credential stops working, where the source says, in the form every time has. */
  expiresAt: string | null
}

/** The newest commit of a container's main branch, with what it takes to name and open a file of it. */
export interface CodeCommit {
  /** The container as people name it, as in `tallybrook/ledger-service`. */
  name: string
  /** The container's own address, with no slash at its end. */
  url: string
  visibility: Visibility
  branch: string
  commit: string
  committedAt: string
  /** The source's own ids for the container and for the commit's files, handed back to it as they came. */
  containerRef: string
  filesRef: string
}

/** A file of a commit: `blob` is the source's id for its content, which two files of one content share. */
export interface CodeEntry {
  path: string
  blob: string
  bytes: number
}

/** Reads the code a container holds. It is no stream: nothing of it becomes an event, a chunk or a vector. */
export interface CodeReader {
  /** The container's newest commit; null for a container that holds none yet. */
  newest(container: string, signal: AbortSignal): Promise<CodeCommit | null>
  /** Every file of the commit but links; null for a commit of more files than the source lists. */
  files(container: string, commit: CodeCommit, signal: AbortSignal): Promise<CodeEntry[] | null>
  /** The contents asked for, each as text or as null for one that is no text. */
  texts(commit: CodeCommit, blobs: readonly string[], signal: AbortSignal): Promise<{ blob: string; text: string | null }[]>
  /** Until when the source's own pace asks these reads to hold back, in the form every time has; null when it does not. */
  holdUntil(): string | null
}

/** What a connector that is pushed events calls. */
export interface PushHandlers {
  /** Stores the events of one stream. The connector acknowledges them to its source only once this has resolved. */
  onEvents(stream: string, reading: Reading): Promise<void>
  /** Called each time the connection is up again after it was down: what was sent meanwhile is lost, so every stream is polled. */
  onGap(): void
}

export interface Subscription {
  close(): Promise<void>
}

export interface ConnectorCapabilities {
  /** Whether sync can resume from a cursor instead of re-reading everything. */
  incremental: boolean
  /** append: items never change; upsert: items change; mirror: the full set is re-read and what is missing is gone. */
  fidelity: "append" | "upsert" | "mirror"
  /** Whether the source can push live events over a connection Kuroko opens. */
  push: boolean
  /**
   * The kinds `listIds` names, the same for every stream: a stream stores an object of such a kind only if its own listing
   * names it. An object of another kind is never judged missing.
   */
  listed: EventKind[]
  /** The shortest wait worth keeping between two polls of a stream, in seconds. */
  pollSeconds: number
}

/**
 * Turns one source's API into events. A connector never chunks, embeds, extracts or touches the store. The signal a read is
 * handed calls it off, as when the core stops or the account is paused or removed: it is no time limit.
 */
export interface Connector {
  /** The `source` of every event the connector yields, where it has `fetch`, `listIds` or `subscribe`: their items name none. */
  readonly source: string
  readonly capabilities: ConnectorCapabilities
  /**
   * Asks the source what is wrong with the credential, who it acts as and what can be chosen. A refused or under-permitted
   * credential is an answer, not a failure: only a source that cannot be asked makes this reject.
   */
  check(signal: AbortSignal): Promise<CheckResult>
  /** The streams this account reads, each with its own cursor, mapped from the containers it chose: no request is made for them. */
  streams(): Promise<string[]>
  /** Yields events and checkpoints from where the cursor left off, and stops at the window's end. */
  sync(stream: string, cursor: Cursor | null, window: SyncWindow, signal: AbortSignal): AsyncIterable<Batch>
  /**
   * The items as they are now: an event for one the source shows, an entry of `gone` for one it does not, and a failure for
   * one it cannot read.
   */
  fetch?(stream: string, items: ItemRef[], signal: AbortSignal): Promise<Reading>
  /**
   * Every current object of the kinds in `capabilities.listed`, in the same scope sync reads but whatever the account's `since`:
   * a stored object that a listing left out would look missing. A page's cursor resumes after it.
   */
  listIds?(stream: string, cursor: Cursor | null, signal: AbortSignal): AsyncIterable<IdPage>
  /** Live events, when the source can push without a public address. */
  subscribe?(handlers: PushHandlers): Subscription
  /** Reads the code of the account's containers, where they hold any. */
  readonly code?: CodeReader
}
