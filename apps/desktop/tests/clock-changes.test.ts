import { METHODS } from "@kuroko/protocol"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { dayInWords } from "../src/renderer/lib/meetings"
import { credentialInWords, streamFactsInWords, type Source } from "../src/renderer/lib/sources"

// A zone whose clocks change, whatever this machine's is: Node takes the variable up as it is set, in this file's process.
// Each moment is made inside a test, once the zone is set.
beforeAll(() => {
  vi.stubEnv("TZ", "America/New_York")
})

afterAll(() => {
  vi.unstubAllEnvs()
})

/** An account whose credential passed its check and stops working at a moment, as the core lists one. */
function stoppingAt(moment: Date): Source {
  const answer = { problem: null, missing: [], containers: [], expiresAt: moment.toISOString() }
  return METHODS["sources.list"].result.parse({
    accounts: [
      {
        accountId: "01JABCDEFGHJKMNPQRSTVWXYZ0",
        source: "fixture",
        label: "Made-up account",
        status: "connected",
        managed: true,
        configured: true,
        containers: [],
        since: null,
        identity: null,
        checking: false,
        check: { at: "2027-03-01T00:00:00.000Z", error: null, answer },
        secrets: [{ slot: "token", held: true }],
        candidate: null,
        streams: [],
        reading: null,
        preparing: null,
        code: [],
        events: 0,
        chunks: 0,
        failures: 0
      }
    ]
  }).accounts[0]
}

/** What a stream's row says of a limit that ends at a moment, a time's blank made a plain one. */
function limitedUntil(moment: Date, now: Date): string[] {
  const stream = { reading: null, lagMs: null, limitedUntil: moment.toISOString(), setAside: null }
  return streamFactsInWords(stream, { status: "connected" }, now).map((fact) => fact.replace(/\s/g, " "))
}

describe("the day a sentence names, in a zone whose clocks change", () => {
  it("has a day of 23 hours on 14 March 2027, and one of 25 on 7 November 2027", () => {
    expect(new Date(2027, 2, 15).getTime() - new Date(2027, 2, 14).getTime()).toBe(23 * 3_600_000)
    expect(new Date(2027, 10, 8).getTime() - new Date(2027, 10, 7).getTime()).toBe(25 * 3_600_000)
  })

  it("is tomorrow, seen from a day of 23 hours, for a credential that stops and a limit that ends on the next day", () => {
    const now = new Date(2027, 2, 14, 15, 0)

    expect(credentialInWords(stoppingAt(new Date(2027, 2, 15, 9, 0)), now)).toEqual({
      words: "The credential stops working tomorrow.",
      wrong: false
    })
    expect(limitedUntil(new Date(2027, 2, 15, 0, 5), now)).toEqual(["Reading is limited until March 15, 12:05 AM"])
  })

  it("is tomorrow, and not the day after, seen from a day of 25 hours", () => {
    const now = new Date(2027, 10, 7, 15, 0)

    expect(credentialInWords(stoppingAt(new Date(2027, 10, 8, 9, 0)), now)).toEqual({
      words: "The credential stops working tomorrow.",
      wrong: false
    })
  })

  it("is yesterday for a meeting of a day of 23 hours, and of one of 25, seen from the next day", () => {
    expect(dayInWords(new Date(2027, 2, 14, 15, 0), new Date(2027, 2, 15, 9, 0))).toBe("Yesterday")
    expect(dayInWords(new Date(2027, 10, 7, 15, 0), new Date(2027, 10, 8, 9, 0))).toBe("Yesterday")
  })
})
