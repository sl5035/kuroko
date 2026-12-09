import type { Settings } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { candidateSecretName } from "../../src/ingest/accounts"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { createSourceHosts, type SourceHosts } from "../../src/ingest/sourceHosts"
import type { AllowList, RateProfile } from "../../src/platform/http"
import { insertAccount, setAccountPaused } from "../../src/store"
import { ScriptedSource } from "../../src/testing/index"
import { at, connectTracker, openTrackerBench, TRACKER_ACCOUNT, TRACKER_TOKEN, type TrackerBench } from "./support"

// The account a tracker bench holds as the core's own, with its token held; and an id of the same form for one stored beside it.
const OWN = TRACKER_ACCOUNT
const OTHER = "01JE0ACCT0000000000000000B"
const HOST = "api.tracker.example.test"
const FILES_HOST = "files.tracker.example.test"
/** How a made-up tracker's responses tell of its rate limit: by no budget at all. */
const PROFILE: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }

/** What a test of the sources' hosts works at: a bench whose account holds a tracker's token, and the hosts kept over it. */
interface Desk {
  bench: TrackerBench
  /** The whole list, which is what the network seams ask: the sources' hosts are allowed on a part of it. */
  allowList: AllowList
  /** The settings as the hosts are handed them at each look: a test puts others in their place. */
  settings: Pick<Settings, "sources.endpoints">
  hosts: SourceHosts
}

/** A tracker in the fixture's place that declares the given hosts, each read by PROFILE. */
function trackerAt(...hosts: string[]): ScriptedSource {
  return new ScriptedSource({ source: "linear", hosts, rateProfile: PROFILE })
}

/** The sources' hosts over a bench, on a part of the bench's allow-list and with no address set. Nothing is looked at yet. */
function deskOver(bench: TrackerBench): Desk {
  const { db, connectors, secrets, allowList } = bench.seams
  const desk: Desk = {
    bench,
    allowList,
    settings: { "sources.endpoints": {} },
    hosts: createSourceHosts({ db, connectors, secrets, settings: () => desk.settings, allowList: allowList.part() })
  }
  return desk
}

/** Sets the token of an account, or has it forgotten with null. */
function setToken({ bench }: Desk, accountId: string, token: string | null): void {
  bench.seams.secrets.set(`source.${accountId}.token`, token)
}

/** What the list allows once the hosts have been told to look. */
function allowedNow({ hosts, allowList }: Desk): string[] {
  hosts.mayHaveChanged()
  return allowList.hosts()
}

describe("createSourceHosts", () => {
  test("allows nothing before it is told to look, though an account holds its secret", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))

    expect(desk.allowList.hosts()).toEqual([])
  })

  test("allows nothing for an account that holds no secret", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    setToken(desk, OWN, null)

    expect(allowedNow(desk)).toEqual([])
  })

  test("allows a source's hosts, each with its profile, once an account of it holds its secret", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST, FILES_HOST)))
    setToken(desk, OWN, null)

    const before = allowedNow(desk)
    setToken(desk, OWN, TRACKER_TOKEN)
    const held = allowedNow(desk)

    expect(before).toEqual([])
    expect(held).toEqual([HOST, FILES_HOST])
    expect(desk.allowList.profile(HOST)).toBe(PROFILE)
    expect(desk.allowList.profile(FILES_HOST)).toBe(PROFILE)
  })

  test("keeps them while a second account holds its secret, and revokes them with the last", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST, FILES_HOST)))
    connectTracker(desk.bench, OTHER, ["issues"])

    const both = allowedNow(desk)
    setToken(desk, OWN, null)
    const one = allowedNow(desk)
    setToken(desk, OTHER, null)
    const none = allowedNow(desk)

    expect([both, one, none]).toEqual([[HOST, FILES_HOST], [HOST, FILES_HOST], []])
    expect([desk.allowList.profile(HOST), desk.allowList.profile(FILES_HOST)]).toEqual([null, null])
  })

  test("counts a secret offered in place of the account's own", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    const { secrets } = desk.bench.seams
    setToken(desk, OWN, null)

    secrets.set(candidateSecretName(OWN, "token"), "made-up-offered-token")
    const offered = allowedNow(desk)
    secrets.set(candidateSecretName(OWN, "token"), null)
    const refused = allowedNow(desk)

    // An offer must be checkable for an account whose own secret is not held, and the host leaves again with a refused one.
    expect([offered, refused]).toEqual([[HOST], []])
  })

  // A pause stops reading, not asking: a check somebody asks for must still reach the account's source.
  test("counts the secret of an account that is paused", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    setAccountPaused(desk.bench.db, OWN, true)

    expect(allowedNow(desk)).toEqual([HOST])
  })

  test.each<[string, (desk: Desk) => void]>([
    [
      "the core does not run",
      (desk) => {
        // Stored as a loaded workspace's is, though with a token held under its id: only whose it is keeps its source unreached.
        const config = { containers: [], since: null, options: {} }
        insertAccount(desk.bench.db, { id: OTHER, source: "fixture", label: "The tracker", config, status: "connected", createdAt: at(0) })
        setToken(desk, OWN, null)
        setToken(desk, OTHER, TRACKER_TOKEN)
      }
    ],
    ["that is on its way out", ({ bench }) => disconnectAccount(bench, OWN)],
    [
      "that is not there",
      (desk) => {
        setToken(desk, OWN, null)
        setToken(desk, OTHER, TRACKER_TOKEN)
      }
    ],
    // An account's source is stored text, and may lose its connector with a release.
    ["of a source that has no connector", ({ bench }) => bench.db.run("UPDATE source_account SET source = 'quollbase' WHERE id = ?", OWN)]
  ])("leaves out an account %s, whatever secret is held under its id", (_what, arrange) => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    const held = allowedNow(desk)
    arrange(desk)

    expect(held).toEqual([HOST])
    expect(allowedNow(desk)).toEqual([])
  })

  test("with an address in the settings, allows that address's host in the source's place", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    const own = allowedNow(desk)

    desk.settings = { "sources.endpoints": { fixture: "http://LOCALHOST:4010/graphql" } }
    const standIn = allowedNow(desk)
    const profile = desk.allowList.profile("localhost:4010")
    desk.settings = { "sources.endpoints": {} }
    const ownAgain = allowedNow(desk)

    expect([own, standIn, ownAgain]).toEqual([[HOST], ["localhost:4010"], [HOST]])
    // A stand-in's replies are read as the source's own are.
    expect(profile).toBe(PROFILE)
    expect(desk.allowList.profile("localhost:4010")).toBeNull()
  })

  test("allows no address's host while no account holds a credential", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    setToken(desk, OWN, null)
    desk.settings = { "sources.endpoints": { fixture: "http://localhost:4010" } }

    expect(allowedNow(desk)).toEqual([])
  })

  test("revokes on its own part of the list alone", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))
    // Allowed on the list itself as well, as a host a model provider is reached at is.
    desk.allowList.allow(HOST)

    const held = allowedNow(desk)
    const readBy = desk.allowList.profile(HOST)
    setToken(desk, OWN, null)
    const forgotten = allowedNow(desk)

    expect([held, forgotten]).toEqual([[HOST], [HOST]])
    expect([readBy, desk.allowList.profile(HOST)]).toEqual([PROFILE, null])
  })

  // The list takes a host whatever its letters' case: what was allowed has to come off it again as it was written.
  test("takes a host off the list again however its entry spells it", () => {
    const desk = deskOver(openTrackerBench(trackerAt("API.Tracker.Example.Test")))

    const held = allowedNow(desk)
    setToken(desk, OWN, null)
    const forgotten = allowedNow(desk)

    expect([held, forgotten]).toEqual([[HOST], []])
  })

  test("a look that finds nothing changed leaves the list as it is", () => {
    const desk = deskOver(openTrackerBench(trackerAt(HOST)))

    const first = allowedNow(desk)
    const second = allowedNow(desk)

    expect([first, second]).toEqual([[HOST], [HOST]])
    expect(desk.allowList.profile(HOST)).toBe(PROFILE)
  })
})
