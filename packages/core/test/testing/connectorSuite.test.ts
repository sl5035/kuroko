import { describe, expect, test } from "vitest"
import { z } from "zod"
import { type Connector, sourceEventSchema, type SourceEvent, type SyncWindow } from "../../src/connectors/contract"
import { KurokoError } from "../../src/platform/errors"
import { HostNotAllowedError } from "../../src/platform/http"
import {
  type ConnectorSubject,
  connectorSuite,
  type RecordedExchange,
  type RecordedVersion,
  type TestPlatform,
  UnrecordedRequestError
} from "../../src/testing/index"
import { SuiteCheckError } from "../../src/testing/suiteBench"
import { at, issue, message, NOTHING_TO_CHECK, removal } from "../ingest/support"
import { ABSENCE, allPassed, ALWAYS, DELETION, EDIT, outcomeOf, outcomes, PASSED } from "./support"

const [TWICE, STOPPED, RESUMES, WINDOW, SCHEMA, HOSTS, UNREADABLE, AHEAD, ONLY_READS, OWN_SOURCE, DECLARED] = ALWAYS

const HOST = "api.example.test"

const FIRST = message("m1", { text: "The rollout starts on Monday." })
const EDITED = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
const DOOMED = message("m2", { createdAt: at(1) })
const HIDDEN = message("m3", { createdAt: at(2) })
const TICKET = issue("issue-1", { createdAt: at(3) })

/** A made-up source as its recording shows it: each stream's pages, oldest first. One message is edited, one deleted, one lost. */
const PAGES: Record<string, SourceEvent[][]> = {
  chat: [[FIRST, DOOMED], [HIDDEN, EDITED], [removal("tombstone", DOOMED, at(6))], [removal("absent", HIDDEN, at(7))]],
  tracker: [[TICKET]]
}

function versionOf({ source, objectId, sourceVersion }: SourceEvent): RecordedVersion {
  return { source, objectId, sourceVersion }
}

const CONTENTS = {
  at: at(60),
  // After the first four things happened, and before the edit, the deletion and the loss.
  during: at(4),
  holds: Object.values(PAGES).flat(2).map(versionOf),
  edited: [versionOf(EDITED)],
  deleted: [{ source: "slack", objectId: "m2" }],
  missing: [{ source: "slack", objectId: "m3" }]
}

/** How a connector over pages misbehaves, if it does. */
interface Quirks {
  /** Changes an event on its way out; `read` counts the connectors built so far, as a process counts its starts. */
  alter?(event: SourceEvent, read: number, window: SyncWindow): SourceEvent
  /** The cursor that follows a page, given how many pages the stream has had read in all and in this run alone. */
  cursorAfter?(pagesRead: number, pagesReadThisRun: number): number
  /** Something to do, such as a request, before each page is yielded. */
  beforePage?(platform: TestPlatform): Promise<void>
  /** Reads on whatever the window says. */
  ignoresWindow?: boolean
  /** Reads every stream from its first page, whatever cursor it is handed. */
  ignoresCursor?: boolean
  /** What it says of itself: that it resumes from a cursor, unless this is false. */
  incremental?: boolean
}

/**
 * Builds connectors over pages held in memory, each with a cursor that counts the pages read: what a correct connector looks
 * like to the suite, unless `quirks` make it misbehave. A page that reaches past the window is yielded as far as the window goes.
 */
function paged(pages: Record<string, SourceEvent[][]>, quirks: Quirks = {}): ConnectorSubject["build"] {
  let built = 0
  return (platform) => {
    const read = ++built
    return {
      source: "made-up",
      capabilities: { incremental: quirks.incremental ?? true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
      check: () => Promise.resolve(NOTHING_TO_CHECK),
      streams: () => Promise.resolve(Object.keys(pages)),
      async *sync(stream, cursor, window, signal) {
        // As a connector that makes requests does, it reads nothing once its signal has aborted: the suite calls no read off.
        signal.throwIfAborted()
        const streamPages = pages[stream] ?? []
        const from = typeof cursor === "number" && quirks.ignoresCursor !== true ? cursor : 0
        const cursorAt = (pagesRead: number): number => quirks.cursorAfter?.(pagesRead, pagesRead - from) ?? pagesRead
        for (let page = from; page < streamPages.length; page++) {
          await quirks.beforePage?.(platform)
          const whole = streamPages[page] ?? []
          const due = quirks.ignoresWindow === true ? whole : whole.filter((event) => event.occurredAt <= window.end)
          const events = due.map((event) => quirks.alter?.(event, read, window) ?? event)
          if (due.length < whole.length) {
            if (events.length > 0) yield { events, cursor: cursorAt(page), failures: [] }
            return
          }
          yield { events, cursor: cursorAt(page + 1), failures: [] }
        }
      }
    }
  }
}

/** The connectors `build` gives, each with the members `over` makes for it, on its platform, in place of its own. */
function wrapped(
  build: ConnectorSubject["build"],
  over: (inner: Connector, platform: TestPlatform) => Partial<Connector>
): ConnectorSubject["build"] {
  return (platform) => {
    const inner = build(platform)
    return { ...inner, ...over(inner, platform) }
  }
}

/** Sends the made-up source one request, which no recording answers, and carries on as a connector would that awaits no answer. */
async function ask(platform: TestPlatform, init: RequestInit, path = "/v1/items"): Promise<void> {
  await platform.http.fetch(`https://${HOST}${path}`, init).catch((err: unknown) => {
    if (!(err instanceof UnrecordedRequestError)) throw err
  })
}

function subject(
  build: ConnectorSubject["build"],
  recorded: Partial<ConnectorSubject["recorded"]> = {},
  hosts: string[] = [],
  reads?: string[]
): ConnectorSubject {
  return { build, hosts, reads, recorded: { ...CONTENTS, ...recorded } }
}

/** What the one test of that name the suite registers for a subject rejects with, or undefined where the test passes. */
async function rejectionOf(of: ConnectorSubject, name: string): Promise<unknown> {
  const registered = new Map<string, () => Promise<void>>()
  connectorSuite((registeredName, run) => registered.set(registeredName, run), of)
  const run = registered.get(name)
  if (run === undefined) throw new Error(`the suite registers no test named ${name}`)
  return run().then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("connectorSuite", () => {
  test("registers its eleven tests for every connector, and one more for each kind of change the recorded source declares", () => {
    const names = (recorded: Partial<ConnectorSubject["recorded"]>): string[] => {
      const registered: string[] = []
      const { at: after, during, holds } = CONTENTS
      connectorSuite((name) => registered.push(name), {
        build: paged(PAGES),
        hosts: [],
        recorded: { at: after, during, holds, ...recorded }
      })
      return registered
    }

    expect(names({})).toEqual(ALWAYS)
    expect(names({ edited: [], deleted: [], missing: [] })).toEqual(ALWAYS)
    expect(names({ deleted: CONTENTS.deleted })).toEqual([...ALWAYS, DELETION])
    expect(names(CONTENTS)).toEqual([...ALWAYS, EDIT, DELETION, ABSENCE])
  })

  test("runs nothing when it registers: every test waits for the runner to call it", () => {
    let built = 0
    const build: ConnectorSubject["build"] = (platform) => {
      built += 1
      return paged(PAGES)(platform)
    }

    connectorSuite(() => {}, subject(build))

    expect(built).toBe(0)
  })

  test("passes a connector that keeps the contract, whatever order its tests are run in", async () => {
    const correct = subject(paged(PAGES))
    const registered: [name: string, run: () => Promise<void>][] = []
    connectorSuite((name, run) => registered.push([name, run]), correct)

    expect(await outcomes(correct)).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
    for (const [, run] of registered.toReversed()) await expect(run()).resolves.toBeUndefined()
  })

  test("fails a connector that never yields the last page of a stream, though every run of it leaves the same log", async () => {
    const truncating = paged({ ...PAGES, chat: PAGES.chat?.slice(0, 3) ?? [] })

    const ended = await outcomes(subject(truncating, { missing: [] }))

    const lost = `version ${at(7)} of slack object m3`
    expect(ended[TWICE ?? ""]).toBe(
      `after one sync of every stream, the log lacks 1 of the 7 events the recorded source holds, among them ${lost}`
    )
    expect(ended[STOPPED ?? ""]).toBe(
      `after stream "chat" stopped at batch 1 of 3, the log lacks 1 of the 7 events the recorded source holds, among them ${lost}`
    )
    expect(ended[WINDOW ?? ""]).toMatch(/^after a sync at .* and one after all of it had happened, the log lacks 1 of the 7 events/)
  })

  // An error of Kuroko's own may be repeated, since Kuroko wrote its words: what a connector threw can quote its source.
  test("a check that does not hold throws an error of Kuroko's own, in the same words", async () => {
    const truncating = paged({ ...PAGES, chat: PAGES.chat?.slice(0, 3) ?? [] })

    const thrown = await rejectionOf(subject(truncating, { missing: [] }), TWICE ?? "")

    const lost = `version ${at(7)} of slack object m3`
    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toBeInstanceOf(SuiteCheckError)
    expect(thrown).toMatchObject({
      name: "SuiteCheckError",
      message: `after one sync of every stream, the log lacks 1 of the 7 events the recorded source holds, among them ${lost}`
    })
  })

  test("rejects with the very error a connector's read threw, which is no error of the suite's own", async () => {
    const thrown = new SyntaxError("the reply was no JSON")
    const unreadable = paged(PAGES, { beforePage: () => Promise.reject(thrown) })

    expect(await rejectionOf(subject(unreadable), TWICE ?? "")).toBe(thrown)
  })

  test("fails a connector that tells of something the recorded source does not hold", async () => {
    const inventing = paged({ ...PAGES, tracker: [[TICKET, issue("issue-2", { createdAt: at(3) })]] })

    const madeUp = `version ${at(3)} of linear object issue-2`
    expect((await outcomes(subject(inventing)))[TWICE ?? ""]).toBe(
      `after one sync of every stream, the log holds 1 events the recorded source does not, among them ${madeUp}`
    )
  })

  test("fails a connector whose versions change name from one read to the next, since reading again then adds events", async () => {
    // The third connector built is the one that reads everything again: the two before it sync, from no cursor and from the stored ones.
    const renaming = paged(PAGES, {
      alter: (event, read) => (read < 3 ? event : { ...event, sourceVersion: `${event.sourceVersion}#${read}` })
    })

    const ended = await outcomes(subject(renaming))

    expect(ended[TWICE ?? ""]).toBe("reading every stream again from the start added 7 events: a version's name must not change")
    expect(ended[SCHEMA ?? ""]).toBe(PASSED)
  })

  test("fails such a connector at its second sync already when its cursor makes it read a page again", async () => {
    const renaming = paged(PAGES, {
      alter: (event, read) => (read < 2 ? event : { ...event, sourceVersion: `${event.sourceVersion}#${read}` }),
      cursorAfter: (pagesRead) => pagesRead - 1
    })

    // The last page of each of the two streams is read again, and its one event comes back under a new name.
    expect((await outcomes(subject(renaming)))[TWICE ?? ""]).toBe("a second sync from the stored cursors added 2 events")
  })

  const stamped = (event: SourceEvent, moment: string): SourceEvent =>
    event.op === "upsert" ? event : { ...event, occurredAt: moment, sourceVersion: moment }
  // Written down from a run at the recording's own moment, as someone would who took the connector's word for it.
  const HELD_AS_STAMPED = Object.values(PAGES)
    .flat(2)
    .map((event) => versionOf(stamped(event, CONTENTS.at)))

  test("fails a connector that names a removal after the window it was read in: a minute later the removal is another event", async () => {
    const stamping = paged(PAGES, { alter: (event, _read, window) => stamped(event, window.end) })

    const ended = await outcomes(subject(stamping, { holds: HELD_AS_STAMPED }))

    expect(ended[TWICE ?? ""]).toBe("reading every stream again from the start added 2 events: a version's name must not change")
    // The sync that follows a stop runs a minute after it, so the removals it reads are no longer the ones written down.
    const lost = `version ${CONTENTS.at} of slack object m2`
    expect(ended[STOPPED ?? ""]).toBe(
      `after stream "chat" stopped at batch 1 of 4, the log lacks 2 of the 7 events the recorded source holds, among them ${lost}`
    )
  })

  test("fails such a connector at its second sync already when its cursor makes it read a removal again", async () => {
    const stamping = paged(PAGES, {
      alter: (event, _read, window) => stamped(event, window.end),
      cursorAfter: (pagesRead) => pagesRead - 1
    })

    // The last page of the chat is read again a minute later, and the loss it tells of comes back under that minute's name.
    expect((await outcomes(subject(stamping, { holds: HELD_AS_STAMPED })))[TWICE ?? ""]).toBe(
      "a second sync from the stored cursors added 1 events"
    )
  })

  test("fails a connector whose cursor runs ahead of the events it comes with, since a sync that stops there loses the rest", async () => {
    const hasty = paged(PAGES, { cursorAfter: (pagesRead) => (pagesRead === 2 ? 3 : pagesRead) })

    const ended = await outcomes(subject(hasty))

    const lost = `version ${at(6)} of slack object m2`
    expect(ended[STOPPED ?? ""]).toBe(
      `after stream "chat" stopped at batch 2 of 4, the log lacks 1 of the 7 events the recorded source holds, among them ${lost}`
    )
    expect(ended[TWICE ?? ""]).toBe(PASSED)
  })

  test("fails a connector whose cursor counts from where each sync began, since it then stands elsewhere after a stop", async () => {
    const forgetful = paged(PAGES, { cursorAfter: (_pagesRead, pagesReadThisRun) => pagesReadThisRun })

    const ended = await outcomes(subject(forgetful))

    // Every event arrives all the same: after a stop the connector starts too early, and the log forgives what it already holds.
    expect(ended[STOPPED ?? ""]).toBe(
      'the cursors after stream "chat" stopped at batch 1 of 4 (2 rows) is not those of one whole sync (2 rows)'
    )
  })

  test("passes a connector whose cursor holds the end of the window it read in: a resumed sync is judged by a whole one that ran as late", async () => {
    const sliceSchema = z.object({ page: z.number(), through: z.string().nullable() })
    // As a source that is read in slices of time: every run ends with a batch of no event that says how far the run looked.
    const sliced: ConnectorSubject["build"] = () => ({
      source: "made-up",
      capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
      check: () => Promise.resolve(NOTHING_TO_CHECK),
      streams: () => Promise.resolve(Object.keys(PAGES)),
      async *sync(stream, cursor, window) {
        const pages = PAGES[stream] ?? []
        const from = sliceSchema.safeParse(cursor).data ?? { page: 0, through: null }
        let page = from.page
        for (; page < pages.length; page++) {
          const whole = pages[page] ?? []
          const due = whole.filter((event) => event.occurredAt <= window.end)
          if (due.length < whole.length) {
            if (due.length > 0) yield { events: due, cursor: { ...from, page }, failures: [] }
            break
          }
          yield { events: whole, cursor: { ...from, page: page + 1 }, failures: [] }
        }
        yield { events: [], cursor: { page, through: window.end }, failures: [] }
      }
    })

    expect(await outcomes(subject(sliced))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("passes a connector whose cursor keeps the window of its stream's first read: a sync stops one stream with the others read, as a core reads them", async () => {
    const datedSchema = z.object({ page: z.number(), firstRead: z.string() })
    // As a source read in walks that keep the moment they were planned at, past the batch that ends them.
    const dated: ConnectorSubject["build"] = () => ({
      source: "made-up",
      capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
      check: () => Promise.resolve(NOTHING_TO_CHECK),
      streams: () => Promise.resolve(Object.keys(PAGES)),
      async *sync(stream, cursor, window) {
        const pages = PAGES[stream] ?? []
        const from = datedSchema.safeParse(cursor).data ?? { page: 0, firstRead: window.end }
        for (let page = from.page; page < pages.length; page++) {
          const whole = pages[page] ?? []
          const due = whole.filter((event) => event.occurredAt <= window.end)
          if (due.length < whole.length) {
            if (due.length > 0) yield { events: due, cursor: { ...from, page }, failures: [] }
            return
          }
          yield { events: whole, cursor: { ...from, page: page + 1 }, failures: [] }
        }
      }
    })

    expect(await outcomes(subject(dated))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("passes a connector whose cursor lags, so that it reads a page again after a stop: the log holds each event once all the same", async () => {
    const overlapping = paged(PAGES, { cursorAfter: (pagesRead) => Math.max(0, pagesRead - 1) })

    expect(await outcomes(subject(overlapping))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("fails a connector that says it resumes from a cursor and reads every stream whole again all the same", async () => {
    const rereading = paged(PAGES, { ignoresCursor: true })

    const ended = await outcomes(subject(rereading))

    const rule = "a connector that says it resumes from a cursor must read less from one than from none, whatever overlap it reads again"
    expect(ended[RESUMES ?? ""]).toBe(`a second sync read all 4 batches of stream "chat", 6 events, again from its stored cursor: ${rule}`)
    // Nothing is lost or repeated by it: the log forgives what it already holds, so no other test can tell.
    expect({ ...ended, [RESUMES ?? ""]: PASSED }).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("passes a connector that resumes on a stream whose batches hold no event: it is judged by the batches it reads again", async () => {
    // Three pages the connector keeps nothing of, each yielded as a batch with its cursor.
    const quiet = paged({ ...PAGES, quiet: [[], [], []] })

    expect(await outcomes(subject(quiet))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("passes a connector that reads the one batch that holds a stream's events again, having read fewer batches than at first", async () => {
    // The tracker's first page is empty, and the lagging cursor has the second sync read its second page again: every event, half the batches.
    const overlapping = paged({ ...PAGES, tracker: [[], [TICKET]] }, { cursorAfter: (pagesRead) => Math.max(0, pagesRead - 1) })

    expect(await outcomes(subject(overlapping))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("passes a connector that reads a short overlap again in as many batches as its first read took: it is judged by the events too", async () => {
    // From no cursor a stream comes three events to a batch. From a cursor, which counts events, its last two come again, one to a batch.
    const smallSteps: ConnectorSubject["build"] = () => ({
      source: "made-up",
      capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
      check: () => Promise.resolve(NOTHING_TO_CHECK),
      streams: () => Promise.resolve(Object.keys(PAGES)),
      async *sync(stream, cursor, window) {
        const events = (PAGES[stream] ?? []).flat().filter((event) => event.occurredAt <= window.end)
        const [from, size] = typeof cursor === "number" ? [Math.max(0, cursor - 2), 1] : [0, 3]
        for (let read = from; read < events.length; read += size) {
          const batch = events.slice(read, read + size)
          yield { events: batch, cursor: read + batch.length, failures: [] }
        }
      }
    })

    expect(await outcomes(subject(smallSteps))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("fails a connector that says it resumes and reads a stream whose batches hold no event whole again", async () => {
    const rereading = paged({ quiet: [[], [], []], ...PAGES }, { ignoresCursor: true })

    const rule = "a connector that says it resumes from a cursor must read less from one than from none, whatever overlap it reads again"
    expect((await outcomes(subject(rereading)))[RESUMES ?? ""]).toBe(
      `a second sync read all 3 batches of stream "quiet", 0 events, again from its stored cursor: ${rule}`
    )
  })

  test("passes a connector that reads every stream whole again on each sync, when it does not say it resumes from a cursor", async () => {
    const mirroring = paged(PAGES, { ignoresCursor: true, incremental: false })

    expect(await outcomes(subject(mirroring))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("fails a connector that reads on past the end of its window", async () => {
    const heedless = paged(PAGES, { ignoresWindow: true })

    const ended = await outcomes(subject(heedless))

    expect(ended[WINDOW ?? ""]).toBe(`a sync whose window ended at ${at(4)} stored 3 events that happened after it`)
    expect(ended[TWICE ?? ""]).toBe(PASSED)
  })

  test.each([
    ["before all of it", at(-1), 0],
    ["after all of it", at(30), 7]
  ])(
    "fails a recorded source whose moment inside the recording lies %s, since the window then cuts nothing off",
    async (_where, during, stored) => {
      const rule = "that moment has to lie inside the recording, after some of them and before others"
      expect((await outcomes(subject(paged(PAGES), { during })))[WINDOW ?? ""]).toBe(
        `a sync at ${during} stored ${stored} of the 7 events the recorded source holds: ${rule}`
      )
    }
  )

  test("fails a connector that yields what is not an event, and says where the event breaks the schema without quoting it", async () => {
    const sloppy = paged(PAGES, {
      alter: (event) => (event.objectId === "m3" ? { ...event, occurredAt: "yesterday, about okapi-word" } : event)
    })

    const ended = await outcomes(subject(sloppy, { missing: [] }))

    expect(ended[SCHEMA ?? ""]).toBe("event 3 of 7 does not fit the event schema: occurredAt: invalid_format")
    expect(JSON.stringify(ended)).not.toContain("okapi-word")
  })

  test("fails a connector whose later version does not sort after its earlier one", async () => {
    const backwards = paged(PAGES, {
      alter: (event) => (event === EDITED ? { ...event, sourceVersion: "2026-01-01T00:00:00.000Z" } : event)
    })

    const ended = await outcomes(subject(backwards))

    expect(ended[SCHEMA ?? ""]).toBe(
      `slack object m1: version 2026-01-01T00:00:00.000Z of ${at(5)} does not sort after version ${at(0)} of ${at(0)}`
    )
  })

  const strayRequest = async (platform: TestPlatform): Promise<void> => {
    await platform.http.fetch("https://elsewhere.example.invalid/v1/pages").catch((err: unknown) => {
      if (!(err instanceof HostNotAllowedError)) throw err
    })
  }

  test("fails a connector that asks a host it has not declared, even when it carries on after the refusal", async () => {
    const ended = await outcomes(subject(paged(PAGES, { beforePage: strayRequest }), {}, ["api.example.test"]))

    // Before each page of every read: five in a first sync, none in the one after it, and three each in a sync cut short and the next.
    expect(ended[HOSTS ?? ""]).toBe("11 requests went to hosts that are not declared: elsewhere.example.invalid")
    expect(ended[TWICE ?? ""]).toBe(PASSED)
  })

  test("fails a connector whose check, and no sync of it, asks a host it has not declared", async () => {
    const straying = wrapped(paged(PAGES), (inner, platform) => ({
      async check(signal) {
        await strayRequest(platform)
        return inner.check(signal)
      }
    }))

    expect(await outcomeOf(subject(straying, {}, [HOST]), HOSTS ?? "")).toBe(
      "1 requests went to hosts that are not declared: elsewhere.example.invalid"
    )
  })

  test("fails a connector that throws for a cursor it did not write", async () => {
    const strict = wrapped(paged(PAGES), (inner) => ({
      async *sync(stream, cursor, window, signal) {
        if (cursor !== null && typeof cursor !== "number") throw new KurokoError("the cursor is invalid")
        yield* inner.sync(stream, cursor, window, signal)
      }
    }))

    expect(await outcomeOf(subject(strict), UNREADABLE ?? "")).toBe("the cursor is invalid")
  })

  test.each([
    ["a text", "string", '"a cursor no connector wrote"'],
    ["an object", "object", '{"cursor":"of no connector"}']
  ])("fails a connector that takes %s it did not write for the end of the stream", async (_shape, type, cursorHanded) => {
    // A cursor of any other shape goes on to the connector over pages, which takes whatever is no count of pages for none.
    const ending = wrapped(paged(PAGES), (inner) => ({
      async *sync(stream, cursor, window, signal) {
        if (cursor === null || typeof cursor !== type) yield* inner.sync(stream, cursor, window, signal)
      }
    }))

    expect(await outcomeOf(subject(ending), UNREADABLE ?? "")).toBe(
      `what a read from the cursor ${cursorHanded} yields (0 rows) is not what a read from no cursor yields (7 rows)`
    )
  })

  test("fails a connector that yields as many events from a cursor it did not write, each under another version's name", async () => {
    const renaming = wrapped(paged(PAGES), (inner) => ({
      async *sync(stream, cursor, window, signal) {
        const unread = cursor !== null && typeof cursor !== "number"
        for await (const batch of inner.sync(stream, cursor, window, signal)) {
          const events = batch.events.map((event) => (unread ? { ...event, sourceVersion: `${event.sourceVersion}#again` } : event))
          yield { ...batch, events }
        }
      }
    }))

    expect(await outcomeOf(subject(renaming), UNREADABLE ?? "")).toBe(
      'what a read from the cursor "a cursor no connector wrote" yields (7 rows) is not what a read from no cursor yields (7 rows)'
    )
  })

  test("fails a connector that throws when its cursor is ahead of its window", async () => {
    const startled = wrapped(paged(PAGES), (inner) => ({
      async *sync(stream, cursor, window, signal) {
        const ahead = typeof cursor === "number" && cursor > 0 && window.end < CONTENTS.at
        if (ahead) throw new KurokoError("the window ends before the cursor")
        yield* inner.sync(stream, cursor, window, signal)
      }
    }))

    expect(await outcomeOf(subject(startled), AHEAD ?? "")).toBe("the window ends before the cursor")
  })

  test("fails a connector that stores something new when its cursor is ahead of its window", async () => {
    const stamping = paged(PAGES, {
      alter: (event, _read, window) => stamped(event, window.end),
      cursorAfter: (pagesRead) => pagesRead - 1,
      ignoresWindow: true
    })

    // The last page of the chat is read again, and the loss it tells of is named after a window that ended inside the recording.
    expect(await outcomeOf(subject(stamping, { holds: HELD_AS_STAMPED }), AHEAD ?? "")).toBe(
      `a sync whose window ended at ${at(4)}, before its cursors, added 1 events`
    )
  })

  /** A connector that sends the made-up source one request before each page it reads; `reads` are the paths it declares as reads. */
  const sending = (init: RequestInit, path?: string, reads?: string[]): ConnectorSubject =>
    subject(paged(PAGES, { beforePage: (platform) => ask(platform, init, path) }), {}, [HOST], reads)
  const QUERY = "query { viewer { id } }"
  const MUTATION = 'mutation { issueDelete(id: "1") { success } }'

  // The last two change nothing at a source: whatever is no GET, HEAD or POST fails, and not a list of the methods that write.
  test.each(["PUT", "PATCH", "DELETE", "OPTIONS", "PROPFIND"])("fails a connector that sends a %s", async (method) => {
    expect(await outcomeOf(sending({ method }), ONLY_READS ?? "")).toBe(`a ${method} request went to ${HOST}: a connector only reads`)
  })

  test("fails a connector that posts to a path it did not declare as a read, with or without a query string", async () => {
    const undeclared = `a POST went to ${HOST}/v1/search, which the connector does not declare as a read`

    expect(await outcomeOf(sending({ method: "POST" }, "/v1/search"), ONLY_READS ?? "")).toBe(undeclared)
    expect(await outcomeOf(sending({ method: "POST" }, "/v1/search", ["/graphql"]), ONLY_READS ?? "")).toBe(undeclared)
    expect(await outcomeOf(sending({ method: "POST" }, "/v1/search?limit=5", ["/graphql"]), ONLY_READS ?? "")).toBe(undeclared)
  })

  test.each([
    ["goes on after a declared read", "/graphql/admin"],
    ["ends as a declared read does", "/v2/graphql"],
    ["is the beginning of a declared read", "/graph"]
  ])("fails a connector that posts to a path that %s: a read is declared by its whole path", async (_how, path) => {
    expect(await outcomeOf(sending({ method: "POST" }, path, ["/graphql"]), ONLY_READS ?? "")).toBe(
      `a POST went to ${HOST}${path}, which the connector does not declare as a read`
    )
  })

  test.each([
    ["an object that holds it", JSON.stringify({ query: QUERY })],
    ["a list of two entries, one that holds it and one with no query", JSON.stringify([{ query: QUERY }, { operationName: "Viewer" }])]
  ])("passes a connector that posts a query to a declared read, as %s", async (_form, body) => {
    expect(await outcomeOf(sending({ method: "POST", body }, "/graphql", ["/graphql"]), ONLY_READS ?? "")).toBe(PASSED)
  })

  test("passes a connector that posts to a declared read with a query string: the path alone is declared", async () => {
    const body = JSON.stringify({ query: QUERY })

    expect(await outcomeOf(sending({ method: "POST", body }, "/graphql?team=platform", ["/graphql"]), ONLY_READS ?? "")).toBe(PASSED)
  })

  test.each([
    ["the query of an object", JSON.stringify({ query: MUTATION })],
    ["the query of the second entry of a list", JSON.stringify([{ query: QUERY }, { query: MUTATION }])],
    // As a client sends a request: with its variables and the name of its operation beside the document.
    [
      "the query of an object that holds its variables and its operation's name too",
      JSON.stringify({ query: MUTATION, variables: { id: "1" }, operationName: "IssueDelete" })
    ],
    [
      "the query of an entry of a list that holds its variables too",
      JSON.stringify([{ query: QUERY }, { query: MUTATION, variables: { id: "1" } }])
    ],
    ["the body's own text", MUTATION],
    [
      "the body's own text, which holds a stray percent sign and so decodes as no form",
      'mutation { issueUpdate(id: "1", input: { title: "50% done" }) { success } }'
    ],
    ["a form", `query=${encodeURIComponent(MUTATION)}`],
    ["a form in which it follows an encoded line break", `query=${encodeURIComponent(`${QUERY}\n${MUTATION}`)}`],
    ["a form with plus signs", "query=mutation+%7B+issueDelete+%7D"]
  ])("fails a connector that posts a mutation to a declared read, as %s", async (_form, body) => {
    expect(await outcomeOf(sending({ method: "POST", body }, "/graphql", ["/graphql"]), ONLY_READS ?? "")).toBe(
      `a POST to ${HOST}/graphql carries a GraphQL mutation: a connector only reads`
    )
  })

  test("tells a mutation by the word alone: a query that names a field so fails, and one that holds a longer word passes", async () => {
    const posting = (query: string): ConnectorSubject =>
      sending({ method: "POST", body: JSON.stringify({ query }) }, "/graphql", ["/graphql"])

    expect(await outcomeOf(posting("query { mutation { id } }"), ONLY_READS ?? "")).toBe(
      `a POST to ${HOST}/graphql carries a GraphQL mutation: a connector only reads`
    )
    expect(await outcomeOf(posting("query { mutations { id } }"), ONLY_READS ?? "")).toBe(PASSED)
  })

  test.each([
    ["a body that is no JSON and holds no mutation, a stray percent sign included", "channel=C123&cursor=abc%"],
    ["a JSON text, whatever the text says", JSON.stringify(MUTATION)],
    ["no body", undefined]
  ])("passes a connector whose post to a declared read carries %s", async (_what, body) => {
    expect(await outcomeOf(sending({ method: "POST", body }, "/graphql", ["/graphql"]), ONLY_READS ?? "")).toBe(PASSED)
  })

  test("passes a connector that sends a HEAD, which no path has to be declared for", async () => {
    expect(await outcomeOf(sending({ method: "HEAD" }), ONLY_READS ?? "")).toBe(PASSED)
  })

  test("fails a connector whose check, and no sync of it, sends a DELETE", async () => {
    const meddling = wrapped(paged(PAGES), (inner, platform) => ({
      async check(signal) {
        await ask(platform, { method: "DELETE" })
        return inner.check(signal)
      }
    }))

    expect(await outcomeOf(subject(meddling, {}, [HOST]), ONLY_READS ?? "")).toBe(
      `a DELETE request went to ${HOST}: a connector only reads`
    )
  })

  test("fails a connector that sends a DELETE only when it resumes from a cursor it wrote, as each poll after the first does", async () => {
    const meddling = wrapped(paged(PAGES), (inner, platform) => ({
      async *sync(stream, cursor, window, signal) {
        if (typeof cursor === "number") await ask(platform, { method: "DELETE" })
        yield* inner.sync(stream, cursor, window, signal)
      }
    }))

    expect(await outcomeOf(subject(meddling, {}, [HOST]), ONLY_READS ?? "")).toBe(
      `a DELETE request went to ${HOST}: a connector only reads`
    )
  })

  test("fails a connector that sends a DELETE only when it polls a stream it read to its end, a minute after a whole sync", async () => {
    // One stream, which a sync cut short inside the recording leaves in its middle: only the poll after a whole sync finds it read.
    const chat = { chat: PAGES.chat ?? [] }
    const meddling = wrapped(paged(chat), (inner, platform) => ({
      async *sync(stream, cursor, window, signal) {
        if (cursor === chat.chat.length) await ask(platform, { method: "DELETE" })
        yield* inner.sync(stream, cursor, window, signal)
      }
    }))

    expect(await outcomeOf(subject(meddling, {}, [HOST]), ONLY_READS ?? "")).toBe(
      `a DELETE request went to ${HOST}: a connector only reads`
    )
  })

  // What a connector can do beside a sync, each as a member that answers with nothing: the suite here asks only whether it is there.
  const ANSWERS_BY_ID: Partial<Connector> = { fetch: () => Promise.resolve({ events: [], gone: [], failures: [], at: CONTENTS.at }) }
  const LISTS: Partial<Connector> = {
    async *listIds() {
      yield { ids: [], cursor: null }
    }
  }
  const IS_PUSHED: Partial<Connector> = { subscribe: () => ({ close: () => Promise.resolve() }) }

  test("passes a connector that is neither asked by id nor lists nor is pushed events, whatever source its events are of", async () => {
    // The connector over pages calls itself made-up, and its events are of a chat and of a tracker.
    expect(await outcomeOf(subject(paged(PAGES)), OWN_SOURCE ?? "")).toBe(PASSED)
  })

  test.each([
    ["can be asked by id", ANSWERS_BY_ID],
    ["lists what it holds", LISTS],
    ["is pushed events", IS_PUSHED]
  ])("fails a connector that %s and yields events of another source than its own", async (_what, able) => {
    const foreign = wrapped(paged(PAGES), () => able)

    expect(await outcomeOf(subject(foreign), OWN_SOURCE ?? "")).toBe(
      "7 of 7 events are not of the connector's own source, made-up, among them one of slack: an item asked for by id names no source"
    )
  })

  test("fails a connector that lists what it holds, or can be asked by id, when the recorded source does not declare as much", async () => {
    expect(await outcomeOf(subject(wrapped(paged(PAGES), () => LISTS)), DECLARED ?? "")).toBe(
      "the connector lists what it holds, and the recorded source declares no listing to check that by"
    )
    expect(await outcomeOf(subject(wrapped(paged(PAGES), () => ANSWERS_BY_ID)), DECLARED ?? "")).toBe(
      "the connector can be asked by id, and the recorded source does not say what asking shows"
    )
    // Nothing is declared for a connector that is pushed events: the suite has no test of that.
    expect(await outcomeOf(subject(wrapped(paged(PAGES), () => IS_PUSHED)), DECLARED ?? "")).toBe(PASSED)
  })

  test("asks a connector that does both for both sections: a declared listing does not stand for what asking by id shows", async () => {
    const able = wrapped(paged(PAGES), () => ({ ...LISTS, ...ANSWERS_BY_ID }))
    const fetched = { live: [], deleted: [], hidden: [] }

    expect(await outcomeOf(subject(able, { listing: {}, fetched }), DECLARED ?? "")).toBe(PASSED)
    expect(await outcomeOf(subject(able, { listing: {} }), DECLARED ?? "")).toBe(
      "the connector can be asked by id, and the recorded source does not say what asking shows"
    )
    expect(await outcomeOf(subject(able, { fetched }), DECLARED ?? "")).toBe(
      "the connector lists what it holds, and the recorded source declares no listing to check that by"
    )
  })

  test("fails a connector that cannot say which streams it reads, in the test that asks it for nothing else", async () => {
    const lost = wrapped(paged(PAGES), () => ({ streams: () => Promise.reject(new KurokoError("the account names no container")) }))

    expect(await outcomeOf(subject(lost), DECLARED ?? "")).toBe("the account names no container")
  })

  test("fails every test with what building the connector threw: a test of the suite rejects, and none throws", async () => {
    const unbuilt = subject(() => {
      throw new KurokoError("the connector cannot be built")
    })

    const ended = await outcomes(unbuilt)

    expect(Object.keys(ended)).toEqual([...ALWAYS, EDIT, DELETION, ABSENCE])
    expect(new Set(Object.values(ended))).toEqual(new Set(["the connector cannot be built"]))
  })

  test("fails a connector that tells of an edit under the old version's name, since the log then holds one version", async () => {
    const sameName = paged(PAGES, { alter: (event) => (event === EDITED ? { ...event, sourceVersion: FIRST.sourceVersion } : event) })

    const ended = await outcomes(subject(sameName))

    expect(ended[EDIT]).toBe("slack object m1 was edited, but the log holds 1 versions of it")
    expect(ended[SCHEMA ?? ""]).toBe(`slack object m1: version ${at(0)} of ${at(5)} does not sort after version ${at(0)} of ${at(0)}`)
  })

  test.each([
    ["names the edit so that it sorts before what it replaced, both dated the same moment", "v9", "v10", FIRST.occurredAt],
    ["gives the edit a name that tells nothing of order, both dated the same moment", "etag-c41f", "etag-0b7e", FIRST.occurredAt],
    ["dates the edit before what it replaced", "v09", "v10", at(-5)]
  ])("fails a connector that %s: the edit is in the log and is not what is live", async (_how, original, edit, editedAt) => {
    const versions = new Map([
      [FIRST, { ...FIRST, sourceVersion: original }],
      [EDITED, { ...EDITED, sourceVersion: edit, occurredAt: editedAt }]
    ])
    const misordering = paged(PAGES, { alter: (event) => versions.get(event) ?? event })
    const holds = Object.values(PAGES)
      .flat(2)
      .map((event) => versionOf(versions.get(event) ?? event))
    const edited = [{ source: "slack", objectId: "m1", sourceVersion: edit }]

    const ended = await outcomes(subject(misordering, { holds, edited }))

    const rule = "the version edited last must have the latest time or, among versions of one time, the name that sorts last"
    expect(ended[EDIT]).toBe(`the live version of slack object m1 is ${original}, not ${edit}: ${rule}`)
    expect(ended[TWICE ?? ""]).toBe(PASSED)
  })

  test.each([
    ["at the moment of what it replaced", FIRST.occurredAt],
    ["after what it replaced", EDITED.occurredAt]
  ])("passes a connector whose edit, dated %s, is named last as the log sorts names: code point by code point", async (_when, editedAt) => {
    // Compared as UTF-16 units, the edit's name would sort before the name of what it replaced.
    const versions = new Map([
      [FIRST, { ...FIRST, sourceVersion: "edit-\uFF5E" }],
      [EDITED, { ...EDITED, sourceVersion: "edit-\u{1D49C}", occurredAt: editedAt }]
    ])
    const named = paged(PAGES, { alter: (event) => versions.get(event) ?? event })
    const holds = Object.values(PAGES)
      .flat(2)
      .map((event) => versionOf(versions.get(event) ?? event))
    const edited = [{ source: "slack", objectId: "m1", sourceVersion: "edit-\u{1D49C}" }]

    expect(await outcomes(subject(named, { holds, edited }))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("fails a connector that reports a deletion or a loss as something else, and one that never reports it", async () => {
    const swapped = paged(PAGES, {
      alter: (event) => (event.op === "upsert" ? event : { ...event, op: event.op === "absent" ? "tombstone" : "absent" })
    })
    const silent = paged({ chat: PAGES.chat?.slice(0, 2) ?? [] })

    expect(await outcomes(subject(swapped))).toMatchObject({
      [DELETION]: "the newest version of slack object m2 is absent, not tombstone",
      [ABSENCE]: "the newest version of slack object m3 is tombstone, not absent"
    })
    expect(await outcomes(subject(silent))).toMatchObject({
      [DELETION]: "the newest version of slack object m2 is upsert, not tombstone",
      [ABSENCE]: "the newest version of slack object m3 is upsert, not absent"
    })
    expect((await outcomes(subject(silent, { deleted: [{ source: "slack", objectId: "m9" }] })))[DELETION]).toBe(
      "the newest version of slack object m9 is nothing, not tombstone"
    )
  })

  test("fails a recorded source too small to judge by: one said to hold no event, and one whose streams all fit in a batch", async () => {
    expect((await outcomes(subject(paged({ chat: [] }), { holds: [], edited: [], deleted: [], missing: [] })))[TWICE ?? ""]).toBe(
      "the recorded source holds no event, so there is nothing to judge the connector by"
    )
    expect(
      (await outcomes(subject(paged({ chat: [[FIRST, DOOMED]], tracker: [[TICKET]] }), { edited: [], deleted: [], missing: [] })))[
        STOPPED ?? ""
      ]
    ).toBe("no stream of the recorded source spans two batches, so stopping between batches cannot be tried")
  })
})

describe("connectorSuite, for a connector that reads over HTTP", () => {
  const EVENTS_SCHEMA = z.array(sourceEventSchema)
  const pageUrl = (stream: string, page: number): string => `https://${HOST}/v1/${stream}/pages/${page}`
  const exchanges: RecordedExchange[] = Object.entries(PAGES).flatMap(([stream, pages]) =>
    pages.map((events, page) => ({
      request: { method: "GET", url: pageUrl(stream, page) },
      response: { status: 200, body: JSON.stringify(events) }
    }))
  )

  /**
   * A connector that asks its source for each page through the platform's HTTP seam; `pagesLeftOut` are never asked for.
   * One that `namesItsWindow` tells the source in every request where its window ends.
   */
  function overHttp(host: string, pagesLeftOut = 0, namesItsWindow = false): ConnectorSubject["build"] {
    return (platform): Connector => ({
      source: "made-up",
      capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
      check: () => Promise.resolve(NOTHING_TO_CHECK),
      streams: () => Promise.resolve(Object.keys(PAGES)),
      async *sync(stream, cursor, window) {
        for (let page = typeof cursor === "number" ? cursor : 0; page < (PAGES[stream]?.length ?? 0) - pagesLeftOut; page++) {
          const url = pageUrl(stream, page).replace(HOST, host)
          const response = await platform.http.fetch(namesItsWindow ? `${url}?until=${window.end}` : url)
          const whole = EVENTS_SCHEMA.parse(await response.json())
          const events = whole.filter((event) => event.occurredAt <= window.end)
          if (events.length < whole.length) {
            if (events.length > 0) yield { events, cursor: page, failures: [] }
            return
          }
          yield { events, cursor: page + 1, failures: [] }
        }
      }
    })
  }

  test("plays the recorded responses back to every sync, each on a platform that allows the declared hosts and no other", async () => {
    expect(await outcomes(subject(overHttp(HOST), { exchanges }, [HOST]))).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
  })

  test("fails a connector that never asks for the last recorded page of a stream", async () => {
    const ended = await outcomes(subject(overHttp(HOST, 1), { exchanges }, [HOST]))

    expect(ended[TWICE ?? ""]).toMatch(
      /^after one sync of every stream, the log lacks 2 of the 7 events the recorded source holds, among them /
    )
  })

  test("passes a connector that names its window's end in every request, given a recorded response for each of the four moments it syncs at", async () => {
    // The moment inside the recording, the one after all of it, and one and two minutes after that one.
    const moments = [CONTENTS.during, CONTENTS.at, at(61), at(62)]
    const askedUntil = (until: string): RecordedExchange[] =>
      exchanges.map(({ request, response }) => ({ request: { ...request, url: `${request.url}?until=${until}` }, response }))
    const windowed = overHttp(HOST, 0, true)

    const ended = await outcomes(subject(windowed, { exchanges: moments.flatMap(askedUntil) }, [HOST]))
    const lacking = await outcomes(subject(windowed, { exchanges: moments.slice(0, 3).flatMap(askedUntil) }, [HOST]))

    expect(ended).toEqual(allPassed(...ALWAYS, EDIT, DELETION, ABSENCE))
    // Without the responses of the latest moment, the reading from the start that is made then has nothing to play back.
    const asked = `asked by a sync of stream "chat" from no cursor at ${at(62)}`
    expect(lacking[TWICE ?? ""]).toBe(`no unused recording answers GET ${HOST}/v1/chat/pages/0?until=${at(62)}, ${asked}`)
  })

  test("fails every test of a connector whose host was not declared, but the one that asks nothing: its requests are refused", async () => {
    const { [DECLARED ?? ""]: asked, ...reading } = await outcomes(subject(overHttp(HOST), { exchanges }, ["other.example.test"]))

    expect(
      Object.values(reading).every((outcome) => outcome.startsWith(`request to ${HOST} refused: the host is not on the allow-list`))
    ).toBe(true)
    // The last of the tests for every connector asks what the connector can do and what was recorded for that: no request is made.
    expect(asked).toBe(PASSED)
  })
})
