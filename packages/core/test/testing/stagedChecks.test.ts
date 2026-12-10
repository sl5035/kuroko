import { isDeepStrictEqual } from "node:util"
import { describe, expect, test } from "vitest"
import type {
  Batch,
  CheckResult,
  Connector,
  Cursor,
  IdPage,
  ItemRef,
  Reading,
  SourceEvent,
  SyncWindow
} from "../../src/connectors/contract"
import { AuthFailedError, RateLimitedError, SchemaDriftError, UnavailableError } from "../../src/connectors/errors"
import { KurokoError } from "../../src/platform/errors"
import { createAllowList, HostNotAllowedError, type RateProfile } from "../../src/platform/http"
import {
  type ConnectorSubject,
  connectorSuite,
  createTestPlatform,
  EXAMPLE_HOSTS,
  type RecordedExchange,
  type RecordedFailure,
  type RecordedSource,
  type StagedReplies,
  type TestPlatform,
  UnrecordedRequestError
} from "../../src/testing/index"
import { at, issue, message, NOTHING_TO_CHECK, removal } from "../ingest/support"
import { ABSENCE, ALWAYS, broken, correct, DELETION, EDIT, EXAMPLE, outcomeOf, PASSED } from "./support"

// Seven of the tests every connector gets: the sixth and the ninth judge every request of every read the suite makes.
const TWICE = ALWAYS[0]
const STOPPED = ALWAYS[1]
const HOSTS = ALWAYS[5]
const UNREADABLE = ALWAYS[6]
const AHEAD = ALWAYS[7]
const ONLY_READS = ALWAYS[8]
const OWN_SOURCE = ALWAYS[9]

const CREDENTIAL = "says of a credential the source takes who it acts as and what it offers to read"
const REFUSED = "answers that a credential the source refuses has failed, and does not throw"
const UNDER_PERMITTED = "names the permissions a credential lacks, as the source names them"
const LIMITED = "ends a limited read as rate_limited with the source's own time, and loses nothing when it reads again"
const WRONG_ITEM = "turns one item it cannot read into one failure that names the item, and stores the rest"
const WRONG_PAGE = "ends a read at a page it cannot read as schema_drift, stores nothing of the page and moves no cursor past it"
const PLANTED = "keeps what the source said out of every log record, error message and stored reason"
const LISTING = "lists exactly the live objects of the kinds it says it lists, also when the listing stops after any page and resumes"
const BY_ID = "asked by id, answers with the version the log holds, a deletion or a disappearance, and adds nothing"
/** The tests the suite registers for the sections the example's file declares, in the order it registers them. */
const STAGED = [CREDENTIAL, REFUSED, UNDER_PERMITTED, LIMITED, WRONG_ITEM, WRONG_PAGE, PLANTED, LISTING, BY_ID]
/** How the test of planted texts begins what it says of a text that an error or a stored reason holds. */
const LEAKED = "an error's message or a stored reason holds the planted text"

const HOST = "api.example.test"
const ME = `https://${HOST}/v1/me`
const MAYA = { ref: "example:user:u1", name: "Maya Okafor" }

// Some of what the example's file holds, as the tests' own made-up events: the times of both count from the same start.
const FIRST = message("m1", {}, { source: "example" })
const EDITED = message("m1", { text: "The rollout starts on Tuesday." }, { source: "example", occurredAt: at(5) })
const DOOMED = message("m2", {}, { source: "example", occurredAt: at(1) })
const DELETED = removal("tombstone", DOOMED, at(6))
const TICKET = issue("issue-1", {}, { source: "example", occurredAt: at(3) })
/** Where a sync of the chat stands at its third page, which the file's limit and its wrong page meet, and once it is past it. */
const AT_THE_THIRD_PAGE = { v: 1, page: 2, caughtUp: false }
const PAST_THE_THIRD_PAGE = { v: 1, page: 3, caughtUp: false }
/** Where a listing of the chat stands after each of the two pages its ids come in: after the second, no page follows. */
const PAST_THE_FIRST_PAGE_OF_IDS = { v: 1, page: 1, more: true }
const PAST_THE_LAST_PAGE_OF_IDS = { v: 1, page: 2, more: false }

/** A section the example's file declares: these tests are about what a section holds, and not about whether it is there. */
function declared<Section>(section: Section | undefined): Section {
  if (section === undefined) throw new Error("the example's file lacks a section these tests are written on")
  return section
}

/** The example connector as it is, on its recorded source with `recorded` laid over it. */
function unbroken(recorded?: Partial<RecordedSource>): ConnectorSubject {
  return broken(() => ({}), recorded)
}

/** The example connector with what its check answers changed on the way out. */
function answering(alter: (answer: CheckResult) => CheckResult, recorded?: Partial<RecordedSource>): ConnectorSubject {
  return broken((connector) => ({ check: async (signal) => alter(await connector.check(signal)) }), recorded)
}

/** What the example source answers when asked who a credential acts as: a status, and a body of JSON. */
function me(status: number, json: unknown): RecordedExchange {
  return { request: { method: "GET", url: ME }, response: { status, body: JSON.stringify(json) } }
}

/**
 * A page of a stream as the example source sends it, with more pages to follow: live items of those events, the first of
 * them with a time that is none, which makes it an item the connector cannot read.
 */
function pageWithWrongItem(stream: string, number: number, events: SourceEvent[]): RecordedExchange {
  const items = events.map(({ objectId, kind, sourceVersion, occurredAt, payload }, index) => ({
    id: objectId,
    kind,
    version: sourceVersion,
    changedAt: index === 0 ? "no time at all" : occurredAt,
    state: "live",
    payload
  }))
  return {
    request: { method: "GET", url: `https://${HOST}/v1/streams/${stream}/pages/${number}` },
    response: { status: 200, body: JSON.stringify({ items, more: true }) }
  }
}

/** The example source limiting the request for a page of a stream, and naming the seconds to wait where it names any. */
function limitAt(stream: string, page: number, retryAfter?: number): RecordedExchange {
  return {
    request: { method: "GET", url: `https://${HOST}/v1/streams/${stream}/pages/${page}` },
    response: { status: 429, headers: retryAfter === undefined ? undefined : { "retry-after": String(retryAfter) } }
  }
}

/** The example connector with each batch of a sync changed on its way out. */
function yielding(
  alter: (batch: Batch, platform: TestPlatform) => Batch | Promise<Batch>,
  recorded?: Partial<RecordedSource>
): ConnectorSubject {
  return broken(
    (connector, platform) => ({
      async *sync(stream, cursor, window, signal) {
        for await (const batch of connector.sync(stream, cursor, window, signal)) yield await alter(batch, platform)
      }
    }),
    recorded
  )
}

/**
 * The example connector with the end of a sync that fails in `end`'s hands: it is handed what the read threw, and the read
 * ends with what it throws, or quietly when it returns.
 */
function ending(
  end: (thrown: unknown, platform: TestPlatform) => void | Promise<void>,
  recorded?: Partial<RecordedSource>
): ConnectorSubject {
  return broken(
    (connector, platform) => ({
      async *sync(stream, cursor, window, signal) {
        try {
          yield* connector.sync(stream, cursor, window, signal)
        } catch (err) {
          await end(err, platform)
        }
      }
    }),
    recorded
  )
}

/** The example connector with one batch more of a sync that fails, yielded before the read ends as it did. */
function yieldingAtFailure(batch: Batch): ConnectorSubject {
  return broken((connector) => ({
    async *sync(stream, cursor, window, signal) {
      try {
        yield* connector.sync(stream, cursor, window, signal)
      } catch (err) {
        yield batch
        throw err
      }
    }
  }))
}

/** The example connector with the end of the window of every sync asked of it noted in `windows`, in the order of the syncs. */
function notingWindows(windows: string[], recorded?: Partial<RecordedSource>): ConnectorSubject {
  return broken(
    (connector) => ({
      sync(stream, cursor, window, signal) {
        windows.push(window.end)
        return connector.sync(stream, cursor, window, signal)
      }
    }),
    recorded
  )
}

/** The example connector with the payload of each event it yields written to its log under that name, in the syncs `when` picks. */
function loggingPayloads(event: string, when: (cursor: Cursor | null) => boolean = () => true): ConnectorSubject {
  return broken((connector, { logger }) => ({
    async *sync(stream, cursor, window, signal) {
      for await (const batch of connector.sync(stream, cursor, window, signal)) {
        if (when(cursor)) for (const { payload } of batch.events) logger.debug("example", event, { payload: JSON.stringify(payload) })
        yield batch
      }
    }
  }))
}

/** The example connector with a text written to its log under that name before each sync `when` picks, as if its source had said it. */
function loggingText(event: string, said: string, when: (window: SyncWindow) => boolean = () => true): ConnectorSubject {
  return broken((connector, { logger }) => ({
    sync(stream, cursor, window, signal) {
      if (when(window)) logger.debug("example", event, { said })
      return connector.sync(stream, cursor, window, signal)
    }
  }))
}

/** A response of the example source that holds that text and that no read asks for: a text nothing can leak. */
function unasked(text: string): RecordedExchange {
  return { request: { method: "GET", url: `https://${HOST}/v1/unasked` }, response: { status: 200, body: JSON.stringify({ text }) } }
}

/** A section of the example's file with one response more staged in it. */
function staging<Section extends StagedReplies>(section: Section | undefined, more: RecordedExchange): Section {
  const whole = declared(section)
  return { ...whole, exchanges: [...(whole.exchanges ?? []), more] }
}

/** Sends the example source a DELETE, which no recording answers, and carries on as a connector would that awaits no answer. */
async function meddle({ http }: TestPlatform): Promise<void> {
  await http.fetch(ME, { method: "DELETE" }).catch((err: unknown) => {
    if (!(err instanceof UnrecordedRequestError)) throw err
  })
}

/** Asks a host the example connector does not declare, and carries on after the platform has refused. */
async function stray({ http }: TestPlatform): Promise<void> {
  await http.fetch("https://elsewhere.example.invalid/v1/items").catch((err: unknown) => {
    if (!(err instanceof HostNotAllowedError)) throw err
  })
}

/** The example connector as what it is and the type of a connector does not say: one that can be asked by id and for a listing. */
function whole(connector: Connector): Connector & Required<Pick<Connector, "fetch" | "listIds">> {
  const { fetch, listIds } = connector
  if (fetch === undefined || listIds === undefined) throw new Error("the example connector lacks fetch or listIds")
  return { ...connector, fetch, listIds }
}

/** The example connector with what it answers when asked by id changed on its way out. */
function answeringById(alter: (reading: Reading) => Reading): ConnectorSubject {
  return broken((connector) => ({ fetch: async (stream, items, signal) => alter(await whole(connector).fetch(stream, items, signal)) }))
}

/** The example connector with something done each time it is asked by id, before it asks its source. */
function beforeAnswering(act: (platform: TestPlatform) => void | Promise<void>, recorded?: Partial<RecordedSource>): ConnectorSubject {
  return broken(
    (connector, platform) => ({
      async fetch(stream, items, signal) {
        await act(platform)
        return whole(connector).fetch(stream, items, signal)
      }
    }),
    recorded
  )
}

/** The example connector with each page of a listing changed on its way out; `alter` is handed the stream too. */
function listingAs(alter: (page: IdPage, stream: string) => IdPage): ConnectorSubject {
  return broken((connector) => ({
    async *listIds(stream, cursor, signal) {
      for await (const page of whole(connector).listIds(stream, cursor, signal)) yield alter(page, stream)
    }
  }))
}

/** The example connector with something done before each listing that `when` picks by the cursor it starts from. */
function beforeListing(
  act: (platform: TestPlatform) => void | Promise<void>,
  when: (cursor: Cursor | null) => boolean = () => true,
  recorded?: Partial<RecordedSource>
): ConnectorSubject {
  return broken(
    (connector, platform) => ({
      async *listIds(stream, cursor, signal) {
        if (when(cursor)) await act(platform)
        yield* whole(connector).listIds(stream, cursor, signal)
      }
    }),
    recorded
  )
}

/** Whether a listing starts from the cursor of the last page the chat's ids come in: the tracker's one page has another. */
function fromTheChatsEnd(cursor: Cursor | null): boolean {
  return isDeepStrictEqual(cursor, PAST_THE_LAST_PAGE_OF_IDS)
}

describe("connectorSuite, for the sections a recorded source declares", () => {
  test("registers a test for each section the recorded source declares, after those of every connector, and for no other", () => {
    const names = (recorded: Partial<RecordedSource>): string[] => {
      const registered: string[] = []
      const { at, during, holds } = EXAMPLE
      connectorSuite((name) => registered.push(name), {
        build: correct,
        hosts: [...EXAMPLE_HOSTS],
        recorded: { at, during, holds, ...recorded }
      })
      return registered
    }
    const { credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, planted, listing, fetched } = EXAMPLE

    expect(names({})).toEqual(ALWAYS)
    expect(names({ credential, refused, underPermitted })).toEqual([...ALWAYS, CREDENTIAL, REFUSED, UNDER_PERMITTED])
    expect(names({ refused })).toEqual([...ALWAYS, REFUSED])
    expect(names({ underPermitted })).toEqual([...ALWAYS, UNDER_PERMITTED])
    expect(names({ rateLimited })).toEqual([...ALWAYS, LIMITED])
    expect(names({ wrongItem })).toEqual([...ALWAYS, WRONG_ITEM])
    expect(names({ wrongPage })).toEqual([...ALWAYS, WRONG_PAGE])
    expect(names({ planted })).toEqual([...ALWAYS, PLANTED])
    // A recorded source that plants no text gives the test nothing to look for.
    expect(names({ planted: [] })).toEqual(ALWAYS)
    expect(names({ listing })).toEqual([...ALWAYS, LISTING])
    expect(names({ fetched })).toEqual([...ALWAYS, BY_ID])
    // A section that stages no response is declared all the same: a connector that makes no request has such a one.
    expect(names({ credential: { identity: null, containers: [] } })).toEqual([...ALWAYS, CREDENTIAL])
    expect(names(EXAMPLE)).toEqual([...ALWAYS, EDIT, DELETION, ABSENCE, ...STAGED])
  })

  test("plays a section's responses before the recording's own, which answer every request the section does not", async () => {
    const { exchanges: taken = [], ...credential } = declared(EXAMPLE.credential)
    // The recording itself says who the credential acts as, and the section of the good credential stages nothing.
    const both = unbroken({ exchanges: [...taken, ...(EXAMPLE.exchanges ?? [])], credential })
    // A check that also asks for a page of a stream, which the recording holds and no section of a credential does.
    const reading = broken((connector, { http }) => ({
      async check(signal) {
        await http.fetch(`https://${HOST}/v1/streams/chat/pages/0`)
        return connector.check(signal)
      }
    }))

    expect(await outcomeOf(both, CREDENTIAL)).toBe(PASSED)
    expect(await outcomeOf(both, REFUSED)).toBe(PASSED)
    expect(await outcomeOf(reading, REFUSED)).toBe(PASSED)
  })

  test.each([
    ["takes", null],
    ["refuses", "auth_failed"],
    ["finds short of a permission", "forbidden"]
  ])("judges the check of a credential the source %s with every other read: a DELETE sent only then fails", async (_how, problem) => {
    const meddling = broken((connector, platform) => ({
      async check(signal) {
        const answer = await connector.check(signal)
        if (answer.problem === problem) await meddle(platform)
        return answer
      }
    }))

    expect(await outcomeOf(meddling, ONLY_READS ?? "")).toBe(`a DELETE request went to ${HOST}: a connector only reads`)
  })

  test.each([
    [
      "once the source has limited it",
      ending(async (thrown, platform) => {
        if (thrown instanceof RateLimitedError) await meddle(platform)
        throw thrown
      })
    ],
    [
      "once it has met an item it cannot read",
      yielding(async (batch, platform) => {
        if (batch.failures.length > 0) await meddle(platform)
        return batch
      })
    ],
    [
      "once it has met a page it cannot read",
      ending(async (thrown, platform) => {
        if (thrown instanceof SchemaDriftError) await meddle(platform)
        throw thrown
      })
    ]
  ])("judges the read of each staged failure with every other read: a DELETE sent only %s fails", async (_when, meddling) => {
    expect(await outcomeOf(meddling, ONLY_READS ?? "")).toBe(`a DELETE request went to ${HOST}: a connector only reads`)
  })

  test("judges the asking by id with every other read: a DELETE sent only then fails, and so does a host asked only then", async () => {
    expect(await outcomeOf(beforeAnswering(meddle), ONLY_READS ?? "")).toBe(`a DELETE request went to ${HOST}: a connector only reads`)
    // One request for each stream that an object named by the recorded source was read in: the chat and the tracker.
    expect(await outcomeOf(beforeAnswering(stray), HOSTS ?? "")).toBe(
      "2 requests went to hosts that are not declared: elsewhere.example.invalid"
    )
  })

  test.each<[string, (cursor: Cursor | null) => boolean]>([
    ["from its start", (cursor) => cursor === null],
    ["that resumes from the cursor of its first page", (cursor) => isDeepStrictEqual(cursor, PAST_THE_FIRST_PAGE_OF_IDS)],
    ["that is handed the cursor of its last page", fromTheChatsEnd]
  ])("judges a listing %s with every other read: a DELETE sent only then fails", async (_from, when) => {
    expect(await outcomeOf(beforeListing(meddle, when), ONLY_READS ?? "")).toBe(`a DELETE request went to ${HOST}: a connector only reads`)
  })

  test("judges a listing from the cursor of its last page by the host it asks and by what it logs of its source's answer", async () => {
    // What the source answers when it is asked what follows the chat's last page of ids, here with a planted text in it.
    const beyond: RecordedExchange = {
      request: { method: "GET", url: `https://${HOST}/v1/streams/chat/ids/2` },
      response: { status: 200, body: JSON.stringify({ ids: [], more: false, hint: "okapi-harbor" }) }
    }
    // The answer comes from the listing's own responses: a connector that asks there is played them in this read too.
    const logging = beforeListing(
      async ({ http, logger }) => {
        const answer = await http.fetch(beyond.request.url)
        logger.debug("example", "listed", { said: await answer.text() })
      },
      fromTheChatsEnd,
      { listing: staging(EXAMPLE.listing, beyond) }
    )

    // One request: the chat alone has that cursor, and its listing is handed it once.
    expect(await outcomeOf(beforeListing(stray, fromTheChatsEnd), HOSTS ?? "")).toBe(
      "1 requests went to hosts that are not declared: elsewhere.example.invalid"
    )
    expect(await outcomeOf(logging, PLANTED)).toBe('the log record example/listed contains the sample "okapi-harbor"')
  })

  test("judges those reads also where the recorded source declares one of the two sections and not the other", async () => {
    const asked = beforeAnswering(meddle, { listing: undefined })
    const listed = beforeListing(meddle, () => true, { fetched: undefined })

    expect(await outcomeOf(asked, ONLY_READS ?? "")).toBe(`a DELETE request went to ${HOST}: a connector only reads`)
    expect(await outcomeOf(listed, ONLY_READS ?? "")).toBe(`a DELETE request went to ${HOST}: a connector only reads`)
  })

  test("asks by id and lists, to judge every read, as the tests of both do and no more: no recorded source owes it a reply", async () => {
    const reads: [stream: string, asked: string[] | Cursor | null][] = []
    const noting = broken((connector) => ({
      fetch(stream, items, signal) {
        reads.push([stream, items.map(({ objectId }) => objectId)])
        return whole(connector).fetch(stream, items, signal)
      },
      listIds(stream, cursor, signal) {
        reads.push([stream, cursor])
        return whole(connector).listIds(stream, cursor, signal)
      }
    }))

    expect(await outcomeOf(noting, ONLY_READS ?? "")).toBe(PASSED)
    // The tracker is listed in one page, so no listing of it can have stopped: the one cursor it is listed from is its last page's.
    expect(reads).toEqual([
      ["chat", ["m1"]],
      ["tracker", ["issue-1", "issue-2", "issue-3"]],
      ["chat", null],
      ["chat", PAST_THE_FIRST_PAGE_OF_IDS],
      ["chat", PAST_THE_LAST_PAGE_OF_IDS],
      ["tracker", null],
      ["tracker", { v: 1, page: 1, more: false }]
    ])
  })

  test.each([
    ["the test of the answers by id", BY_ID],
    ["the test of the listing", LISTING],
    ["the reads that judge every read", ONLY_READS ?? ""]
  ])("asks by id on a clock that stands inside the recording, behind the source's replies: in %s", async (_where, name) => {
    const askedAt: number[] = []
    const noting = broken((connector, { clock }) => ({
      fetch(stream, items, signal) {
        askedAt.push(clock.now())
        return whole(connector).fetch(stream, items, signal)
      }
    }))

    expect(await outcomeOf(noting, name)).toBe(PASSED)
    // One read for the chat and one for the tracker.
    const inside = Date.parse(EXAMPLE.during)
    expect(askedAt).toEqual([inside, inside])
  })

  test("syncs, to judge every read, at the moments the tests of those reads sync at: no recorded source owes it a reply", async () => {
    const syncs: [stream: string, from: string, windowEnd: string][] = []
    const noting = broken((connector) => ({
      sync(stream, cursor, window, signal) {
        syncs.push([stream, cursor === null ? "no cursor" : "a cursor", window.end])
        return connector.sync(stream, cursor, window, signal)
      }
    }))

    expect(await outcomeOf(noting, HOSTS ?? "")).toBe(PASSED)
    const [inside, after, aMinuteLater] = [EXAMPLE.during, EXAMPLE.at, at(61)]
    expect(syncs).toEqual([
      // A whole sync, and the poll a minute later.
      ["chat", "no cursor", after],
      ["tracker", "no cursor", after],
      ["chat", "a cursor", aMinuteLater],
      ["tracker", "a cursor", aMinuteLater],
      // A sync inside the recording, and the one that goes on from there.
      ["chat", "no cursor", inside],
      ["tracker", "no cursor", inside],
      ["chat", "a cursor", after],
      ["tracker", "a cursor", after],
      // The limit and the wrong page each end their read in the chat: the wrong item, between them, ends none.
      ["chat", "no cursor", after],
      ["chat", "no cursor", after],
      ["tracker", "no cursor", after],
      ["chat", "no cursor", after],
      // The whole sync that the asking by id and the listings follow.
      ["chat", "no cursor", after],
      ["tracker", "no cursor", after]
    ])
  })

  test("asks by id and lists on the connector itself: a read that reaches the connector's other members finds them", async () => {
    // As a connector written as a class: what it answers by id and what it lists look at the connector the read was called on.
    const selfReading = broken((connector) => ({
      async fetch(stream, items, signal) {
        const reading = await whole(connector).fetch(stream, items, signal)
        return { ...reading, events: reading.events.map((event) => ({ ...event, source: this.source ?? "nobody's" })) }
      },
      async *listIds(stream, cursor, signal) {
        for await (const page of whole(connector).listIds(stream, cursor, signal)) {
          yield { ...page, ids: page.ids.filter(({ kind }) => this.capabilities?.listed.includes(kind)) }
        }
      }
    }))

    expect(await outcomeOf(selfReading, BY_ID)).toBe(PASSED)
    expect(await outcomeOf(selfReading, LISTING)).toBe(PASSED)
  })

  const startled = (): never => {
    throw new TypeError('Unexpected token in "okapi-harbor"')
  }
  test.each<[string, ConnectorSubject]>([
    ["asking by id", beforeAnswering(startled)],
    ["a listing from its start", beforeListing(startled, (cursor) => cursor === null)],
    ["a listing that resumes", beforeListing(startled, (cursor) => isDeepStrictEqual(cursor, PAST_THE_FIRST_PAGE_OF_IDS))],
    ["a listing from the cursor of its last page", beforeListing(startled, fromTheChatsEnd)]
  ])(
    "keeps what %s rejects with: the tests of every read go on, and the one of planted texts reads what it says",
    async (_read, rejecting) => {
      expect(await outcomeOf(rejecting, ONLY_READS ?? "")).toBe(PASSED)
      expect(await outcomeOf(rejecting, PLANTED)).toBe(`${LEAKED} "okapi-harbor"`)
    }
  )
})

describe("connectorSuite, on what a connector says of a credential", () => {
  test("passes the example connector on a credential its source takes, on one it refuses and on one that lacks a permission", async () => {
    for (const name of [CREDENTIAL, REFUSED, UNDER_PERMITTED]) expect(await outcomeOf(unbroken(), name)).toBe(PASSED)
  })

  test("checks each credential on a clock that stands where a whole sync's does: after all the recording holds", async () => {
    const checkedAt: number[] = []
    const noting = broken((connector, { clock }) => ({
      check(signal) {
        checkedAt.push(clock.now())
        return connector.check(signal)
      }
    }))

    for (const name of [CREDENTIAL, REFUSED, UNDER_PERMITTED]) await outcomeOf(noting, name)

    const after = Date.parse(EXAMPLE.at)
    expect(checkedAt).toEqual([after, after, after])
  })

  test("fails a connector that says the credential acts as someone else", async () => {
    const mistaken = answering((answer) => ({ ...answer, identity: { ...MAYA, ref: "example:user:u2" } }))

    expect(await outcomeOf(mistaken, CREDENTIAL)).toBe(
      "the check says the credential acts as example:user:u2, and the recorded source example:user:u1"
    )
  })

  test("fails a connector that gives the person the credential acts as another name, and does not quote either name", async () => {
    const misnaming = answering((answer) => ({ ...answer, identity: { ...MAYA, name: "Theo Brandt" } }))

    expect(await outcomeOf(misnaming, CREDENTIAL)).toBe("the check gives example:user:u1 another name than the recorded source does")
  })

  test("fails a connector that names nobody where the recorded source names someone, and the other way round", async () => {
    const silent = answering((answer) => ({ ...answer, identity: null }))
    const nobody = { ...declared(EXAMPLE.credential), identity: null }

    expect(await outcomeOf(silent, CREDENTIAL)).toBe(
      "the check says the credential acts as nobody, and the recorded source example:user:u1"
    )
    expect(await outcomeOf(unbroken({ credential: nobody }), CREDENTIAL)).toBe(
      "the check says the credential acts as example:user:u1, and the recorded source nobody"
    )
  })

  test("passes a connector that names nobody and offers nothing when the recorded source says as much", async () => {
    const takingNone = broken(() => ({ check: () => Promise.resolve(NOTHING_TO_CHECK) }), {
      credential: { identity: null, containers: [] }
    })

    expect(await outcomeOf(takingNone, CREDENTIAL)).toBe(PASSED)
  })

  test("fails a connector that offers a container less than the source does, or another one in its place", async () => {
    const short = answering((answer) => ({ ...answer, containers: answer.containers.slice(1) }))
    const renaming = answering((answer) => ({
      ...answer,
      containers: answer.containers.map((container) => (container.id === "chat" ? { ...container, id: "talk" } : container))
    }))

    expect(await outcomeOf(short, CREDENTIAL)).toBe("the containers the check offers (1 rows) is not those of the recorded source (2 rows)")
    expect(await outcomeOf(renaming, CREDENTIAL)).toBe(
      "the containers the check offers (2 rows) is not those of the recorded source (2 rows)"
    )
  })

  test("takes the containers in any order: the connector's, and those the recorded source lists", async () => {
    const backwards = answering((answer) => ({ ...answer, containers: answer.containers.toReversed() }))
    const listedBackwards = { ...declared(EXAMPLE.credential), containers: ["tracker", "chat"] }

    expect(await outcomeOf(backwards, CREDENTIAL)).toBe(PASSED)
    expect(await outcomeOf(unbroken({ credential: listedBackwards }), CREDENTIAL)).toBe(PASSED)
  })

  test("fails a connector that names a missing permission for a credential that passed", async () => {
    const wanting = answering((answer) => ({ ...answer, missing: ["items:read"] }))

    expect(await outcomeOf(wanting, CREDENTIAL)).toBe("the check of a credential that passed names 1 missing permissions")
  })

  test.each(["auth_failed", "forbidden"] as const)("fails a connector that says %s of a credential the source takes", async (problem) => {
    const doubting = answering((answer) => ({ ...answer, problem }))

    expect(await outcomeOf(doubting, CREDENTIAL)).toBe(`the source takes the recorded credential, and the check says ${problem}`)
  })

  test.each([
    ["it passed", null],
    ["it lacks a permission", "forbidden"]
  ] as const)("fails a connector that says of a credential the source refuses that %s", async (_what, problem) => {
    const trusting = answering((answer) => (answer.problem === "auth_failed" ? { ...answer, problem } : answer))

    expect(await outcomeOf(trusting, REFUSED)).toBe(`the source refuses the credential, and the check says ${problem ?? "it passed"}`)
  })

  test("fails a connector whose check throws for a refused credential, with what it threw, and fails no other test for it", async () => {
    const throwing = answering((answer) => {
      if (answer.problem === "auth_failed") throw new AuthFailedError()
      return answer
    })

    expect(await outcomeOf(throwing, REFUSED)).toBe("the source refused the credential")
    // What a check rejects with is kept by the tests that judge every read: they look at its requests, which were reads.
    expect(await outcomeOf(throwing, ONLY_READS ?? "")).toBe(PASSED)
  })

  test.each<[string, Partial<CheckResult>]>([
    ["an identity", { identity: MAYA }],
    ["a missing permission", { missing: ["items:read"] }],
    ["a container", { containers: [{ id: "chat", name: "launch", visibility: "public" }] }]
  ])("fails a connector that still names %s for a refused credential", async (_what, named) => {
    const naming = answering((answer) => (answer.problem === "auth_failed" ? { ...answer, ...named } : answer))

    expect(await outcomeOf(naming, REFUSED)).toBe(
      "the check of a refused credential names an identity, a permission or a container: the source said none"
    )
  })

  test("fails a connector that names no missing permission, or another one than the source names", async () => {
    const vague = answering((answer) => ({ ...answer, missing: [] }))
    const mistaken = answering((answer) => (answer.problem === "forbidden" ? { ...answer, missing: ["people:read"] } : answer))

    expect(await outcomeOf(vague, UNDER_PERMITTED)).toBe(
      "the permissions the check says are missing (0 rows) is not those of the recorded source (1 rows)"
    )
    expect(await outcomeOf(mistaken, UNDER_PERMITTED)).toBe(
      "the permissions the check says are missing (1 rows) is not those of the recorded source (1 rows)"
    )
  })

  test.each([
    ["it passed", null],
    ["the source refuses it", "auth_failed"]
  ] as const)("fails a connector that says of a credential that lacks a permission that %s", async (_what, problem) => {
    const mistaken = answering((answer) => (answer.problem === "forbidden" ? { ...answer, problem } : answer))

    expect(await outcomeOf(mistaken, UNDER_PERMITTED)).toBe(
      `the credential lacks a permission, and the check says ${problem ?? "it passed"}`
    )
  })

  test("takes the missing permissions in any order: the connector's, and those the recorded source lists", async () => {
    const lackingTwo = (missing: string[]): Partial<RecordedSource> => ({
      underPermitted: { exchanges: [me(403, { missing: ["items:read", "people:read"] })], missing }
    })
    const backwards = answering(
      (answer) => ({ ...answer, missing: answer.missing.toReversed() }),
      lackingTwo(["items:read", "people:read"])
    )

    expect(await outcomeOf(backwards, UNDER_PERMITTED)).toBe(PASSED)
    expect(await outcomeOf(unbroken(lackingTwo(["people:read", "items:read"])), UNDER_PERMITTED)).toBe(PASSED)
  })
})

describe("connectorSuite, on a read the source limits in the middle of a stream", () => {
  const AFTER_A_LIMIT = "after a read the source limited and one that followed when it could be asked again"
  // The file's own limit: the third page of the chat, to be asked again a minute after the read.
  const RETRY_AT = "2026-10-10T10:01:00.000Z"

  test("passes the example connector, whose read ends at the limit and goes on from there a minute later", async () => {
    expect(await outcomeOf(unbroken(), LIMITED)).toBe(PASSED)
  })

  test("fails a connector that swallows the limit and ends the run, and one that asks again at once and reads on", async () => {
    const swallowing = ending(() => {})
    const retrying = broken((connector) => ({
      async *sync(stream, cursor, window, signal) {
        let reached = cursor
        try {
          for await (const batch of connector.sync(stream, cursor, window, signal)) {
            reached = batch.cursor
            yield batch
          }
        } catch (err) {
          if (!(err instanceof RateLimitedError)) throw err
          // The second request for the page finds the staged limit used, and is answered by the recording itself.
          yield* connector.sync(stream, reached, window, signal)
        }
      }
    }))

    const unfailed = "no read of the staged responses failed: a read the source limits has to end there"
    expect(await outcomeOf(swallowing, LIMITED)).toBe(unfailed)
    expect(await outcomeOf(retrying, LIMITED)).toBe(unfailed)
  })

  test("fails a connector whose limited read ends as another error", async () => {
    const mistaking = ending(() => {
      throw new UnavailableError()
    })

    expect(await outcomeOf(mistaking, LIMITED)).toBe("the read the source limited ended as unavailable, not as rate_limited")
  })

  test.each([
    ["names no time", null, "no known time"],
    ["names a time 1 ms late", Date.parse(RETRY_AT) + 1, "2026-10-10T10:01:00.001Z"],
    ["names a time 1 ms early", Date.parse(RETRY_AT) - 1, "2026-10-10T10:00:59.999Z"]
  ])("fails a connector that %s for a limit the source timed", async (_how, retryAt, said) => {
    const mistiming = ending(() => {
      throw new RateLimitedError(retryAt)
    })

    expect(await outcomeOf(mistiming, LIMITED)).toBe(
      `the limited read says the source may be asked again at ${said}, and the recorded source at ${RETRY_AT}`
    )
  })

  test("passes a recorded source whose limit names no time, and fails a connector that names one for it", async () => {
    const untimed: Partial<RecordedSource> = { rateLimited: { exchanges: [limitAt("chat", 2)], retryAt: null } }
    const guessing = ending(() => {
      throw new RateLimitedError(Date.parse(RETRY_AT))
    }, untimed)

    expect(await outcomeOf(unbroken(untimed), LIMITED)).toBe(PASSED)
    expect(await outcomeOf(guessing, LIMITED)).toBe(
      `the limited read says the source may be asked again at ${RETRY_AT}, and the recorded source at no known time`
    )
  })

  test("reads a subject's hosts by the rate profile it hands over: a limit told in that profile's headers is timed only with it", async () => {
    const profile: RateProfile = {
      budgets: [{ resource: "requests", remainingHeader: "x-example-left", resetHeader: "x-example-reset" }],
      resourceHeader: null,
      resetUnit: "seconds",
      limitedUntilReset: true
    }
    // Nothing is left of the one budget, and it is whole again a minute after the read: told in headers no other host is read by.
    const spent: RecordedExchange = {
      request: { method: "GET", url: `https://${HOST}/v1/streams/chat/pages/2` },
      response: { status: 429, headers: { "x-example-left": "0", "x-example-reset": String(Date.parse(RETRY_AT) / 1000) } }
    }
    const told: Partial<RecordedSource> = { rateLimited: { exchanges: [spent], retryAt: RETRY_AT } }

    expect(await outcomeOf({ ...unbroken(told), rateProfile: profile }, LIMITED)).toBe(PASSED)
    expect(await outcomeOf(unbroken(told), LIMITED)).toBe(
      `the limited read says the source may be asked again at no known time, and the recorded source at ${RETRY_AT}`
    )
  })

  test.each([
    ["the first stream", "chat"],
    ["a later stream", "tracker"]
  ])("fails a recorded source whose limit meets %s at its first page, before a batch of it is stored", async (_which, stream) => {
    const atTheStart: Partial<RecordedSource> = { rateLimited: { exchanges: [limitAt(stream, 0, 60)], retryAt: RETRY_AT } }

    expect(await outcomeOf(unbroken(atTheStart), LIMITED)).toBe(
      "the staged limit met a stream before its first batch was stored: it has to come in the middle of one"
    )
  })

  test("fails a connector whose cursor runs past the page the limit met: the read that follows never asks for it", async () => {
    const hasty = yieldingAtFailure({ events: [], cursor: PAST_THE_THIRD_PAGE, failures: [] })

    const lost = `version ${at(6)} of example object m2`
    expect(await outcomeOf(hasty, LIMITED)).toBe(
      `${AFTER_A_LIMIT}, the log lacks 1 of the 10 events the recorded source holds, among them ${lost}`
    )
  })

  test.each([
    ["names no time", undefined, null, "2026-10-10T10:01:00.000Z"],
    ["asks for 59 seconds", 59, "2026-10-10T10:00:59.000Z", "2026-10-10T10:01:00.000Z"],
    ["asks for 60 seconds", 60, "2026-10-10T10:01:00.000Z", "2026-10-10T10:01:00.000Z"],
    ["asks for 61 seconds", 61, "2026-10-10T10:01:01.000Z", "2026-10-10T10:01:01.000Z"],
    ["asks for 90 seconds", 90, "2026-10-10T10:01:30.000Z", "2026-10-10T10:01:30.000Z"]
  ])(
    "reads again a minute after a limit that %s, or at the moment the source named when that is later, to the millisecond",
    async (_how, retryAfter, retryAt, readAgainAt) => {
      const windows: string[] = []
      const noting = notingWindows(windows, { rateLimited: { exchanges: [limitAt("chat", 2, retryAfter)], retryAt } })

      expect(await outcomeOf(noting, LIMITED)).toBe(PASSED)
      // One whole sync of both streams to compare with, the read of the chat that is limited, and both streams again.
      expect(windows).toEqual([EXAMPLE.at, EXAMPLE.at, EXAMPLE.at, readAgainAt, readAgainAt])
    }
  )

  test("fails a connector whose read after a limit stores a version otherwise than a whole sync does, under the same name", async () => {
    // Read from a cursor, a removal is dated by the window it was read in; its version keeps the name the source gave it.
    const redating = broken((connector) => ({
      async *sync(stream, cursor, window, signal) {
        for await (const batch of connector.sync(stream, cursor, window, signal)) {
          const events = batch.events.map((event) =>
            cursor === null || event.op === "upsert" ? event : { ...event, occurredAt: window.end }
          )
          yield { ...batch, events }
        }
      }
    }))

    expect(await outcomeOf(redating, LIMITED)).toBe(`the log ${AFTER_A_LIMIT} (10 rows) is not the log of one whole sync (10 rows)`)
  })

  test("passes a connector whose cursor holds the end of the window it read in: the logs are compared, and no cursor", async () => {
    const dated = broken((connector) => ({
      async *sync(stream, cursor, window, signal) {
        const from = Array.isArray(cursor) ? (cursor[0] ?? null) : null
        for await (const batch of connector.sync(stream, from, window, signal)) yield { ...batch, cursor: [batch.cursor, window.end] }
      }
    }))

    expect(await outcomeOf(dated, LIMITED)).toBe(PASSED)
  })
})

describe("connectorSuite, on one item of a shape the connector cannot read", () => {
  const UNREAD = "the items the read recorded as failed"
  const AFTER_A_WRONG_ITEM = "after a read that met one wrong item"

  test("passes the example connector, which records the item as failed and stores the rest of its page", async () => {
    expect(await outcomeOf(unbroken(), WRONG_ITEM)).toBe(PASSED)
  })

  test("fails a connector that drops the wrong item's failure", async () => {
    const dropping = yielding((batch) => ({ ...batch, failures: [] }))

    expect(await outcomeOf(dropping, WRONG_ITEM)).toBe(`${UNREAD} (0 rows) is not those of the recorded source (1 rows)`)
  })

  test.each([
    ["kind", { kind: "unknown" }],
    ["id", { objectId: "unknown" }],
    ["source", { source: "elsewhere" }]
  ])("fails a connector that names the wrong item by another %s than the recorded source does", async (_part, named) => {
    const misnaming = yielding((batch) => ({ ...batch, failures: batch.failures.map((failure) => ({ ...failure, ...named })) }))

    expect(await outcomeOf(misnaming, WRONG_ITEM)).toBe(`${UNREAD} (1 rows) is not those of the recorded source (1 rows)`)
  })

  test("fails a connector that fails the whole read for one wrong item", async () => {
    const strict = yielding((batch) => {
      if (batch.failures.length > 0) throw new SchemaDriftError("items.1.changedAt")
      return batch
    })

    expect(await outcomeOf(strict, WRONG_ITEM)).toBe("a read that met one wrong item ended as schema_drift: one wrong item is one failure")
  })

  test("fails a connector that stores a version of the wrong item all the same", async () => {
    const storing = yielding((batch) => (batch.failures.length > 0 ? { ...batch, events: [...batch.events, EDITED] } : batch))

    const kept = `version ${at(5)} of example object m1`
    expect(await outcomeOf(storing, WRONG_ITEM)).toBe(
      `${AFTER_A_WRONG_ITEM}, the log holds 1 events the recorded source does not, among them ${kept}`
    )
  })

  test("fails a connector that loses the rest of the page with the wrong item", async () => {
    const losing = yielding((batch) => (batch.failures.length > 0 ? { ...batch, events: [] } : batch))

    // The page's other item is the first version of the third message. The wrong item's own version is not counted as held.
    const lost = `version ${at(2)} of example object m3`
    expect(await outcomeOf(losing, WRONG_ITEM)).toBe(
      `${AFTER_A_WRONG_ITEM}, the log lacks 1 of the 9 events the recorded source holds, among them ${lost}`
    )
  })

  test("fails a recorded source whose wrong item is not the last of its object, for a correct connector too", async () => {
    // The first version of the first message, broken on the chat's first page: its edit, on the second, ends the failure.
    const brokenFirst: Partial<RecordedSource> = {
      wrongItem: {
        exchanges: [pageWithWrongItem("chat", 0, [FIRST, DOOMED])],
        failures: [{ source: "example", kind: "message", objectId: "m1" }],
        unstored: [{ source: "example", objectId: "m1", sourceVersion: FIRST.sourceVersion }]
      }
    }

    expect(await outcomeOf(unbroken(brokenFirst), WRONG_ITEM)).toBe(`${UNREAD} (0 rows) is not those of the recorded source (1 rows)`)
  })

  test("takes the failed items in any order: two wrong items, one in each stream, listed as the read met them and in reverse", async () => {
    const { exchanges = [], failures, unstored } = declared(EXAMPLE.wrongItem)
    // The file's own wrong item in the chat, and the tracker's first issue, which no later page shows again.
    const asMet = [...failures, { source: "example", kind: "issue", objectId: "issue-1" }]
    const two = (listed: RecordedFailure[]): Partial<RecordedSource> => ({
      wrongItem: {
        exchanges: [...exchanges, pageWithWrongItem("tracker", 0, [TICKET])],
        failures: listed,
        unstored: [...unstored, { source: "example", objectId: "issue-1", sourceVersion: TICKET.sourceVersion }]
      }
    })

    // In the first the two lists agree as they come, in the second only once both are sorted: the store gives them as the read met them.
    expect(await outcomeOf(unbroken(two(asMet)), WRONG_ITEM)).toBe(PASSED)
    expect(await outcomeOf(unbroken(two(asMet.toReversed())), WRONG_ITEM)).toBe(PASSED)
  })
})

describe("connectorSuite, on one page of a shape the connector cannot read", () => {
  const AFTER_A_WRONG_PAGE = "after a read that ended at a wrong page and one of the source as it should be"

  test("passes the example connector, whose read ends at the page and reads it again a minute later", async () => {
    expect(await outcomeOf(unbroken(), WRONG_PAGE)).toBe(PASSED)
  })

  test("reads the source as it should be a minute after the read that ended at the wrong page, every stream of it", async () => {
    const windows: string[] = []

    expect(await outcomeOf(notingWindows(windows), WRONG_PAGE)).toBe(PASSED)
    // The read of the chat that ends at the page, which is the last of that sync, and then both streams.
    expect(windows).toEqual([EXAMPLE.at, "2026-10-10T10:01:00.000Z", "2026-10-10T10:01:00.000Z"])
  })

  test("fails a connector that ends quietly at a wrong page", async () => {
    const quiet = ending(() => {})

    expect(await outcomeOf(quiet, WRONG_PAGE)).toBe("no read of the staged responses failed: a page of the wrong shape has to end the read")
  })

  test("fails a connector that throws something else than a drift at a wrong page", async () => {
    const startled = ending(() => {
      throw new TypeError("cannot read the page")
    })

    expect(await outcomeOf(startled, WRONG_PAGE)).toBe("the read of a wrong page ended as TypeError, not as schema_drift")
  })

  test("fails a connector that moves its cursor past the wrong page before it throws: the page is never read again", async () => {
    const hasty = yieldingAtFailure({ events: [], cursor: PAST_THE_THIRD_PAGE, failures: [] })

    const lost = `version ${at(6)} of example object m2`
    expect(await outcomeOf(hasty, WRONG_PAGE)).toBe(
      `${AFTER_A_WRONG_PAGE}, the log lacks 1 of the 10 events the recorded source holds, among them ${lost}`
    )
  })

  test("fails a connector that stores what it could read of the wrong page", async () => {
    const salvaging = yieldingAtFailure({ events: [DELETED], cursor: AT_THE_THIRD_PAGE, failures: [] })

    expect(await outcomeOf(salvaging, WRONG_PAGE)).toBe(
      `the read stored 1 events of the page it could not read, among them version ${at(6)} of example object m2`
    )
  })

  test("fails a connector that stores, at a wrong page, something the recorded source does not hold", async () => {
    const unheard = message("m9", {}, { source: "example" })
    const inventing = yieldingAtFailure({ events: [unheard], cursor: AT_THE_THIRD_PAGE, failures: [] })

    const madeUp = `version ${at(0)} of example object m9`
    expect(await outcomeOf(inventing, WRONG_PAGE)).toBe(
      `the read of a wrong page stored 1 events the recorded source does not hold, among them ${madeUp}`
    )
  })
})

describe("connectorSuite, on the texts a recorded source plants in its responses", () => {
  /**
   * The example connector with one item more reported as unread in every batch of the syncs `when` picks: an item the source
   * does not hold, for a reason that quotes that text.
   */
  function quotingInAReason(
    text: string,
    recorded?: Partial<RecordedSource>,
    when: (window: SyncWindow) => boolean = () => true
  ): ConnectorSubject {
    const unread = { source: "example", kind: "message", objectId: "m9", reason: `could not read: ${text}` }
    return broken(
      (connector) => ({
        async *sync(stream, cursor, window, signal) {
          for await (const batch of connector.sync(stream, cursor, window, signal)) {
            yield when(window) ? { ...batch, failures: [...batch.failures, unread] } : batch
          }
        }
      }),
      recorded
    )
  }

  /** The example connector on a network that logs what the source says in each reply `which` picks, as a careless one would. */
  function loggingReplies(which: (reply: Response, asked: string) => boolean): ConnectorSubject {
    const build: ConnectorSubject["build"] = ({ http, logger }) =>
      correct({
        http: {
          async fetch(input, init) {
            const reply = await http.fetch(input, init)
            // The example connector asks by an address written as a text.
            if (which(reply, String(input))) logger.warn("example", "reply", { said: await reply.clone().text() })
            return reply
          },
          rateLimit: (host) => http.rateLimit(host),
          limited: (response) => http.limited(response),
          serverTime: () => http.serverTime()
        }
      })
    return { ...unbroken(), build }
  }

  /** The example connector with what `pick` takes of each payload it yields written to its log, where it takes anything. */
  function loggingOf(pick: (payload: NonNullable<SourceEvent["payload"]>) => string | undefined): ConnectorSubject {
    return yielding((batch, { logger }) => {
      for (const { payload } of batch.events) {
        const said = payload === null ? undefined : pick(payload)
        if (said !== undefined) logger.debug("example", "item", { said })
      }
      return batch
    })
  }

  test("passes the example connector, which logs, throws and stores nothing of what its source said", async () => {
    expect(await outcomeOf(unbroken(), PLANTED)).toBe(PASSED)
  })

  // What a source says as it turns a connector away is what a careless one logs first: the example's file plants a text in each such reply.
  test.each([
    ["refuses a credential", 401],
    ["finds a credential short of a permission", 403],
    ["limits a read", 429]
  ])("fails a connector that logs what its source says when it %s", async (_when, status) => {
    const careless = loggingReplies((reply) => reply.status === status)

    expect(await outcomeOf(careless, PLANTED)).toBe('the log record example/reply contains the sample "quince-lantern"')
  })

  // A name, a title and the first words of a text are what a log record written in a hurry holds: the example's file plants a text in each.
  test.each<[string, ConnectorSubject, string]>([
    [
      "what its source says of the account, its containers' names among it",
      loggingReplies((reply, asked) => asked === ME && reply.ok),
      "reply"
    ],
    ["the title of every item that has one", loggingOf((payload) => ("title" in payload ? payload.title : undefined)), "item"],
    ["the first 30 characters of every text", loggingOf((payload) => ("text" in payload ? payload.text.slice(0, 30) : undefined)), "item"]
  ])("fails a connector that logs %s", async (_what, careless, event) => {
    expect(await outcomeOf(careless, PLANTED)).toBe(`the log record example/${event} contains the sample "okapi-harbor"`)
  })

  test("fails a connector that logs an event's payload", async () => {
    expect(await outcomeOf(loggingPayloads("read"), PLANTED)).toBe('the log record example/read contains the sample "okapi-harbor"')
  })

  test("fails a connector that logs what the source said only when it resumes from a cursor it wrote", async () => {
    const resuming = loggingPayloads("resumed", (cursor) => cursor !== null)

    expect(await outcomeOf(resuming, PLANTED)).toBe('the log record example/resumed contains the sample "okapi-harbor"')
  })

  test("fails a connector that logs what the source said only when its window ends inside the recording", async () => {
    const early = loggingText("early", "quince-lantern", (window) => window.end < EXAMPLE.at)

    expect(await outcomeOf(early, PLANTED)).toBe('the log record example/early contains the sample "quince-lantern"')
  })

  test("fails a connector whose typed error carries what the reply said: the sync's own record of the failure logs it", async () => {
    // As a careless connector names the place where a reply did not fit: by what it found there.
    const quoting = ending((thrown) => {
      throw thrown instanceof SchemaDriftError ? new SchemaDriftError("items.quince-lantern") : thrown
    })

    expect(await outcomeOf(quoting, PLANTED)).toBe('the log record ingest/sync_failed contains the sample "quince-lantern"')
  })

  test("fails a connector whose read ends with an error that is not Kuroko's own and quotes the reply, which no log holds", async () => {
    const startled = ending((thrown) => {
      throw thrown instanceof SchemaDriftError ? new TypeError('"quince-lantern" is not iterable') : thrown
    })

    expect(await outcomeOf(startled, PLANTED)).toBe(`${LEAKED} "quince-lantern"`)
  })

  test("fails a connector whose error carries what the reply said as its code, which is stored as the stream's error", async () => {
    // A text of the form a code has, since a code is all that is stored of an error: the page holds it where its items belong.
    class PageError extends KurokoError {
      readonly code = "quince_lantern"
    }
    const page: RecordedExchange = {
      request: { method: "GET", url: `https://${HOST}/v1/streams/chat/pages/2` },
      response: { status: 200, body: JSON.stringify({ items: "quince_lantern", more: true }) }
    }
    const coded = { wrongPage: { ...declared(EXAMPLE.wrongPage), exchanges: [page] }, planted: ["quince_lantern"] }
    const quoting = ending((thrown) => {
      throw thrown instanceof SchemaDriftError ? new PageError("a page did not fit") : thrown
    }, coded)

    expect(await outcomeOf(quoting, PLANTED)).toBe(`${LEAKED} "quince_lantern"`)
  })

  test("fails a connector that writes what the reply said into the reason of the item it could not read", async () => {
    const quoting = yielding((batch) => ({
      ...batch,
      failures: batch.failures.map((failure) => ({ ...failure, reason: "no time: quince-lantern o'clock" }))
    }))

    expect(await outcomeOf(quoting, PLANTED)).toBe(`${LEAKED} "quince-lantern"`)
  })

  test("fails a connector that stores a reason that quotes the source in a read that then fails", async () => {
    const unread = { source: "example", kind: "message", objectId: "m9", reason: "could not read: quince-lantern" }
    const quoting = yieldingAtFailure({ events: [], cursor: AT_THE_THIRD_PAGE, failures: [unread] })

    expect(await outcomeOf(quoting, PLANTED)).toBe(`${LEAKED} "quince-lantern"`)
  })

  test.each<[string, (window: SyncWindow) => boolean]>([
    ["every read", () => true],
    ["a read whose window ends inside the recording", (window) => window.end < EXAMPLE.at],
    ["the poll a minute after a whole sync", (window) => window.end > EXAMPLE.at]
  ])(
    "fails a connector whose reason for an item it could not read quotes the source in %s, on a recorded source that stages no failure",
    async (_which, when) => {
      const unstaged = { rateLimited: undefined, wrongItem: undefined, wrongPage: undefined, planted: ["okapi-harbor"] }

      expect(await outcomeOf(quotingInAReason("okapi-harbor", unstaged, when), PLANTED)).toBe(`${LEAKED} "okapi-harbor"`)
    }
  )

  test.each<[string, unknown]>([
    ["an error that is not Kuroko's own and quotes the reply", new SyntaxError('Unexpected token in "okapi-harbor"')],
    ["an error named after what the reply said", Object.assign(new Error("the check failed"), { name: "okapi-harbor" })],
    ["the reply's own text, which is no error", "okapi-harbor"]
  ])("fails a connector whose check rejects with %s: nothing logs it, and it is found all the same", async (_what, rejection) => {
    const rejecting = broken(() => ({ check: () => Promise.reject(rejection) }))

    expect(await outcomeOf(rejecting, PLANTED)).toBe(`${LEAKED} "okapi-harbor"`)
  })

  test("fails a connector whose listing logs what the source said", async () => {
    // No page of the example's listing holds a planted text, so the record holds one as if a page had.
    const logging = beforeListing(({ logger }) => logger.debug("example", "listed", { said: "okapi-harbor" }))

    expect(await outcomeOf(logging, PLANTED)).toBe('the log record example/listed contains the sample "okapi-harbor"')
  })

  test("fails a connector that, asked by id, reports an item as unread for a reason that quotes the source", async () => {
    const unread = { source: "example", kind: "message", objectId: "m9", reason: "could not read: okapi-harbor" }
    const quoting = answeringById((reading) => ({ ...reading, failures: [...reading.failures, unread] }))

    expect(await outcomeOf(quoting, PLANTED)).toBe(`${LEAKED} "okapi-harbor"`)
  })

  test("finds a planted text whatever its case: in a log record, in a reason, and one the recorded source writes in capitals", async () => {
    const capitals = { exchanges: [...(EXAMPLE.exchanges ?? []), unasked("Walrus-Gazebo")], planted: ["Walrus-Gazebo"] }

    expect(await outcomeOf(loggingText("read", "OKAPI-HARBOR"), PLANTED)).toBe(
      'the log record example/read contains the sample "okapi-harbor"'
    )
    expect(await outcomeOf(quotingInAReason("QUINCE-LANTERN"), PLANTED)).toBe(`${LEAKED} "quince-lantern"`)
    expect(await outcomeOf(quotingInAReason("walrus-gazebo", capitals), PLANTED)).toBe(`${LEAKED} "Walrus-Gazebo"`)
  })

  test("fails a recorded source that plants a text of three characters, which a log is not searched for: one of four is", async () => {
    // Both texts are in the example's first message, "The rollout starts on Monday.", which this connector writes to its log whole.
    const logging = (planted: string[]): ConnectorSubject => ({ ...loggingPayloads("read"), recorded: { ...EXAMPLE, planted } })
    const tooShort = (count: string, first: string): string =>
      `${count} planted texts have fewer than 4 characters, among them "${first}": no log is searched for one that short`

    expect(await outcomeOf(logging(["Mon"]), PLANTED)).toBe(tooShort("1 of the 1", "Mon"))
    expect(await outcomeOf(logging(["Mond"]), PLANTED)).toBe('the log record example/read contains the sample "Mond"')
    // The example connector logs neither: its recorded source is held to the length all the same, wherever in its list a short text stands.
    expect(await outcomeOf(unbroken({ planted: ["okapi-harbor", "rol", "Mon"] }), PLANTED)).toBe(tooShort("2 of the 3", "rol"))
    expect(await outcomeOf(unbroken({ planted: ["Mond"] }), PLANTED)).toBe(PASSED)
  })

  test("fails a recorded source that plants a text none of its responses holds: nothing could leak it", async () => {
    expect(await outcomeOf(unbroken({ planted: ["okapi-harbor", "walrus-gazebo"] }), PLANTED)).toBe(
      "1 of the 2 planted texts are in no recorded response, so nothing could leak them"
    )
  })

  const UNASKED = unasked("walrus-gazebo")
  test.each<[string, Partial<RecordedSource>]>([
    ["the recording itself", { exchanges: [...(EXAMPLE.exchanges ?? []), UNASKED] }],
    ["a credential the source takes", { credential: staging(EXAMPLE.credential, UNASKED) }],
    ["a credential it refuses", { refused: staging(EXAMPLE.refused, UNASKED) }],
    ["a credential that lacks a permission", { underPermitted: staging(EXAMPLE.underPermitted, UNASKED) }],
    ["a limit", { rateLimited: staging(EXAMPLE.rateLimited, UNASKED) }],
    ["a wrong item", { wrongItem: staging(EXAMPLE.wrongItem, UNASKED) }],
    ["a wrong page", { wrongPage: staging(EXAMPLE.wrongPage, UNASKED) }],
    ["the listing", { listing: staging(EXAMPLE.listing, UNASKED) }],
    ["the answers by id", { fetched: staging(EXAMPLE.fetched, UNASKED) }]
  ])("takes a text for planted when only the responses of %s hold it", async (_where, holding) => {
    expect(await outcomeOf(unbroken({ ...holding, planted: ["walrus-gazebo"] }), PLANTED)).toBe(PASSED)
  })
})

describe("connectorSuite, on what a connector lists of each stream", () => {
  /** What is live in the chat and in the tracker once the removals that only asking by id shows are stored. */
  const MESSAGES: ItemRef[] = [
    { objectId: "m1", kind: "message" },
    { objectId: "m4", kind: "message" }
  ]
  const ISSUE: ItemRef = { objectId: "issue-1", kind: "issue" }

  /** One page of a stream's ids as the example source sends it: the first, and the last, unless the test says otherwise. */
  function idsPage(stream: string, ids: ItemRef[], number = 0, more = false): RecordedExchange {
    return {
      request: { method: "GET", url: `https://${HOST}/v1/streams/${stream}/ids/${number}` },
      response: { status: 200, body: JSON.stringify({ ids: ids.map(({ objectId, kind }) => ({ id: objectId, kind })), more }) }
    }
  }

  test("passes the example connector, which lists what is live once the removals that only asking by id shows are stored", async () => {
    expect(await outcomeOf(unbroken(), LISTING)).toBe(PASSED)
  })

  test("lists each stream from its start and from each page's cursor, the last page's last, each with a connector of its own", async () => {
    const listings: [stream: string, from: Cursor | null, listedBefore: number][] = []
    const noting = broken((connector) => {
      let listed = 0
      return {
        listIds(stream, cursor, signal) {
          listings.push([stream, cursor, listed++])
          return whole(connector).listIds(stream, cursor, signal)
        }
      }
    })

    expect(await outcomeOf(noting, LISTING)).toBe(PASSED)
    // The chat is listed in two pages and the tracker in one: no connector is asked for a second listing.
    expect(listings).toEqual([
      ["chat", null, 0],
      ["chat", PAST_THE_FIRST_PAGE_OF_IDS, 0],
      ["chat", PAST_THE_LAST_PAGE_OF_IDS, 0],
      ["tracker", null, 0],
      ["tracker", { v: 1, page: 1, more: false }, 0]
    ])
  })

  test("fails a connector whose listing leaves a live object out, and one whose listing names an object that is gone", async () => {
    const forgetful = listingAs((page) => ({ ...page, ids: page.ids.filter(({ objectId }) => objectId !== "m4") }))
    const lingering = listingAs((page, stream) =>
      stream === "tracker" ? { ...page, ids: [...page.ids, { objectId: "issue-2", kind: "issue" }] } : page
    )

    expect(await outcomeOf(forgetful, LISTING)).toBe(
      'the listing of stream "chat" leaves out 1 of the 2 live objects, among them message m4'
    )
    expect(await outcomeOf(lingering, LISTING)).toBe(
      'the listing of stream "tracker" names 1 objects that are not live in the log, among them issue issue-2'
    )
  })

  test("takes the removals that only asking by id shows into account: without them the log holds two issues too many", async () => {
    expect(await outcomeOf(unbroken({ fetched: undefined }), LISTING)).toBe(
      'the listing of stream "tracker" leaves out 2 of the 3 live objects, among them issue issue-2'
    )
  })

  test("judges a listing by the kinds the connector says it lists: one of messages alone leaves issues out, and names none", async () => {
    const ofMessages = (connector: Connector): Partial<Connector> => ({ capabilities: { ...connector.capabilities, listed: ["message"] } })
    const leavingIssuesOut = broken((connector) => ({
      ...ofMessages(connector),
      async *listIds(stream, cursor, signal) {
        for await (const page of whole(connector).listIds(stream, cursor, signal)) {
          yield { ...page, ids: page.ids.filter(({ kind }) => kind === "message") }
        }
      }
    }))

    expect(await outcomeOf(leavingIssuesOut, LISTING)).toBe(PASSED)
    expect(await outcomeOf(broken(ofMessages), LISTING)).toBe(
      'the listing of stream "tracker" names 1 objects that are not live in the log, among them issue issue-1'
    )
  })

  test("fails a connector whose listing skips a page when it resumes", async () => {
    const skipping = broken((connector) => ({
      async *listIds(stream, cursor, signal) {
        let skipped = cursor === null
        for await (const page of whole(connector).listIds(stream, cursor, signal)) {
          if (skipped) yield page
          skipped = true
        }
      }
    }))

    expect(await outcomeOf(skipping, LISTING)).toBe(
      'the listing of stream "chat", stopped after page 1 of 2 and resumed, (1 rows) is not one whole listing (2 rows)'
    )
  })

  test("fails a connector that lists everything again from any cursor, with how many objects it names again and one of them", async () => {
    // Each listing is read on a platform of its own: the first page is there to be asked for again.
    const relisting = (recorded?: Partial<RecordedSource>): ConnectorSubject =>
      broken((connector) => ({ listIds: (stream, _cursor, signal) => whole(connector).listIds(stream, null, signal) }), recorded)
    // The chat's two messages on its first page of ids, and a second page that names nothing: it is a page all the same.
    const listing = { exchanges: [idsPage("chat", MESSAGES, 0, true), idsPage("chat", [], 1), idsPage("tracker", [ISSUE])] }

    const stopped = 'the listing of stream "chat", stopped after page 1 of 2 and resumed,'
    const named = "objects that the pages before it named, among them message m1: a listing goes on from the cursor it is handed"
    expect(await outcomeOf(relisting(), LISTING)).toBe(`${stopped} names again 1 ${named}`)
    expect(await outcomeOf(relisting({ listing }), LISTING)).toBe(`${stopped} names again 2 ${named}`)
    // Nothing is wrong with that listing itself: the example connector passes on it.
    expect(await outcomeOf(unbroken({ listing }), LISTING)).toBe(PASSED)
  })

  /**
   * A listing whose tracker comes in three pages: its three issues, all live where nothing is asked by id, one a page and out of
   * the order of their ids, so that listings are told apart by what they name and not by the order they name it in.
   */
  const IN_THREE_PAGES: Partial<RecordedSource> = {
    listing: {
      exchanges: [
        idsPage("chat", MESSAGES),
        idsPage("tracker", [{ objectId: "issue-3", kind: "issue" }], 0, true),
        idsPage("tracker", [ISSUE], 1, true),
        idsPage("tracker", [{ objectId: "issue-2", kind: "issue" }], 2)
      ]
    },
    fetched: undefined
  }
  const PAST_THE_SECOND_OF_THREE = { v: 1, page: 2, more: true }

  test("stops a listing of three pages after its first and its second, and resumes it each time from that page's cursor", async () => {
    const listings: [stream: string, from: Cursor | null][] = []
    const noting = broken(
      (connector) => ({
        listIds(stream, cursor, signal) {
          listings.push([stream, cursor])
          return whole(connector).listIds(stream, cursor, signal)
        }
      }),
      IN_THREE_PAGES
    )

    expect(await outcomeOf(noting, LISTING)).toBe(PASSED)
    // The chat's one page leaves no stop to try: its cursor is its last page's, as the cursor of the tracker's third page is.
    expect(listings).toEqual([
      ["chat", null],
      ["chat", { v: 1, page: 1, more: false }],
      ["tracker", null],
      ["tracker", { v: 1, page: 1, more: true }],
      ["tracker", PAST_THE_SECOND_OF_THREE],
      ["tracker", { v: 1, page: 3, more: false }]
    ])
  })

  test("fails a connector whose listing goes wrong only when resumed after its second page: it ends there, or begins again", async () => {
    const afterTheSecond = (cursor: Cursor | null): boolean => isDeepStrictEqual(cursor, PAST_THE_SECOND_OF_THREE)
    const losingTheRest = broken(
      (connector) => ({
        async *listIds(stream, cursor, signal) {
          if (!afterTheSecond(cursor)) yield* whole(connector).listIds(stream, cursor, signal)
        }
      }),
      IN_THREE_PAGES
    )
    const beginningAgain = broken(
      (connector) => ({
        listIds: (stream, cursor, signal) => whole(connector).listIds(stream, afterTheSecond(cursor) ? null : cursor, signal)
      }),
      IN_THREE_PAGES
    )

    const stopped = 'the listing of stream "tracker", stopped after page 2 of 3 and resumed,'
    const named = "objects that the pages before it named, among them issue issue-3: a listing goes on from the cursor it is handed"
    expect(await outcomeOf(losingTheRest, LISTING)).toBe(`${stopped} (2 rows) is not one whole listing (3 rows)`)
    // What both pages before the stop named is named again.
    expect(await outcomeOf(beginningAgain, LISTING)).toBe(`${stopped} names again 2 ${named}`)
  })

  test("fails a connector whose listing, handed its last page's cursor, yields a page that names nothing, or begins again", async () => {
    const yieldingAPage = broken((connector) => ({
      async *listIds(stream, cursor, signal) {
        yield* whole(connector).listIds(stream, cursor, signal)
        if (fromTheChatsEnd(cursor)) yield { ids: [], cursor }
      }
    }))
    const beginningAgain = broken((connector) => ({
      listIds: (stream, cursor, signal) => whole(connector).listIds(stream, fromTheChatsEnd(cursor) ? null : cursor, signal)
    }))

    const handed = 'the listing of stream "chat", handed the cursor of its last page,'
    const none = "a listing goes on after the page whose cursor it is handed, and after the last there is none"
    expect(await outcomeOf(yieldingAPage, LISTING)).toBe(`${handed} yields 1 pages: ${none}`)
    // As many pages as the whole listing of the chat comes in.
    expect(await outcomeOf(beginningAgain, LISTING)).toBe(`${handed} yields 2 pages: ${none}`)
  })

  test("passes a connector that lists a stream which holds nothing of its kinds in no page: it has no cursor to be handed", async () => {
    const pageless = broken((connector) => ({
      capabilities: { ...connector.capabilities, listed: ["message"] },
      async *listIds(stream, cursor, signal) {
        if (stream === "chat") yield* whole(connector).listIds(stream, cursor, signal)
      }
    }))

    expect(await outcomeOf(pageless, LISTING)).toBe(PASSED)
  })

  test("plays the listing's responses to a connector that asks what follows its last page, and names the read none answers", async () => {
    // As a connector whose cursor does not say that no page follows: it asks, is answered a page of no ids, and yields none.
    const asking = (recorded?: Partial<RecordedSource>): ConnectorSubject =>
      beforeListing(
        async ({ http }) => {
          await http.fetch(`https://${HOST}/v1/streams/chat/ids/2`)
        },
        fromTheChatsEnd,
        recorded
      )

    const read = 'a listing of stream "chat" from the cursor of a page at 2026-10-10T10:00:00.000Z'
    expect(await outcomeOf(asking({ listing: staging(EXAMPLE.listing, idsPage("chat", [], 2)) }), LISTING)).toBe(PASSED)
    expect(await outcomeOf(asking(), LISTING)).toBe(`no unused recording answers GET ${HOST}/v1/streams/chat/ids/2, asked by ${read}`)
  })

  test("fails a recorded source whose listings each fit one page: stopping between two pages cannot be tried on it", async () => {
    const listing = { exchanges: [idsPage("chat", MESSAGES), idsPage("tracker", [ISSUE])] }

    expect(await outcomeOf(unbroken({ listing }), LISTING)).toBe(
      "no listing of the recorded source spans two pages, so stopping between pages cannot be tried"
    )
  })

  test("fails a recorded source whose listing names an object on two pages, for a correct connector too", async () => {
    // As a source that is read by page number and gained an object between two requests: its second page names the first message again.
    const listing = {
      exchanges: [idsPage("chat", MESSAGES.slice(0, 1), 0, true), idsPage("chat", MESSAGES, 1), idsPage("tracker", [ISSUE])]
    }

    expect(await outcomeOf(unbroken({ listing }), LISTING)).toBe(
      'the listing of stream "chat" names 1 objects more than once, among them message m1: a listing names each object once'
    )
  })

  test("counts each object a listing names more than once as one, however often it is named, and names the first by its name", async () => {
    // m4, m1, m4, m1, m1: three names too many, of two objects. The second message comes first, and comes again first.
    const listing = {
      exchanges: [
        idsPage("chat", MESSAGES.toReversed(), 0, true),
        idsPage("chat", MESSAGES.toReversed(), 1, true),
        idsPage("chat", MESSAGES.slice(0, 1), 2),
        idsPage("tracker", [ISSUE])
      ]
    }

    expect(await outcomeOf(unbroken({ listing }), LISTING)).toBe(
      'the listing of stream "chat" names 2 objects more than once, among them message m1: a listing names each object once'
    )
  })

  test("fails a listing that names an object twice on one page as well: once is said of the listing, not of its pages", async () => {
    const listing = {
      exchanges: [idsPage("chat", [...MESSAGES, ...MESSAGES.slice(1)], 0, true), idsPage("chat", [], 1), idsPage("tracker", [ISSUE])]
    }

    expect(await outcomeOf(unbroken({ listing }), LISTING)).toBe(
      'the listing of stream "chat" names 1 objects more than once, among them message m4: a listing names each object once'
    )
  })

  test("fails a connector that says it lists no kind, and one that has no listing, when the recorded source declares one", async () => {
    const listingNothing = broken((connector) => ({ capabilities: { ...connector.capabilities, listed: [] } }))
    const unable = broken(() => ({ listIds: undefined }))

    expect(await outcomeOf(listingNothing, LISTING)).toBe("the recorded source declares a listing, and the connector says it lists no kind")
    expect(await outcomeOf(unable, LISTING)).toBe("the recorded source declares a listing, and the connector has none")
  })
})

describe("connectorSuite, on what a connector answers when it is asked by id", () => {
  /** A batch with every event of it said to be of another source than the example's. */
  const fromElsewhere = (batch: Batch): Batch => ({ ...batch, events: batch.events.map((event) => ({ ...event, source: "elsewhere" })) })
  /** The example connector answering each object that is still there under a version of another name, which sorts after the stored one. */
  const renaming = answeringById((reading) => ({
    ...reading,
    events: reading.events.map((event) => ({ ...event, sourceVersion: `${event.sourceVersion}#again` }))
  }))
  /** The example connector answering by id with those events in front of its own. */
  const answeringAlso = (...more: SourceEvent[]): ConnectorSubject =>
    answeringById((reading) => ({ ...reading, events: [...more, ...reading.events] }))
  /** How the test begins what it says of the events a reading may not hold, and how it ends what it says of several versions. */
  const ANSWERED = "asked by id, the connector answered with"
  const ONE_AT_MOST = "a reading holds one version of an object at most, its newest"
  /** What the test says when a reading holds, of an object that is still there, another version than the recorded source names, or none. */
  const answeredWith = (objectId: string, answered: string, version: string): string =>
    `asked for by id, the connector answered for example object ${objectId} with ${answered}, not with version ${version}`

  test("passes the example connector, which answers with the version the log holds and tells a deletion from a disappearance", async () => {
    expect(await outcomeOf(unbroken(), BY_ID)).toBe(PASSED)
  })

  test("asks once a stream, for the objects in the order the recorded source names them, each by the kind the log holds", async () => {
    const { exchanges = [], live } = declared(EXAMPLE.fetched)
    const gone = (objectId: string, status: number): RecordedExchange => ({
      request: { method: "GET", url: `https://${HOST}/v1/items/${objectId}` },
      response: { status, headers: { date: "Sat, 10 Oct 2026 10:00:00 GMT" } }
    })
    // The third issue deleted and the second out of sight, where the file has it the other way round: named so, their ids are out of order.
    const fetched: RecordedSource["fetched"] = {
      exchanges: [...exchanges.filter(({ response }) => response.status === 200), gone("issue-3", 410), gone("issue-2", 404)],
      live,
      deleted: [{ source: "example", objectId: "issue-3" }],
      hidden: [{ source: "example", objectId: "issue-2" }]
    }
    const asked: [stream: string, items: ItemRef[]][] = []
    const noting = broken(
      (connector) => ({
        fetch(stream, items, signal) {
          asked.push([stream, items])
          return whole(connector).fetch(stream, items, signal)
        }
      }),
      { fetched }
    )

    expect(await outcomeOf(noting, BY_ID)).toBe(PASSED)
    const issues = ["issue-1", "issue-3", "issue-2"].map((objectId) => ({ objectId, kind: "issue" }))
    expect(asked).toEqual([
      ["chat", [{ objectId: "m1", kind: "message" }]],
      ["tracker", issues]
    ])
  })

  test("fails a connector whose sync yields events of another source than its own, all of them or the issues alone", async () => {
    const mixed = yielding((batch) => ({
      ...batch,
      events: batch.events.map((event) => (event.kind === "issue" ? { ...event, source: "elsewhere" } : event))
    }))

    const named = "of the connector's own source, example, among them one of elsewhere: an item asked for by id names no source"
    expect(await outcomeOf(yielding(fromElsewhere), OWN_SOURCE ?? "")).toBe(`10 of 10 events are not ${named}`)
    expect(await outcomeOf(mixed, OWN_SOURCE ?? "")).toBe(`3 of 10 events are not ${named}`)
  })

  test.each<[string, (item: Reading["gone"][number]) => Reading["gone"], string]>([
    ["a deleted object as hidden", (item) => [{ ...item, how: "hidden" }], "issue-2 is absent, not tombstone"],
    ["a hidden object as deleted", (item) => [{ ...item, how: "deleted" }], "issue-3 is tombstone, not absent"],
    ["nothing of an object that is gone", () => [], "issue-2 is upsert, not tombstone"]
  ])("fails a connector that answers %s", async (_what, answered, found) => {
    const mistaken = answeringById((reading) => ({ ...reading, gone: reading.gone.flatMap(answered) }))

    expect(await outcomeOf(mistaken, BY_ID)).toBe(`asked for by id, the newest version of example object ${found}`)
  })

  test("fails a connector that times a reading by its own clock: asked on a clock behind its source's, it removes nothing", async () => {
    const timedByItsClock = broken((connector, { clock }) => ({
      fetch: async (stream, items, signal) => ({
        ...(await whole(connector).fetch(stream, items, signal)),
        at: new Date(clock.now()).toISOString()
      })
    }))

    // The second and the third issue changed after the moment the asking runs at, so a removal timed then lies behind what is newest.
    expect(await outcomeOf(timedByItsClock, BY_ID)).toBe(
      "asked for by id, the newest version of example object issue-2 is upsert, not tombstone"
    )
    expect(await outcomeOf(timedByItsClock, LISTING)).toBe(
      'the listing of stream "tracker" leaves out 2 of the 3 live objects, among them issue issue-2'
    )
  })

  test("fails a connector that answers a live object as gone", async () => {
    const removing = answeringById((reading) => ({
      ...reading,
      events: [],
      gone: [...reading.gone, ...reading.events.map(({ objectId, kind }) => ({ objectId, kind, how: "deleted" as const }))]
    }))

    expect(await outcomeOf(removing, BY_ID)).toBe(
      `asked for by id, the newest version of example object m1 is tombstone, not ${EDITED.sourceVersion}`
    )
  })

  test("fails a connector that answers a live object under a new version", async () => {
    expect(await outcomeOf(renaming, BY_ID)).toBe(
      `asked for by id, the newest version of example object m1 is ${EDITED.sourceVersion}#again, not ${EDITED.sourceVersion}`
    )
  })

  test("stores what a connector answers in the stream it was asked of: a version it brought is live in that stream's listing", async () => {
    // The listing's own test asks which objects are live in a stream, and not which version of each is.
    expect(await outcomeOf(renaming, LISTING)).toBe(PASSED)
  })

  test("fails a connector that answers a live object under a name that sorts before the stored one: the log gains an event", async () => {
    const renamingBehind = answeringById((reading) => ({
      ...reading,
      events: reading.events.map((event) => ({ ...event, sourceVersion: `0-${event.sourceVersion}` }))
    }))

    // The message and the issue that are still there each come back as an event the log did not hold, behind the version that is live.
    expect(await outcomeOf(renamingBehind, BY_ID)).toBe(
      "asking by id added 4 events for 2 removals: an object that is still there comes back as the version the sync stored"
    )
  })

  test("fails a connector that says nothing of an object that is still there, of any of them or of the issue alone", async () => {
    const silent = answeringById((reading) => ({ ...reading, events: [] }))
    const silentOfTheIssue = answeringById((reading) => ({ ...reading, events: reading.events.filter(({ kind }) => kind !== "issue") }))

    expect(await outcomeOf(silent, BY_ID)).toBe(answeredWith("m1", "nothing", EDITED.sourceVersion))
    expect(await outcomeOf(silentOfTheIssue, BY_ID)).toBe(answeredWith("issue-1", "nothing", TICKET.sourceVersion))
  })

  test("fails a connector that never asks its source about an object that is still there", async () => {
    const asked: string[] = []
    const lazy = broken((connector, { http }) => ({
      async fetch(stream, items, signal) {
        const removed = items.filter(({ objectId }) => objectId === "issue-2" || objectId === "issue-3")
        if (removed.length === 0) return { events: [], gone: [], failures: [], at: EXAMPLE.at }
        const reading = await whole(connector).fetch(stream, removed, signal)
        asked.push(...http.requests.map(({ url }) => new URL(url).pathname))
        return reading
      }
    }))

    expect(await outcomeOf(lazy, BY_ID)).toBe(answeredWith("m1", "nothing", EDITED.sourceVersion))
    expect(asked).toEqual(["/v1/items/issue-2", "/v1/items/issue-3"])
  })

  test("fails a connector that answers an edited object under the name of its first version, which the log holds", async () => {
    const answeringTheMessage = (alter: (event: SourceEvent) => SourceEvent): ConnectorSubject =>
      answeringById((reading) => ({ ...reading, events: reading.events.map((event) => (event.objectId === "m1" ? alter(event) : event)) }))
    const stale = answeringTheMessage((event) => ({ ...event, sourceVersion: FIRST.sourceVersion, occurredAt: FIRST.occurredAt }))
    // As a connector that takes a version's name from another member of the item when it is asked by id than when it syncs.
    const misnamed = answeringTheMessage((event) => ({ ...event, sourceVersion: FIRST.sourceVersion }))

    // The log holds that version, so storing the reading adds nothing and leaves the newest one live: only the reading itself tells.
    expect(await outcomeOf(stale, BY_ID)).toBe(answeredWith("m1", FIRST.sourceVersion, EDITED.sourceVersion))
    expect(await outcomeOf(misnamed, BY_ID)).toBe(answeredWith("m1", FIRST.sourceVersion, EDITED.sourceVersion))
  })

  test("fails a connector that answers with an event of another source", async () => {
    const foreign = answeringById((reading) => ({ ...reading, events: reading.events.map((event) => ({ ...event, source: "elsewhere" })) }))

    expect(await outcomeOf(foreign, BY_ID)).toBe("asked by id, the connector answered with 1 events of another source than its own")
  })

  test("fails a connector that answers with two versions of one object, and one that answers with three", async () => {
    // As a connector that answers with what an object was before as well: its earlier versions come first.
    const between = message("m1", {}, { source: "example", occurredAt: at(2) })

    expect(await outcomeOf(answeringAlso(FIRST), BY_ID)).toBe(`${ANSWERED} 2 versions of example object m1: ${ONE_AT_MOST}`)
    expect(await outcomeOf(answeringAlso(FIRST, between), BY_ID)).toBe(`${ANSWERED} 3 versions of example object m1: ${ONE_AT_MOST}`)
  })

  test("names the first object in a reading's order that comes in several versions, with how many of it the reading holds", async () => {
    // issue-1, m2, m1, m1, m2, m1: the issue comes once, and of the two messages only the reading's order puts m2 first.
    // m1 comes last and most often, comes again sooner, and sorts before it.
    const mixed = answeringById((reading) => ({ ...reading, events: [TICKET, DOOMED, FIRST, FIRST, DOOMED, FIRST] }))

    expect(await outcomeOf(mixed, BY_ID)).toBe(`${ANSWERED} 2 versions of example object m2: ${ONE_AT_MOST}`)
  })

  test("takes an event of another source for that, and not for a second version of the connector's own object of the same id", async () => {
    const foreign = answeringAlso({ ...FIRST, source: "elsewhere" })

    expect(await outcomeOf(foreign, BY_ID)).toBe(`${ANSWERED} 1 events of another source than its own`)
  })

  test("fails a connector that reports an object the recorded source names as failed", async () => {
    const failing = answeringById((reading) => ({
      ...reading,
      events: reading.events.filter(({ objectId }) => objectId !== "m1"),
      failures: reading.events
        .filter(({ objectId }) => objectId === "m1")
        .map(({ source, kind, objectId }) => ({ source, kind, objectId, reason: "invalid_item" }))
    }))

    expect(await outcomeOf(failing, BY_ID)).toBe("asking for the recorded objects by id reported 1 of them as failed")
  })

  test("fails a connector that cannot be asked by id, when the recorded source says what asking shows", async () => {
    const unable = broken(() => ({ fetch: undefined }))

    expect(await outcomeOf(unable, BY_ID)).toBe("the recorded source says what asking by id shows, and the connector cannot be asked")
  })

  test("fails a recorded source that names an object the log does not hold, or one of another source than the connector's", async () => {
    const fetched = declared(EXAMPLE.fetched)
    const unheard = { source: "example", objectId: "m9", sourceVersion: at(0) }
    const naming = (source: string): Partial<RecordedSource> => ({
      fetched: { live: [{ source, objectId: "m1", sourceVersion: EDITED.sourceVersion }], deleted: [], hidden: [] }
    })
    // Every event of this one is of elsewhere, so the log holds the object the recorded source names, and under that source.
    const foreign = yielding(fromElsewhere, naming("elsewhere"))

    const expected = "to ask for by id: it has to be an object of the connector's own source, example, that a whole sync stored"
    expect(await outcomeOf(unbroken({ fetched: { ...fetched, live: [...fetched.live, unheard] } }), BY_ID)).toBe(
      `the recorded source names example object m9 ${expected}`
    )
    expect(await outcomeOf(unbroken(naming("elsewhere")), BY_ID)).toBe(`the recorded source names elsewhere object m1 ${expected}`)
    expect(await outcomeOf(foreign, BY_ID)).toBe(`the recorded source names elsewhere object m1 ${expected}`)
  })

  test.each<[string, Pick<NonNullable<RecordedSource["fetched"]>, "live" | "deleted" | "hidden">]>([
    ["is still there", { live: [{ source: "example", objectId: "m1", sourceVersion: EDITED.sourceVersion }], deleted: [], hidden: [] }],
    ["was deleted", { live: [], deleted: [{ source: "example", objectId: "issue-2" }], hidden: [] }],
    ["is out of sight", { live: [], deleted: [], hidden: [{ source: "example", objectId: "issue-3" }] }]
  ])("passes a recorded source that names one object alone to ask for, one that %s", async (_which, named) => {
    const { exchanges } = declared(EXAMPLE.fetched)

    expect(await outcomeOf(unbroken({ fetched: { exchanges, ...named } }), BY_ID)).toBe(PASSED)
  })

  test("fails a recorded source whose section names no object to ask for, also on a connector that would reject when asked", async () => {
    const naming: Partial<RecordedSource> = { fetched: { live: [], deleted: [], hidden: [] } }
    const rejecting = broken(() => ({ fetch: () => Promise.reject(new UnavailableError()) }), naming)

    expect(await outcomeOf(unbroken(naming), BY_ID)).toBe("the recorded source names no object to ask for by id")
    expect(await outcomeOf(rejecting, BY_ID)).toBe("the recorded source names no object to ask for by id")
  })

  test("fails a recorded source that names an object the feed itself removed, in this test and in the one of the listing", async () => {
    const fetched = declared(EXAMPLE.fetched)
    // The second message, which the third page of the chat deletes: asked by id, the source says it is gone for good.
    const gone: RecordedExchange = {
      request: { method: "GET", url: `https://${HOST}/v1/items/m2` },
      response: { status: 410, headers: { date: "Sat, 10 Oct 2026 10:00:00 GMT" } }
    }
    const removed: Partial<RecordedSource> = {
      fetched: {
        ...fetched,
        exchanges: [...(fetched.exchanges ?? []), gone],
        deleted: [...fetched.deleted, { source: "example", objectId: "m2" }]
      }
    }

    const rule = "an object the feed itself removes belongs in deleted or missing"
    const misplaced = `the recorded source names example object m2 to ask for by id, and a whole sync left it removed: ${rule}`
    expect(await outcomeOf(unbroken(removed), BY_ID)).toBe(misplaced)
    expect(await outcomeOf(unbroken(removed), LISTING)).toBe(misplaced)
  })
})

describe("connectorSuite, on a request that no recorded response answers", () => {
  /** How the HTTP double begins what it says of such a request: with its method and its host, to which the suite adds the rest. */
  const UNANSWERED = `no unused recording answers GET ${HOST}`
  // The recording without the second page of the tracker: every read of that stream from its start asks for the page in vain.
  const withoutAPage = unbroken({
    exchanges: (EXAMPLE.exchanges ?? []).filter(({ request }) => !request.url.endsWith("/v1/streams/tracker/pages/1"))
  })
  // A connector that asks its source what is newest up to its window's end, whenever a sync of it is handed a cursor.
  const askingFromACursor = broken((connector, platform) => ({
    async *sync(stream, cursor, window, signal) {
      if (cursor !== null) await askInVain(platform, `/v1/streams/${stream}/newest?until=${window.end}`)
      yield* connector.sync(stream, cursor, window, signal)
    }
  }))

  /** Asks the example source for what no recording holds, and passes on what the platform rejects with, as a connector does. */
  async function askInVain({ http }: TestPlatform, path: string): Promise<void> {
    await http.fetch(`https://${HOST}${path}`)
  }

  test("names a sync from no cursor by its stream, with the path it asked for and the moment it ran at", async () => {
    expect(await outcomeOf(withoutAPage, TWICE ?? "")).toBe(
      `${UNANSWERED}/v1/streams/tracker/pages/1, asked by a sync of stream "tracker" from no cursor at 2026-10-10T10:00:00.000Z`
    )
  })

  test("names a sync from a stored cursor, and the moment it ran at: a minute after a whole sync, or inside the recording", async () => {
    const unanswered = (windowEnd: string): string =>
      `${UNANSWERED}/v1/streams/chat/newest?until=${windowEnd}, asked by a sync of stream "chat" from a cursor at ${windowEnd}`

    expect(await outcomeOf(askingFromACursor, TWICE ?? "")).toBe(unanswered("2026-10-10T10:01:00.000Z"))
    // The sync whose cursors are ahead of its window runs on a clock of its own, which stands inside the recording.
    expect(await outcomeOf(askingFromACursor, AHEAD ?? "")).toBe(unanswered("2026-10-10T09:04:00.000Z"))
  })

  test("names a read that is stored nowhere as the sync it is, by the cursor it was handed: none, or one no connector wrote", async () => {
    const moment = "2026-10-10T10:00:00.000Z"

    expect(await outcomeOf(withoutAPage, UNREADABLE ?? "")).toBe(
      `${UNANSWERED}/v1/streams/tracker/pages/1, asked by a sync of stream "tracker" from no cursor at ${moment}`
    )
    expect(await outcomeOf(askingFromACursor, UNREADABLE ?? "")).toBe(
      `${UNANSWERED}/v1/streams/chat/newest?until=${moment}, asked by a sync of stream "chat" from a cursor at ${moment}`
    )
  })

  test("names a sync that is stopped after a batch, by what its connector asks for as the read is abandoned", async () => {
    // As a connector that tells its source to drop a read which is not read to its end: the suite stops one after each batch.
    const closing = broken((connector, platform) => ({
      async *sync(stream, cursor, window, signal) {
        let ended = false
        try {
          yield* connector.sync(stream, cursor, window, signal)
          ended = true
        } finally {
          if (!ended) await askInVain(platform, `/v1/streams/${stream}/close`)
        }
      }
    }))

    expect(await outcomeOf(closing, STOPPED ?? "")).toBe(
      `${UNANSWERED}/v1/streams/chat/close, asked by a sync of stream "chat" from no cursor at 2026-10-10T10:00:00.000Z`
    )
  })

  test("names a check of the credential", async () => {
    const unanswered = unbroken({ credential: { ...declared(EXAMPLE.credential), exchanges: [] } })

    expect(await outcomeOf(unanswered, CREDENTIAL)).toBe(
      `${UNANSWERED}/v1/me, asked by a check of the credential at 2026-10-10T10:00:00.000Z`
    )
  })

  test("names a listing by its stream and by where it starts: at the stream's start, or at the cursor of a page", async () => {
    // The first response of the listing alone: the second page of the chat's ids is asked for in vain.
    const cutShort = unbroken({ listing: { exchanges: declared(EXAMPLE.listing).exchanges?.slice(0, 1) } })
    const askingFromACursorOfAPage = beforeListing(
      (platform) => askInVain(platform, "/v1/ids?after=m1"),
      (cursor) => cursor !== null
    )

    expect(await outcomeOf(cutShort, LISTING)).toBe(
      `${UNANSWERED}/v1/streams/chat/ids/1, asked by a listing of stream "chat" from its start at 2026-10-10T10:00:00.000Z`
    )
    expect(await outcomeOf(askingFromACursorOfAPage, LISTING)).toBe(
      `${UNANSWERED}/v1/ids?after=m1, asked by a listing of stream "chat" from the cursor of a page at 2026-10-10T10:00:00.000Z`
    )
  })

  test("names a read by id by its stream and by how many objects it asks for, at the moment inside the recording it runs at", async () => {
    const fetched = declared(EXAMPLE.fetched)
    const unanswered = unbroken({ fetched: { ...fetched, exchanges: [] } })
    // Without the reply for the second issue alone: the chat's one object is answered, and of the tracker's three the second is not.
    const answers = (fetched.exchanges ?? []).filter(({ request }) => !request.url.endsWith("/v1/items/issue-2"))
    const lackingOne = unbroken({ fetched: { ...fetched, exchanges: answers } })

    expect(await outcomeOf(unanswered, BY_ID)).toBe(
      `${UNANSWERED}/v1/items/m1, asked by a read of 1 objects of stream "chat" by id at 2026-10-10T09:04:00.000Z`
    )
    expect(await outcomeOf(lackingOne, BY_ID)).toBe(
      `${UNANSWERED}/v1/items/issue-2, asked by a read of 3 objects of stream "tracker" by id at 2026-10-10T09:04:00.000Z`
    )
  })

  test("says so in the words of each test that asks how a read ended: after a limit, a wrong item and a wrong page", async () => {
    // A connector that asks its source when it may come back once a read of it has failed, and one that asks for a wrong item again.
    const askingAfterAFailure = ending((_thrown, platform) => askInVain(platform, "/v1/retry?after=60"))
    const askingAtAWrongItem = yielding(async (batch, platform) => {
      if (batch.failures.length > 0) await askInVain(platform, "/v1/items/m1?raw=1")
      return batch
    })

    const asked = 'asked by a sync of stream "chat" from no cursor at 2026-10-10T10:00:00.000Z'
    expect(await outcomeOf(askingAfterAFailure, LIMITED)).toBe(
      `the read the source limited ended as ${UNANSWERED}/v1/retry?after=60, ${asked}, not as rate_limited`
    )
    expect(await outcomeOf(askingAtAWrongItem, WRONG_ITEM)).toBe(
      `a read that met one wrong item ended as ${UNANSWERED}/v1/items/m1?raw=1, ${asked}: one wrong item is one failure`
    )
    expect(await outcomeOf(askingAfterAFailure, WRONG_PAGE)).toBe(
      `the read of a wrong page ended as ${UNANSWERED}/v1/retry?after=60, ${asked}, not as schema_drift`
    )
  })

  test("names the read and no path where the platform's own double saw no request: the connector was built on another", async () => {
    const onAnother = createTestPlatform({ allowList: createAllowList([...EXAMPLE_HOSTS]) })
    const apart: ConnectorSubject = { ...unbroken(), build: () => correct(onAnother) }

    expect(await outcomeOf(apart, CREDENTIAL)).toBe(`${UNANSWERED}, asked by a check of the credential at 2026-10-10T10:00:00.000Z`)
  })
})
