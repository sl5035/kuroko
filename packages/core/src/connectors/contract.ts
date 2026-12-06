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

const envelope = {
  /** The system the object lives in: "slack", "linear", "github", "gdrive", "notion", "localfs", "meeting". */
  source: z.string().min(1),
  /** Unique within its source and account, and stable for the object's life. */
  objectId: z.string().min(1),
  /** The source's own name for this version. Later versions of an object must sort after earlier ones, code point by code point. */
  sourceVersion: z.string().min(1),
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

function isPersonRef(source: string, ref: string): boolean {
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

/** An item the connector could not turn into an event; `reason` is a short code, never content. */
export interface ItemFailure {
  source: string
  kind: string
  objectId: string
  reason: string
}

/** Events and the cursor that follows them. Ingest stores both in one transaction. */
export interface Batch {
  events: SourceEvent[]
  cursor: Cursor
  failures: ItemFailure[]
}

/** A sync run reads changes up to `end`, fixed when the run starts, so a busy source cannot keep it running forever. */
export interface SyncWindow {
  end: string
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
}

/** Turns one source's API into events. A connector never chunks, embeds, extracts or touches the store. */
export interface Connector {
  readonly source: string
  readonly capabilities: ConnectorCapabilities
  /** The streams this account has, each with its own cursor: a channel, a repository, a calendar. */
  streams(): Promise<string[]>
  /** Yields events and checkpoints from where the cursor left off, and stops at the window's end. */
  sync(stream: string, cursor: Cursor | null, window: SyncWindow): AsyncIterable<Batch>
  /** Every current object id, for finding deletions the source never announced. */
  listIds?(stream: string): AsyncIterable<string>
  /** Live events, when the source can push without a public address. */
  subscribe?(onBatch: (batch: Batch) => Promise<void>): Subscription
}
