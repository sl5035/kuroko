import { z } from "zod"
import {
  type CheckResult,
  type Connector,
  type Cursor,
  EVENT_KINDS,
  type GoneItem,
  type ItemFailure,
  type ItemRef,
  personRef,
  sourceEventSchema,
  type SourceEvent
} from "../connectors/contract"
import {
  AuthFailedError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  StreamGoneError,
  UnavailableError
} from "../connectors/errors"
import type { ConnectorEntry } from "../connectors/registry"
import type { Http } from "../platform/http"

export interface ExampleConnectorOptions {
  http: Http
  /** The account's token. A read asks for it before its first request, and passes on what this rejects with. */
  token(): Promise<string>
  /** The streams to read, by name. */
  streams: readonly string[]
  /** Where requests go in place of the example source's own address. */
  baseUrl?: string
}

/** The one host of the example source's own address. */
export const EXAMPLE_HOSTS: readonly string[] = ["api.example.test"]

const SOURCE = "example"
const INVALID_ITEM = "invalid_item"
const UNKNOWN = "unknown"

/** The version says which build wrote a cursor: one of another shape or version is not read, and counts as none. */
const cursorSchema = z.strictObject({ v: z.literal(1), page: z.int().nonnegative(), caughtUp: z.boolean() })
const listCursorSchema = z.strictObject({ v: z.literal(1), page: z.int().nonnegative(), more: z.boolean() })

// What the example source sends. A reply is read with `z.object`: a member it gains is the source growing, not drift.
const itemSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(EVENT_KINDS),
  version: z.string().min(1),
  changedAt: z.string(),
  state: z.enum(["live", "deleted", "hidden"]),
  payload: z.unknown()
})
const pageSchema = z.object({ items: z.array(z.unknown()), more: z.boolean() })
const idPageSchema = z.object({ ids: z.array(z.object({ id: z.string().min(1), kind: z.enum(EVENT_KINDS) })), more: z.boolean() })
const meSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  containers: z.array(z.object({ id: z.string().min(1), name: z.string(), private: z.boolean() }))
})
const missingSchema = z.object({ missing: z.array(z.string()) })
// What an item of the wrong shape still says of itself, to name its failure by; one that is no object at all says nothing.
const labelSchema = z.string().min(1).catch(UNKNOWN)
const labelsSchema = z.object({ id: labelSchema, kind: labelSchema }).catch({ id: UNKNOWN, kind: UNKNOWN })
// When a reply says it was sent, in the one form HTTP writes today. A text of that form that names no time is refused too.
const sentAtSchema = z
  .string()
  .regex(/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/)
  .transform((text) => Date.parse(text))
  .pipe(z.number())

const OPS = { live: "upsert", deleted: "tombstone", hidden: "absent" } as const

/**
 * A connector to a made-up source that is read over HTTP, small enough to read whole. It keeps the contract, so the
 * shared suite's own tests and the recorder's run on it in place of a real source's connector.
 */
export function createExampleConnector({ http, token, streams, baseUrl }: ExampleConnectorOptions): Connector {
  const base = baseUrl ?? `https://${EXAMPLE_HOSTS[0]}`

  /** Sends one read and returns the response of a status this source answers a read with; throws the typed error of any other. */
  async function get(path: string, signal: AbortSignal, answers: readonly number[] = [200]): Promise<Response> {
    const response = await http.fetch(`${base}${path}`, { headers: { authorization: `Bearer ${await token()}` }, signal })
    if (answers.includes(response.status)) return response
    if (response.status === 401) throw new AuthFailedError()
    if (response.status === 403) throw new ForbiddenError()
    if (response.status === 404) throw new StreamGoneError()
    if (response.status === 429) throw new RateLimitedError(http.rateLimit(new URL(base).host).retryAt)
    // The example's own shortcut, and no pattern for a real connector: every other status counts as the source not answering.
    throw new UnavailableError()
  }

  /** The body of a reply read by its schema, or SchemaDriftError with where it did not fit. */
  async function parsed<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    const result = schema.safeParse(await jsonOf(response))
    if (!result.success) throw new SchemaDriftError(result.error.issues[0]?.path.join(".") || "(root)")
    return result.data
  }

  /** An item as an event, or the failure that names it when it does not fit. */
  function eventOf(item: unknown, via: SourceEvent["via"]): SourceEvent | ItemFailure {
    const read = itemSchema.safeParse(item)
    const event = !read.success
      ? undefined
      : sourceEventSchema.safeParse({
          source: SOURCE,
          objectId: read.data.id,
          kind: read.data.kind,
          op: OPS[read.data.state],
          sourceVersion: read.data.version,
          via,
          occurredAt: read.data.changedAt,
          actorRef: null,
          visibility: "public",
          payload: read.data.state === "live" ? read.data.payload : null
        }).data
    if (event !== undefined) return event
    const { id, kind } = labelsSchema.parse(item)
    return { source: SOURCE, kind, objectId: id, reason: INVALID_ITEM }
  }

  return {
    source: SOURCE,
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: ["message", "issue"], pollSeconds: 60 },
    async check(signal): Promise<CheckResult> {
      const nothing = { identity: null, missing: [], containers: [], expiresAt: null }
      const response = await get("/v1/me", signal, [200, 401, 403])
      if (response.status === 401) return { problem: "auth_failed", ...nothing }
      if (response.status === 403) return { problem: "forbidden", ...nothing, missing: (await parsed(response, missingSchema)).missing }
      const me = await parsed(response, meSchema)
      return {
        problem: null,
        identity: { ref: personRef(SOURCE, me.id), name: me.name },
        missing: [],
        containers: me.containers.map(({ id, name, private: hidden }) => ({ id, name, visibility: hidden ? "private" : "public" })),
        expiresAt: null
      }
    },
    streams: () => Promise.resolve([...streams]),
    async *sync(stream, cursor, window, signal) {
      const from = cursorSchema.safeParse(cursor).data ?? { v: 1, page: 0, caughtUp: false }
      for (let page = from.page; ; page++) {
        const { items, more } = await parsed(await get(`/v1/streams/${encodeURIComponent(stream)}/pages/${page}`, signal), pageSchema)
        const read = items.map((item) => eventOf(item, from.caughtUp ? "poll" : "backfill"))
        const events = read.filter((one) => "op" in one)
        const due = events.filter((event) => event.occurredAt <= window.end)
        const failures = read.filter((one) => "reason" in one)
        // A page that reaches past the window is read again by the next run: the cursor stays before it.
        if (due.length < events.length) {
          if (due.length > 0) yield { events: due, cursor: { v: 1, page, caughtUp: from.caughtUp }, failures }
          return
        }
        yield { events, cursor: { v: 1, page: more ? page + 1 : page, caughtUp: from.caughtUp || !more }, failures }
        if (!more) return
      }
    },
    async fetch(_stream, items, signal) {
      const events: SourceEvent[] = []
      const gone: GoneItem[] = []
      const failures: ItemFailure[] = []
      let at = 0
      for (const { objectId, kind } of items) {
        const response = await get(`/v1/items/${encodeURIComponent(objectId)}`, signal, [200, 404, 410])
        const sentAt = sentAtSchema.safeParse(response.headers.get("date"))
        if (!sentAt.success) throw new SchemaDriftError("headers.date")
        at = Math.max(at, sentAt.data)
        if (response.status !== 200) gone.push({ objectId, kind, how: response.status === 410 ? "deleted" : "hidden" })
        else {
          const one = eventOf(await jsonOf(response), "poll")
          if ("reason" in one) failures.push({ ...one, kind, objectId })
          else events.push(one)
        }
      }
      // The later of the source's own time and the newest version it showed: its clock has whole seconds.
      const newest = Math.max(at, ...events.map((event) => Date.parse(event.occurredAt)))
      return { events, gone, failures, at: new Date(newest).toISOString() }
    },
    async *listIds(stream, cursor, signal) {
      const from = listCursorSchema.safeParse(cursor).data ?? { v: 1, page: 0, more: true }
      // The cursor of the last page says that none follows: the source is not asked for a page it does not have.
      if (!from.more) return
      for (let page = from.page; ; page++) {
        const { ids, more } = await parsed(await get(`/v1/streams/${encodeURIComponent(stream)}/ids/${page}`, signal), idPageSchema)
        yield { ids: ids.map(({ id, kind }): ItemRef => ({ objectId: id, kind })), cursor: { v: 1, page: page + 1, more } satisfies Cursor }
        if (!more) return
      }
    }
  }
}

/** The example source as an entry of a registry, where it stands in for the fixture source: its token is that source's one slot. */
export const EXAMPLE_ENTRY: ConnectorEntry<"fixture"> = {
  hosts: EXAMPLE_HOSTS,
  rateProfile: null,
  optionsSchema: z.strictObject({}),
  build: ({ http, secret, config, baseUrl }) =>
    createExampleConnector({ http, token: () => secret("token"), streams: config.containers, baseUrl })
}

/** A reply's body as JSON, or undefined, which no JSON text gives, for a body that is not JSON. */
async function jsonOf(response: Response): Promise<unknown> {
  const body = await response.text()
  try {
    return JSON.parse(body)
  } catch {
    // The parser's message quotes the body, so it is dropped: what is undefined then fits no schema and is no item.
    return undefined
  }
}
