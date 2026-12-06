import { describe, expect, test } from "vitest"
import type { CheckResult } from "../../src/connectors/contract"
import { AuthFailedError } from "../../src/connectors/errors"
import {
  type ConnectorSubject,
  connectorSuite,
  EXAMPLE_HOSTS,
  type RecordedExchange,
  type RecordedSource,
  type TestPlatform,
  UnrecordedRequestError
} from "../../src/testing/index"
import { NOTHING_TO_CHECK } from "../ingest/support"
import { ABSENCE, ALWAYS, broken, correct, DELETION, EDIT, EXAMPLE, outcomeOf, PASSED } from "./support"

// The ninth of the tests every connector gets: it judges every request of every read the suite makes.
const ONLY_READS = ALWAYS[8]

const CREDENTIAL = "says of a credential the source takes who it acts as and what it offers to read"
const REFUSED = "answers that a credential the source refuses has failed, and does not throw"
const UNDER_PERMITTED = "names the permissions a credential lacks, as the source names them"
/** The tests the suite registers for the sections the example's file declares, in the order it registers them. */
const STAGED = [CREDENTIAL, REFUSED, UNDER_PERMITTED]

const HOST = "api.example.test"
const ME = `https://${HOST}/v1/me`
const MAYA = { ref: "example:user:u1", name: "Maya Okafor" }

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
    const { credential, refused, underPermitted } = EXAMPLE

    expect(names({})).toEqual(ALWAYS)
    expect(names({ credential, refused, underPermitted })).toEqual([...ALWAYS, CREDENTIAL, REFUSED, UNDER_PERMITTED])
    expect(names({ refused })).toEqual([...ALWAYS, REFUSED])
    expect(names({ underPermitted })).toEqual([...ALWAYS, UNDER_PERMITTED])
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
