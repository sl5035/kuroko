import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { METHODS, SOURCE_NAMES, type MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { CoreQuery } from "../src/renderer/lib/coreQuery"
import {
  accountStateInWords,
  failuresInWords,
  holdingsInWords,
  lastReadInWords,
  NO_SOURCE_IN_WORDS,
  runFailureInWords,
  sourceKind,
  sourceStateInWords,
  type Source
} from "../src/renderer/lib/sources"
import { unreadOf } from "../src/renderer/lib/unread"
import type { CoreCallReply } from "../src/shared/ipc"

type Listed = MethodResult<"sources.list">

const RUNNING = { state: "ready", reason: "connected" } as const
const ACCOUNT_SHAPE = METHODS["sources.list"].result.shape.accounts.element.shape

/** A moment by this machine's clock, as the core writes one: the helpers read the day and the hour by that clock. */
function at(year: number, month: number, day: number, hour = 9, minute = 0): string {
  return new Date(year, month - 1, day, hour, minute).toISOString()
}

/** What a stream says of its reading while no job of the core reads it. */
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null }

/** A source that is connected and holds nothing, as the core lists one it does not run itself, unless the test says more. */
function source(accountId: string, more: Partial<Source> = {}): Source {
  return {
    accountId,
    source: "fixture",
    label: accountId,
    status: "connected",
    managed: false,
    configured: false,
    containers: [],
    since: null,
    identity: null,
    checking: false,
    check: null,
    secrets: [],
    candidate: null,
    streams: [],
    events: 0,
    chunks: 0,
    failures: 0,
    ...more
  }
}

/** An answer of the core's, which has to be one the protocol takes. */
function listed(...accounts: Source[]): Listed {
  return METHODS["sources.list"].result.parse({ accounts })
}

describe("a source's state, in a word", () => {
  it("is said of every state the protocol has", () => {
    expect(ACCOUNT_SHAPE.status.options.map(sourceStateInWords)).toEqual(["Connected", "Paused", "Failing"])
  })
})

describe("the Sources section", () => {
  it("has words for every source the protocol lists, and for no other name", () => {
    expect(SOURCE_NAMES.filter((name) => sourceKind(name) === undefined)).toEqual([])
    expect(sourceKind("fixture")).toEqual({ name: "Fixture" })
    // The meetings Kuroko keeps are a source with no connector, and "constructor" is a name every object inherits.
    expect(sourceKind("meeting")).toBeUndefined()
    expect(sourceKind("constructor")).toBeUndefined()
  })

  it("says Finish setting up of an account the core runs that reads nothing yet, and else the word of what was asked of it", () => {
    const inWords = (managed: boolean, configured: boolean): string[] =>
      ACCOUNT_SHAPE.status.options.map((status) => `${status}: ${accountStateInWords({ managed, configured, status })}`)

    expect(inWords(true, false)).toEqual(["connected: Finish setting up", "paused: Finish setting up", "error: Finish setting up"])
    expect(inWords(true, true)).toEqual(["connected: Connected", "paused: Paused", "error: Failing"])
    // An account the core does not run is listed as not set up, whatever it reads: nothing is left to do for it here.
    expect(inWords(false, false)).toEqual(["connected: Connected", "paused: Paused", "error: Failing"])
  })
})

describe("what a source holds, in words", () => {
  it("is its events and its chunks, with their thousands set apart", () => {
    expect(holdingsInWords({ events: 54, chunks: 33 })).toBe("54 events · 33 chunks")
    expect(holdingsInWords({ events: 1_204_310, chunks: 98_765 })).toBe("1,204,310 events · 98,765 chunks")
  })

  it("says one of each as one, and none as none", () => {
    expect(holdingsInWords({ events: 1, chunks: 1 })).toBe("1 event · 1 chunk")
    expect(holdingsInWords({ events: 0, chunks: 0 })).toBe("0 events · 0 chunks")
  })
})

describe("the items of a source that could not be read, in words", () => {
  it("are not spoken of when there are none", () => {
    expect(failuresInWords(0)).toBeNull()
  })

  it("are counted: one, or how many", () => {
    expect([1, 2, 1_200].map(failuresInWords)).toEqual([
      "1 item could not be read",
      "2 items could not be read",
      "1,200 items could not be read"
    ])
  })
})

describe("when a stream was last read", () => {
  const now = new Date(2026, 11, 5, 15, 30)

  it("is the day in words and the time of day, by this machine's clock", () => {
    expect(lastReadInWords(at(2026, 12, 5, 9, 2), now)).toMatch(/^Today, 9:02\sAM$/)
    expect(lastReadInWords(at(2026, 12, 4, 16, 40), now)).toMatch(/^Yesterday, 4:40\sPM$/)
    expect(lastReadInWords(at(2026, 12, 1, 12, 0), now)).toMatch(/^Tuesday, December 1, 12:00\sPM$/)
    expect(lastReadInWords(at(2025, 12, 28, 8, 15), now)).toMatch(/^Sunday, December 28, 2025, 8:15\sAM$/)
  })

  // No run has read it to its end: one is under way, each one failed, or its events are handed to the core as they come.
  it("is not yet, for a stream no run has read through", () => {
    expect(lastReadInWords(null, now)).toBe("Not read through yet")
  })
})

describe("that a stream's last run failed", () => {
  it("is said with the core's code for it, which is all the core gives", () => {
    expect(runFailureInWords("rate_limited")).toBe("The last run failed (rate_limited)")
  })

  it("is not said of a stream whose last run did not", () => {
    expect(runFailureInWords(null)).toBeNull()
  })
})

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** The section's call, which the test answers when it chooses, as the bridge would. */
function call() {
  let resolve: (reply: CoreCallReply<"sources.list">) => void = () => {}
  const query = new CoreQuery<"sources.list">(() => new Promise((answer) => (resolve = answer)))
  query.coreIs("ready")
  async function answer(reply: CoreCallReply<"sources.list">): Promise<void> {
    resolve(reply)
    await settle()
  }
  return { query, answer }
}

describe("how a source is connected while there is none", () => {
  it("is with the command line's command, and says which data folder that loads when it is told none", () => {
    expect(NO_SOURCE_IN_WORDS).toContain("pnpm kuroko seed <folder>")
    expect(NO_SOURCE_IN_WORDS).toContain("into the development data folder, which is the one Kuroko uses when it runs from the source tree")
  })

  // The command as it stands fills another folder than an installed app's, and that app's core, while it runs, refuses it.
  it("says what an installed app needs: to be quit first, and its own data folder named", () => {
    expect(NO_SOURCE_IN_WORDS).toContain("For the installed app, quit Kuroko first and name its data folder with --home")
  })
})

describe("what the Sources section has of its call", () => {
  const now = new Date(2026, 11, 5, 15, 30)
  const SAMPLE = source("fixture-small", {
    label: "small",
    events: 54,
    chunks: 33,
    failures: 2,
    streams: [
      { stream: "docs", lastOkAt: at(2026, 12, 5, 12, 10), lastError: null, ...NOT_RUN },
      { stream: "github", lastOkAt: at(2026, 12, 4, 8, 0), lastError: "rate_limited", ...NOT_RUN },
      { stream: "slack", lastOkAt: null, lastError: null, ...NOT_RUN }
    ]
  })

  it("is each source the core lists, in the core's order, put into words", async () => {
    const { query, answer } = call()
    expect(unreadOf(RUNNING, query.answer())).toEqual({ kind: "loading", words: "Loading…" })

    await answer({ ok: true, result: listed(SAMPLE, source("meetings", { source: "meeting", label: "Meetings", status: "paused" })) })

    expect(unreadOf(RUNNING, query.answer())).toBeNull()
    const shown = (query.answer().data?.accounts ?? []).map((account) => ({
      name: `${account.label} (${account.source})`,
      state: sourceStateInWords(account.status),
      holds: holdingsInWords(account),
      failures: failuresInWords(account.failures),
      streams: account.streams.map(({ stream, lastOkAt, lastError }) =>
        [stream, lastReadInWords(lastOkAt, now), runFailureInWords(lastError)].join(" | ").replace(/\s/g, " ")
      )
    }))
    expect(shown).toEqual([
      {
        name: "small (fixture)",
        state: "Connected",
        holds: "54 events · 33 chunks",
        failures: "2 items could not be read",
        streams: [
          "docs | Today, 12:10 PM | ",
          "github | Yesterday, 8:00 AM | The last run failed (rate_limited)",
          "slack | Not read through yet | "
        ]
      },
      { name: "Meetings (meeting)", state: "Paused", holds: "0 events · 0 chunks", failures: null, streams: [] }
    ])
  })

  it("is no source at all for a core that has none, which is an answer and no longer loading", async () => {
    const { query, answer } = call()

    await answer({ ok: true, result: listed() })

    expect(unreadOf(RUNNING, query.answer())).toBeNull()
    expect(query.answer().data?.accounts).toEqual([])
  })

  it("is what went wrong, by its code, beside the sources read before", async () => {
    const { query, answer } = call()
    await answer({ ok: true, result: listed(SAMPLE) })

    query.reload()
    await answer({ ok: false, error: { code: "internal", messageKey: "errors.madeUp" } })

    expect(query.answer().data?.accounts).toHaveLength(1)
    expect(unreadOf(RUNNING, query.answer())).toEqual({
      kind: "failed",
      words: "Kuroko couldn't do that (internal). Try again in a moment."
    })
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
describe("every one of the panel's texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      ...SOURCE_NAMES.map((name) => sourceKind(name)?.name),
      ...ACCOUNT_SHAPE.status.options.map(sourceStateInWords),
      accountStateInWords({ managed: true, configured: false, status: "connected" }),
      NO_SOURCE_IN_WORDS,
      failuresInWords(1),
      lastReadInWords(null, new Date(2026, 11, 5, 15, 30)),
      // One with a placeholder is listed as it is written, and so is each half of what a source holds.
      "Acts as {name}",
      "1 event",
      "{count} events",
      "1 chunk",
      "{count} chunks",
      "{events} · {chunks}",
      "{count} items could not be read",
      "{day}, {time}",
      "The last run failed ({code})"
    ]
    for (const text of told) expect(listed).toContain(text)
  })
})
