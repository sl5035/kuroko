import type { SourceEvent } from "@kuroko/core/events"
import { FakeClock, ScriptedSource } from "@kuroko/core/testing"
import { describe, expect, it } from "vitest"
import { RunAnswers } from "../src/main/answers/runAnswers"
import { relayCore } from "../src/main/bridge/core"
import { confirmHeldSweeps, type ConfirmSweep } from "../src/renderer/lib/sources"
import { ownTestCore } from "./ownTestCore"
import type { Account } from "./vaultAndCore"

const TOKEN = "made-up-token-of-a-source-account"
const DAY = 86_400_000
/** When the tracker's issues were made: a day before the test's clock starts, so that no answer of the source is dated before them. */
const MADE_AT = Date.UTC(2026, 10, 2, 9)
/** The tracker's two teams, each a stream the account reads. */
const TEAMS = ["eng", "ops"]

/** The id of a team's issue by its number, which sorts as the number does. */
function issueId(team: string, number: number): string {
  return `${team}-${String(number).padStart(2, "0")}`
}

/** A made-up issue as the tracker's read yields it, the same as every other but for its id. */
function issue(objectId: string): SourceEvent {
  const madeAt = new Date(MADE_AT).toISOString()
  const payload = { url: null, createdAt: madeAt, authorName: null, key: objectId, title: "A made-up issue", text: "", containerId: null }
  return {
    source: "scripted",
    objectId,
    sourceVersion: madeAt,
    via: "backfill",
    occurredAt: madeAt,
    actorRef: null,
    visibility: "public",
    kind: "issue",
    op: "upsert",
    payload: { ...payload, fields: {}, changes: [] }
  }
}

/** The 21 issues of a team that its listing leaves out. */
function unlisted(team: string): string[] {
  return Array.from({ length: 21 }, (_, n) => issueId(team, n + 5))
}

/**
 * A tracker whose two teams hold 25 issues each. The listing of each names its first four, and its read by id answers each of the
 * other 21 as out of sight: a sweep of either team misses 21 of 25, and is held back.
 */
function mostlyUnlisted(): ScriptedSource {
  const tracker = new ScriptedSource({ capabilities: { listed: ["issue"] } })
  for (const team of TEAMS) {
    const issues = Array.from({ length: 25 }, (_, n) => issue(issueId(team, n + 1)))
    const script = tracker
      .stream(team)
      .yields(issues)
      .lists(issues.slice(0, 4).map(({ objectId, kind }) => ({ objectId, kind })))
    for (const objectId of unlisted(team)) script.answers(objectId, "hidden")
  }
  return tracker
}

/** The team and the ids of each read by id the tracker was asked for, in order. */
function askedById(tracker: ScriptedSource): Array<[string, string[]]> {
  return tracker.calls.flatMap((call) => (call.method === "fetch" ? [[call.stream, call.items.map(({ objectId }) => objectId)]] : []))
}

/**
 * A core that reads the tracker in the fixture's place, on a clock of the test's own, with one account set to read both teams and
 * read through: a day on, the sweep of each team is held back. `confirm` confirms a sweep as a window does, through the shell's
 * relay on the core's connection, and notes each sweep it is asked for.
 */
async function heldInBoth() {
  const clock = new FakeClock(MADE_AT + DAY)
  const tracker = mostlyUnlisted()
  const { client } = await ownTestCore({ devMethods: true, clock, connectors: tracker.registry })
  const { accountId } = await client.call("sources.connect", { source: "fixture" })
  /** The account as the core lists it once `wanted` holds: until then the core is given its turns, with no time passing. */
  const once = async (wanted: (account: Account) => boolean): Promise<Account> => {
    for (let turns = 0; turns < 500; turns++) {
      const account = (await client.call("sources.list", {})).accounts.find((listed) => listed.accountId === accountId)
      if (account !== undefined && wanted(account)) return account
      // The core rests on its clock after each job.
      clock.advance(0)
      await client.call("health", {})
    }
    throw new Error("what the test waits for did not come about")
  }
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  await client.call("sources.check", { accountId })
  await once(({ check, checking }) => check !== null && !checking)
  await client.call("sources.configure", { accountId, containers: TEAMS, since: null })
  await once(({ streams }) => streams.length === TEAMS.length && streams.every(({ lastOkAt }) => lastOkAt !== null))
  clock.advance(DAY)
  const held = await once(({ streams }) => streams.every(({ sweepHeld }) => sweepHeld !== null))
  const relay = relayCore({
    core: { client, onChange: () => {} },
    meeting: { interruptedBy: () => false },
    answers: new RunAnswers(),
    windows: { broadcast: () => {} },
    setTimer: () => () => {},
    logger: { warn: () => {}, error: () => {} }
  })
  const asked: unknown[] = []
  const confirm: ConfirmSweep = (sweep) => {
    asked.push(sweep)
    return relay.call("sources.confirmSweep", sweep)
  }
  return { client, tracker, accountId, held, once, confirm, asked }
}

// The row's control hands confirmHeldSweeps the shell's relay: what a press asks, and what the core does with it.
describe("the held sweeps of an account, confirmed through the shell's relay on a core", () => {
  it("confirms the held sweeps through the core, and the source is then asked about each missing item", async () => {
    const { tracker, held, once, confirm } = await heldInBoth()
    const before = askedById(tracker)

    const answer = await confirmHeldSweeps(confirm, held)
    const confirmed = await once(() => true)
    await once(() => askedById(tracker).length === TEAMS.length)

    expect(before).toEqual([])
    expect(answer).toStrictEqual({ ok: true })
    expect(confirmed.streams.map(({ stream, sweepHeld }) => [stream, sweepHeld])).toEqual(TEAMS.map((team) => [team, null]))
    // Each team's 21 are asked for in one read by id, whose answer decides what becomes of them.
    expect(askedById(tracker).sort(([one], [other]) => one.localeCompare(other))).toEqual(TEAMS.map((team) => [team, unlisted(team)]))
  })

  it("of two held sweeps, the second is not asked once the first is refused", async () => {
    const { client, accountId, held, once, confirm, asked } = await heldInBoth()
    await client.call("sources.pause", { accountId })

    const answer = await confirmHeldSweeps(confirm, held)

    expect(answer).toStrictEqual({ ok: false, error: { code: "conflict" } })
    expect(asked).toHaveLength(1)
    expect((await once(() => true)).streams.map(({ sweepHeld }) => sweepHeld)).toEqual(held.streams.map(({ sweepHeld }) => sweepHeld))
  })
})
