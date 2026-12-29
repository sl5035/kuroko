import { describeIssues } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import type { z } from "zod"
import {
  EVENT_KINDS,
  fieldChangeSchema,
  PAYLOAD_SCHEMAS,
  personRef,
  progressThrough,
  sourceEventSchema,
  STATUS_CATEGORIES,
  type Batch,
  type CheckResult,
  type CodeCommit,
  type CodeReader,
  type Connector,
  type ConnectorCapabilities,
  type Container,
  type Cursor,
  type EventKind,
  type GoneItem,
  type IdPage,
  type ItemFailure,
  type ItemRef,
  type PushHandlers,
  type Reading,
  type ReadProgress,
  type SourceEvent,
  type Subscription,
  type SyncWindow,
  type Visibility
} from "../../src/connectors/contract"

const AT = "2026-10-10T09:00:00.000Z"

/** A change of status as a source that gives no id and no category writes it. */
const CHANGE = { field: "status", from: "Todo", to: "In Progress", at: AT, actorRef: null }

/** What an issue and a pull request both hold, with nothing beside their fields. */
const TRACKED = {
  url: "https://tracker.example.test/issue-1",
  createdAt: AT,
  authorName: "Theo Brandt",
  key: "ENG-142",
  title: "Rotate the signing keys",
  text: "The keys expire at the end of the quarter.",
  containerId: "team-platform",
  fields: { status: "In Progress", assignee: "Theo Brandt" },
  changes: []
}

/** A document as every source wrote it before a document could have fields. */
const DOCUMENT = {
  url: "https://docs.example.test/doc-1",
  createdAt: AT,
  authorName: "Maya Okafor",
  title: "Launch plan",
  text: "We launch in two steps.",
  containerId: null
}

/** A person of whom the source says everything it can. */
const PERSON = {
  url: "https://tracker.example.test/people/u-maya",
  createdAt: AT,
  displayName: "Maya Okafor",
  handle: "maya",
  email: "maya@example.test",
  bot: false
}

/** The event of that person, as their source's connector yields it. */
const PERSON_EVENT = {
  source: "linear",
  kind: "person",
  objectId: "linear:user:u-maya",
  sourceVersion: AT,
  op: "upsert",
  via: "poll",
  occurredAt: AT,
  actorRef: null,
  visibility: "public",
  payload: PERSON
}

/** Where a value breaks a schema and how; the empty string when it fits. */
function faultOf(schema: z.ZodType, value: unknown): string {
  const parsed = schema.safeParse(value)
  return parsed.success ? "" : describeIssues(parsed.error)
}

async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = []
  for await (const item of items) collected.push(item)
  return collected
}

describe("the kinds of event", () => {
  test("are seven: the six that are cut into chunks, and the person", () => {
    expect(EVENT_KINDS).toEqual(["message", "issue", "pull_request", "comment", "document", "transcript_segment", "person"])
  })
})

describe("the status categories", () => {
  test("are five, the same for every source", () => {
    expect(STATUS_CATEGORIES).toEqual(["backlog", "todo", "started", "done", "canceled"])
  })
})

describe("a change", () => {
  test("takes the source's ids and categories, set, null or left out, and refuses an empty id, a sixth category and an unknown key", () => {
    const set = { ...CHANGE, fromRef: "state-todo", toRef: "state-started", fromCategory: "todo", toCategory: "started" }
    const first = { ...CHANGE, from: null, fromRef: null, fromCategory: null, toRef: "state-started", toCategory: "started" }
    const last = { ...CHANGE, to: null, fromRef: "state-todo", fromCategory: "todo", toRef: null, toCategory: null }

    expect([CHANGE, set, first, last].map((change) => fieldChangeSchema.parse(change))).toEqual([CHANGE, set, first, last])
    expect(faultOf(fieldChangeSchema, { ...CHANGE, fromRef: "" })).toBe("fromRef: too_small")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, toRef: "" })).toBe("toRef: too_small")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, fromCategory: "in_progress" })).toBe("fromCategory: invalid_value")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, toCategory: "in_progress" })).toBe("toCategory: invalid_value")
    expect(faultOf(fieldChangeSchema, { ...CHANGE, toName: "In Progress" })).toBe("(root): unrecognized_keys")
  })

  // A source with one owner writes a reassignment as one change; a source with several writes one for each person.
  test("of owner names a person and their id on each side, or on one side with null on the other", () => {
    const reassigned = {
      field: "assignee",
      from: "Maya Okafor",
      to: "Theo Brandt",
      at: AT,
      actorRef: "linear:user:u-maya",
      fromRef: "linear:user:u-maya",
      toRef: "linear:user:u-theo"
    }
    const joined = { field: "assignee", from: null, to: "Priya Raman", at: AT, actorRef: null, fromRef: null, toRef: "github:user:502" }
    const left = { field: "assignee", from: "Priya Raman", to: null, at: AT, actorRef: null, fromRef: "github:user:502", toRef: null }

    expect([reassigned, joined, left].map((change) => fieldChangeSchema.parse(change))).toEqual([reassigned, joined, left])
  })
})

describe("what an item carries beside its fields", () => {
  test.each([
    ["an issue", PAYLOAD_SCHEMAS.issue],
    ["a pull request", PAYLOAD_SCHEMAS.pull_request]
  ])("%s takes the ids of its current values and the category of its state, and refuses what is neither", (_item, schema) => {
    const whole = {
      ...TRACKED,
      refs: { assignee: ["linear:user:u-theo", "linear:user:u-maya"], status: "state-started" },
      statusCategory: "started"
    }
    const unplaced = { ...TRACKED, refs: {}, statusCategory: null }
    // An item nobody is assigned to may say so with an empty list.
    const unassigned = { ...TRACKED, refs: { assignee: [] } }

    expect([TRACKED, whole, unplaced, unassigned].map((payload) => schema.parse(payload))).toEqual([TRACKED, whole, unplaced, unassigned])
    expect(faultOf(schema, { ...TRACKED, refs: { lead: "linear:user:u-maya" } })).toBe("refs: unrecognized_keys")
    expect(faultOf(schema, { ...TRACKED, refs: { assignee: [""] } })).toBe("refs.assignee.0: too_small")
    expect(faultOf(schema, { ...TRACKED, refs: { assignee: "linear:user:u-theo" } })).toBe("refs.assignee: invalid_type")
    expect(faultOf(schema, { ...TRACKED, refs: { status: "" } })).toBe("refs.status: too_small")
    expect(faultOf(schema, { ...TRACKED, refs: { status: ["state-started"] } })).toBe("refs.status: invalid_type")
    expect(faultOf(schema, { ...TRACKED, statusCategory: "open" })).toBe("statusCategory: invalid_value")
  })

  test("a document takes fields and the same beside them, still fits with none of it, and refuses a history and a key", () => {
    const project = {
      ...DOCUMENT,
      fields: { status: "In Progress", lead: "Maya Okafor", targetDate: "2026-11-14", progress: 0.4, paused: false, health: null },
      refs: { status: "state-started" },
      statusCategory: "started"
    }

    expect([DOCUMENT, project].map((payload) => PAYLOAD_SCHEMAS.document.parse(payload))).toEqual([DOCUMENT, project])
    expect(faultOf(PAYLOAD_SCHEMAS.document, { ...DOCUMENT, changes: [] })).toBe("(root): unrecognized_keys")
    expect(faultOf(PAYLOAD_SCHEMAS.document, { ...DOCUMENT, key: "ENG-142" })).toBe("(root): unrecognized_keys")
  })
})

describe("how far a read through a stretch of time has got", () => {
  test("counts from the start towards the end, either way in time, and never past either", () => {
    expect(progressThrough(1_000, 1_250, 2_000)).toEqual({ done: 250, total: 1_000 })
    expect(progressThrough(2_000, 1_250, 1_000)).toEqual({ done: 750, total: 1_000 })
    expect([progressThrough(1_000, 900, 2_000), progressThrough(1_000, 2_100, 2_000)]).toEqual([
      { done: 0, total: 1_000 },
      { done: 1_000, total: 1_000 }
    ])
  })

  test("says nothing of a stretch of no length, or of a time that is no moment", () => {
    expect(progressThrough(1_000, 1_000, 1_000)).toBeUndefined()
    expect(progressThrough(Number.NaN, 1_000, 2_000)).toBeUndefined()
    expect(progressThrough(1_000, Number.NaN, 2_000)).toBeUndefined()
  })
})

describe("a person", () => {
  test("takes a name and whether it is a bot, and a handle, an email, a link and a creation time or null for each", () => {
    const login = { url: null, createdAt: null, displayName: "maya-okafor", handle: null, email: null, bot: true }

    expect([PERSON, login].map((payload) => PAYLOAD_SCHEMAS.person.parse(payload))).toEqual([PERSON, login])
  })

  // What a source does not say of a person is null, never an empty text; and a person wrote nothing, so it has no author and no text.
  test("refuses an author, a text, a name, a handle or an email that is empty, and a person not said to be a bot or not", () => {
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, authorName: "Maya Okafor" })).toBe("(root): unrecognized_keys")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, text: "Leads the platform team." })).toBe("(root): unrecognized_keys")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, displayName: "" })).toBe("displayName: too_small")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, displayName: null })).toBe("displayName: invalid_type")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, handle: "" })).toBe("handle: too_small")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, email: "" })).toBe("email: too_small")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, bot: undefined })).toBe("bot: invalid_type")
  })

  test("refuses a link that is no link, and a creation time that is not of the form every time has", () => {
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, url: "not a link" })).toBe("url: invalid_format")
    expect(faultOf(PAYLOAD_SCHEMAS.person, { ...PERSON, createdAt: "2026-10-10T09:00:00Z" })).toBe("createdAt: invalid_format")
  })

  test("alone may leave open when it was created: an object of every other kind must say", () => {
    const open = EVENT_KINDS.filter((kind) => PAYLOAD_SCHEMAS[kind].shape.createdAt.safeParse(null).success)

    expect(open).toEqual(["person"])
  })
})

describe("personRef", () => {
  test("is the id of a person: their source, then `user`, then the source's own id for them", () => {
    expect(personRef("linear", "u1")).toBe("linear:user:u1")
    expect(personRef("github", "501")).toBe("github:user:501")
  })
})

describe("an event of a person", () => {
  test("fits under the person's id, also when the source's own id holds a colon", () => {
    const colon = { ...PERSON_EVENT, objectId: "linear:user:team:u-maya" }

    expect(PERSON_EVENT.objectId).toBe(personRef("linear", "u-maya"))
    expect([PERSON_EVENT, colon].map((event) => sourceEventSchema.parse(event))).toEqual([PERSON_EVENT, colon])
  })

  test.each(["u-maya", "linear:user:", "github:user:u-maya", " linear:user:u-maya"])(
    "is no event under the id %j, which is not the id of a person of its source",
    (objectId) => {
      expect(faultOf(sourceEventSchema, { ...PERSON_EVENT, objectId })).toBe("objectId: custom")
    }
  )

  test.each(["tombstone", "absent"])("is held to the same id when it is a removal, with the op %s", (op) => {
    const removal = { ...PERSON_EVENT, op, payload: null }

    expect(sourceEventSchema.parse(removal)).toEqual(removal)
    expect(faultOf(sourceEventSchema, { ...removal, objectId: "u-maya" })).toBe("objectId: custom")
  })

  test("leaves an event of another kind free in its id: a document may even have a person's", () => {
    const document = { ...PERSON_EVENT, kind: "document", payload: DOCUMENT }

    expect(sourceEventSchema.parse({ ...document, objectId: "doc-1" })).toEqual({ ...document, objectId: "doc-1" })
    expect(sourceEventSchema.parse(document)).toEqual(document)
  })
})

describe("a connector", () => {
  const STREAM = "team-platform"
  const ITEM: ItemRef = { objectId: "issue-2", kind: "issue" }
  /** What a source says of a credential that lacks a permission: who it acts as and what it can read all the same. */
  const CHECKED: CheckResult = {
    problem: "forbidden",
    identity: { ref: personRef("tracker", "u-maya"), name: "Maya Okafor" },
    missing: ["comments:read"],
    containers: [{ id: STREAM, name: "Platform", visibility: "private" }],
    expiresAt: AT
  }
  const COMMIT: CodeCommit = {
    name: "tallybrook/ledger-service",
    url: "https://github.example/tallybrook/ledger-service",
    visibility: "private",
    branch: "main",
    commit: "c1",
    committedAt: AT,
    containerRef: "R_1",
    filesRef: "t1"
  }
  const BATCH: Batch = { events: [], cursor: { page: 1 }, failures: [], resumeAt: AT }
  const PAGE: IdPage = { ids: [ITEM], cursor: { page: 1 } }
  const READING: Reading = { events: [], gone: [{ ...ITEM, how: "deleted" }], failures: [], at: AT }

  /** A made-up tracker that has every member the contract allows, those a connector may leave out among them. */
  const TRACKER: Required<Connector> = {
    source: "tracker",
    capabilities: { incremental: true, fidelity: "upsert", push: true, listed: ["issue", "comment"], pollSeconds: 30 },
    check: () => Promise.resolve(CHECKED),
    streams: () => Promise.resolve([STREAM]),
    async *sync() {
      yield BATCH
    },
    fetch: () => Promise.resolve(READING),
    async *listIds() {
      yield PAGE
    },
    subscribe: () => ({ close: () => Promise.resolve() }),
    code: {
      newest: () => Promise.resolve(COMMIT),
      files: () => Promise.resolve([{ path: "src/ledger.ts", blob: "a1", bytes: 12 }]),
      texts: () => Promise.resolve([{ blob: "a1", text: "export {}\n" }]),
      holdUntil: () => null
    }
  }

  test("with every member the contract allows answers a check, its streams, a sync, a listing of ids, a read by id and a subscription", async () => {
    const signal = new AbortController().signal
    const subscription = TRACKER.subscribe({ onEvents: () => Promise.resolve(), onGap: () => {} })

    expect(await TRACKER.check(signal)).toEqual(CHECKED)
    expect(await TRACKER.streams()).toEqual([STREAM])
    expect(await collect(TRACKER.sync(STREAM, null, { end: AT }, signal))).toEqual([BATCH])
    expect(await collect(TRACKER.listIds(STREAM, null, signal))).toEqual([PAGE])
    // An entry of a listing is what a read by id takes, as it is.
    expect(await TRACKER.fetch(STREAM, PAGE.ids, signal)).toEqual(READING)
    await expect(subscription.close()).resolves.toBeUndefined()
  })

  // An implementation may leave a signal out. A caller may not: the compiler holds every caller to hand one down.
  test("takes a signal with a check, a sync, a read by id and a listing, and none of them as optional", () => {
    expectTypeOf<Parameters<Connector["check"]>>().toEqualTypeOf<[signal: AbortSignal]>()
    expectTypeOf<Parameters<Connector["sync"]>>().toEqualTypeOf<
      [stream: string, cursor: Cursor | null, window: SyncWindow, signal: AbortSignal]
    >()
    expectTypeOf<Parameters<Required<Connector>["fetch"]>>().toEqualTypeOf<[stream: string, items: ItemRef[], signal: AbortSignal]>()
    expectTypeOf<Parameters<Required<Connector>["listIds"]>>().toEqualTypeOf<[stream: string, cursor: Cursor | null, signal: AbortSignal]>()
  })

  // A member that is widened or made optional still compiles wherever it is used: only its exact type refuses the change.
  test("has exactly the members the contract names, each of its exact type: so have its capabilities, handlers and subscription", () => {
    expectTypeOf<Connector>().toEqualTypeOf<{
      readonly source: string
      readonly capabilities: ConnectorCapabilities
      check(signal: AbortSignal): Promise<CheckResult>
      streams(): Promise<string[]>
      sync(stream: string, cursor: Cursor | null, window: SyncWindow, signal: AbortSignal): AsyncIterable<Batch>
      fetch?(stream: string, items: ItemRef[], signal: AbortSignal): Promise<Reading>
      listIds?(stream: string, cursor: Cursor | null, signal: AbortSignal): AsyncIterable<IdPage>
      subscribe?(handlers: PushHandlers): Subscription
      readonly code?: CodeReader
    }>()
    expectTypeOf<ConnectorCapabilities>().toEqualTypeOf<{
      incremental: boolean
      fidelity: "append" | "upsert" | "mirror"
      push: boolean
      listed: EventKind[]
      pollSeconds: number
    }>()
    expectTypeOf<PushHandlers>().toEqualTypeOf<{ onEvents(stream: string, reading: Reading): Promise<void>; onGap(): void }>()
    expectTypeOf<Subscription>().toEqualTypeOf<{ close(): Promise<void> }>()
  })

  test("answers a check, a sync, a read by id and a listing with exactly the shapes the contract names", () => {
    expectTypeOf<CheckResult>().toEqualTypeOf<{
      problem: "auth_failed" | "forbidden" | null
      identity: { ref: string; name: string } | null
      missing: string[]
      containers: Container[]
      expiresAt: string | null
    }>()
    expectTypeOf<Container>().toEqualTypeOf<{ id: string; name: string; visibility: Visibility }>()
    expectTypeOf<Batch>().toEqualTypeOf<{
      events: SourceEvent[]
      cursor: Cursor
      failures: ItemFailure[]
      resumeAt?: string
      progress?: ReadProgress
    }>()
    expectTypeOf<ReadProgress>().toEqualTypeOf<{ done: number; total: number }>()
    expectTypeOf<Reading>().toEqualTypeOf<{ events: SourceEvent[]; gone: GoneItem[]; failures: ItemFailure[]; at: string }>()
    expectTypeOf<GoneItem>().toEqualTypeOf<{ objectId: string; kind: EventKind; how: "deleted" | "hidden" }>()
    expectTypeOf<IdPage>().toEqualTypeOf<{ ids: ItemRef[]; cursor: Cursor }>()
    expectTypeOf<ItemRef>().toEqualTypeOf<{ objectId: string; kind: EventKind }>()
  })
})
