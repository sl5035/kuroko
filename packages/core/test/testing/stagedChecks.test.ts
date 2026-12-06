import { describe, expect, test } from "vitest"
import type { Batch, CheckResult, Cursor, SourceEvent, SyncWindow } from "../../src/connectors/contract"
import { AuthFailedError, RateLimitedError, SchemaDriftError, UnavailableError } from "../../src/connectors/errors"
import { KurokoError } from "../../src/platform/errors"
import {
  type ConnectorSubject,
  connectorSuite,
  EXAMPLE_HOSTS,
  type RecordedExchange,
  type RecordedSource,
  type StagedReplies,
  type TestPlatform,
  UnrecordedRequestError
} from "../../src/testing/index"
import { at, issue, message, NOTHING_TO_CHECK, removal } from "../ingest/support"
import { ABSENCE, ALWAYS, broken, correct, DELETION, EDIT, EXAMPLE, outcomeOf, PASSED } from "./support"

// The ninth of the tests every connector gets: it judges every request of every read the suite makes.
const ONLY_READS = ALWAYS[8]

const CREDENTIAL = "says of a credential the source takes who it acts as and what it offers to read"
const REFUSED = "answers that a credential the source refuses has failed, and does not throw"
const UNDER_PERMITTED = "names the permissions a credential lacks, as the source names them"
const LIMITED = "ends a limited read as rate_limited with the source's own time, and loses nothing when it reads again"
const WRONG_ITEM = "turns one item it cannot read into one failure that names the item, and stores the rest"
const WRONG_PAGE = "ends a read at a page it cannot read as schema_drift, stores nothing of the page and moves no cursor past it"
const PLANTED = "keeps what the source said out of every log record, error message and stored reason"
/** The tests the suite registers for the sections the example's file declares, in the order it registers them. */
const STAGED = [CREDENTIAL, REFUSED, UNDER_PERMITTED, LIMITED, WRONG_ITEM, WRONG_PAGE, PLANTED]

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
function yielding(alter: (batch: Batch, platform: TestPlatform) => Batch | Promise<Batch>): ConnectorSubject {
  return broken((connector, platform) => ({
    async *sync(stream, cursor, window, signal) {
      for await (const batch of connector.sync(stream, cursor, window, signal)) yield await alter(batch, platform)
    }
  }))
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
    const { credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, planted } = EXAMPLE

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

  test("takes the failed items in any order: two wrong items, one in each stream, listed as the read met them", async () => {
    const { exchanges = [], failures, unstored } = declared(EXAMPLE.wrongItem)
    // The file's own wrong item in the chat, and the tracker's first issue, which no later page shows again.
    const two: Partial<RecordedSource> = {
      wrongItem: {
        exchanges: [...exchanges, pageWithWrongItem("tracker", 0, [TICKET])],
        failures: [...failures, { source: "example", kind: "issue", objectId: "issue-1" }],
        unstored: [...unstored, { source: "example", objectId: "issue-1", sourceVersion: TICKET.sourceVersion }]
      }
    }

    expect(await outcomeOf(unbroken(two), WRONG_ITEM)).toBe(PASSED)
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
  const LEAKED = "an error's message or a stored reason holds the planted text"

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

  test("passes the example connector, which logs, throws and stores nothing of what its source said", async () => {
    expect(await outcomeOf(unbroken(), PLANTED)).toBe(PASSED)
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

  test("finds a planted text whatever its case: in a log record, in a reason, and one the recorded source writes in capitals", async () => {
    const capitals = { exchanges: [...(EXAMPLE.exchanges ?? []), unasked("Walrus-Gazebo")], planted: ["Walrus-Gazebo"] }

    expect(await outcomeOf(loggingText("read", "OKAPI-HARBOR"), PLANTED)).toBe(
      'the log record example/read contains the sample "okapi-harbor"'
    )
    expect(await outcomeOf(quotingInAReason("QUINCE-LANTERN"), PLANTED)).toBe(`${LEAKED} "quince-lantern"`)
    expect(await outcomeOf(quotingInAReason("walrus-gazebo", capitals), PLANTED)).toBe(`${LEAKED} "Walrus-Gazebo"`)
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
