import { describe, expect, test } from "vitest"
import { PAYLOAD_SCHEMAS } from "../../../src/connectors/contract"
import { allowSource, CONNECTORS, createConnector } from "../../../src/connectors/registry"
import { syncStream, type SyncResult } from "../../../src/ingest/sync"
import { createAllowList } from "../../../src/platform/http"
import { listFailures, readHead } from "../../../src/store/index"
import {
  answerSlack,
  createTestPlatform,
  FakeClock,
  SLACK_WORKSPACE,
  type SlackWorkspace,
  type SlackWorkspaceMessage
} from "../../../src/testing/index"
import { ACCOUNT, type Bench, deriveQueued, NEVER, openBench, search, storedEvents } from "../../ingest/support"
import { TOKEN } from "./scripted"

// What polling Slack finds, and when: each scenario reads one conversation of the made-up workspace's stand-in through the real
// ingest, as a core does, while the workspace changes at moments of its own and the test alone moves the clock.

const READ = "C0123ABCD"
const GENERAL = "C0456EFGH"
const MAYA = "U0123ABCD"
const JONAS = "U0789IJKL"
const THEO = "W0456EFGH"
const SECOND = 1_000
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
/** Where every scenario's clock starts: a whole second, as Slack times an edit. */
const T = Date.parse("2026-11-02T09:00:00.000Z")
/** How often the app polls a conversation. */
const POLL_MS = 120_000
/** The longest time between two reads that still lets the second be a poll: 600,000 ms makes it a look-back. */
const QUIET_MS = 599_999

/** One read of the conversation, and the kind of each walk it ended. */
interface Read extends SyncResult {
  walks: string[]
}

interface Scenario {
  clock: FakeClock
  bench: Bench
  /** One read at the clock's moment, by a connector built for it, as a core builds one for each run. */
  read(): Promise<Read>
}

/** A Slack ts for a moment in epoch milliseconds: its seconds, then its milliseconds as the first three of six digits. */
function tsAt(moment: number): string {
  return `${Math.floor(moment / SECOND)}.${String(moment % SECOND).padStart(3, "0")}000`
}

function iso(moment: number): string {
  return new Date(moment).toISOString()
}

/** The name of the version an edit made in the second of `moment` gives a message posted before that second. */
function editedIn(moment: number): string {
  return `${Math.floor(moment / SECOND)}.000000+edited`
}

/** A message posted in the read channel at `moment`, which nothing becomes of unless `rest` says so. */
function post(moment: number, user: string, text: string, rest: Partial<SlackWorkspaceMessage> = {}): SlackWorkspaceMessage {
  return { conversation: READ, ts: tsAt(moment), user, text, ...rest }
}

/** A reply in the thread of `first`, posted at `moment`. */
function reply(
  first: SlackWorkspaceMessage,
  moment: number,
  user: string,
  text: string,
  rest: Partial<SlackWorkspaceMessage> = {}
): SlackWorkspaceMessage {
  return { conversation: first.conversation, ts: tsAt(moment), user, text, threadTs: first.ts, ...rest }
}

/** An edit made at `moment`, which makes a message say `text` from then on. */
function editedAt(moment: number, text: string): Pick<SlackWorkspaceMessage, "edits"> {
  return { edits: [{ at: iso(moment), text }] }
}

/**
 * The workspace with these messages alone, read by an account that chose `conversation`, from a clock at T. The stand-in
 * answers as the workspace stands `slackBehindMs` before the clock: a Mac whose clock runs ahead of Slack's.
 */
function scenario(
  messages: SlackWorkspaceMessage[],
  { conversation = READ, madePrivateAt, slackBehindMs = 0 }: { conversation?: string; madePrivateAt?: number; slackBehindMs?: number } = {}
): Scenario {
  const clock = new FakeClock(T)
  const conversations = SLACK_WORKSPACE.conversations.map((one) =>
    one.id === conversation && madePrivateAt !== undefined ? { ...one, madePrivateAt: iso(madePrivateAt) } : one
  )
  const workspace: SlackWorkspace = { ...SLACK_WORKSPACE, conversations, messages }
  const allowList = createAllowList()
  allowSource(allowList, CONNECTORS.slack, undefined)
  const platform = createTestPlatform({
    clock,
    allowList,
    standIn: (request) => answerSlack(request, workspace, clock.now() - slackBehindMs)
  })
  const bench = openBench(clock)
  return {
    clock,
    bench,
    async read() {
      const { files, http, sockets, workers, logger } = platform
      const config = { containers: [conversation], since: null, options: {} }
      const secret = (): Promise<string> => Promise.resolve(TOKEN)
      const connector = createConnector(CONNECTORS, "slack", { config, files, http, sockets, workers, clock, logger, secret })
      const logged = logger.records.length
      const result = await syncStream(bench, { account: { id: ACCOUNT }, connector, stream: conversation, signal: NEVER })
      const ended = logger.records.slice(logged).filter(({ event }) => event === "walk_ended")
      return { ...result, walks: ended.map(({ fields }) => String(fields.kind)) }
    }
  }
}

/** Moves the clock to `moment` and reads there. */
function readAt({ clock, read }: Scenario, moment: number): Promise<Read> {
  clock.advance(moment - clock.now())
  return read()
}

/** Reads every `every` ms while the next read comes before `last`, then once at `last`: each read, in its order. */
async function readUntil(scenario: Scenario, last: number, every: number): Promise<Read[]> {
  const reads: Read[] = []
  while (scenario.clock.now() + every < last) reads.push(await readAt(scenario, scenario.clock.now() + every))
  reads.push(await readAt(scenario, last))
  return reads
}

/** How many events a run of reads stored, all of them together. */
function insertedBy(reads: readonly Read[]): number {
  return reads.reduce((sum, { inserted }) => sum + inserted, 0)
}

function objectOf({ conversation, ts }: SlackWorkspaceMessage): string {
  return `${conversation}:${ts}`
}

/** The names of the versions the log holds of a message, in the order they were stored. */
function versionsOf({ db }: Bench, message: SlackWorkspaceMessage): string[] {
  return storedEvents(db)
    .filter(({ objectId }) => objectId === objectOf(message))
    .map(({ sourceVersion }) => sourceVersion)
}

/** The version of a message that the log takes as its newest, with whether it holds content or deletes it. */
function liveOf({ db }: Bench, message: SlackWorkspaceMessage): string {
  const head = readHead(db, { accountId: ACCOUNT, source: "slack", objectId: objectOf(message) })
  return head === undefined ? "nothing" : `${head.op} ${head.sourceVersion}`
}

/** Each version the log holds of a message, with who may read what it says. */
function markedOf({ db }: Bench, message: SlackWorkspaceMessage): string[] {
  const rows = db.all<{ version: string; visibility: string }>(
    "SELECT source_version AS version, visibility FROM source_event WHERE object_id = ? ORDER BY seq",
    objectOf(message)
  )
  return rows.map(({ version, visibility }) => `${version} ${visibility}`)
}

/** Who may read each chunk a full-text query finds. */
function chunksMarked({ db }: Bench, query: string): string[] {
  const rows = db.all<{ visibility: string }>(
    "SELECT c.visibility FROM chunk_fts f JOIN chunk c ON c.rowid = f.rowid WHERE chunk_fts MATCH ? ORDER BY c.rowid",
    query
  )
  return rows.map(({ visibility }) => visibility)
}

describe("polling a Slack conversation as time passes", () => {
  test("a day offline: the read a day later is a look-back, and stores a new message, a late reply, an edit and a deletion", async () => {
    const thread = post(T - 3 * DAY, MAYA, "The quay survey starts on Monday.")
    const answered = reply(thread, T - 3 * DAY + HOUR, THEO, "I will bring the drone.")
    const edited = post(T - 2 * DAY, JONAS, "The crane arrives at 9.", editedAt(T + 6 * HOUR, "The crane arrives at 10."))
    const deleted = post(T - DAY, THEO, "The pontoon budget is 40k.", { deletedAt: iso(T + 12 * HOUR) })
    const added = post(T + 18 * HOUR, MAYA, "The pontoon permit came through.")
    const late = reply(thread, T + 20 * HOUR, JONAS, "The survey moved to Tuesday.")
    const away = scenario([thread, answered, edited, deleted, added, late])

    const first = await away.read()
    const woken = await readAt(away, T + DAY)

    expect(first).toMatchObject({ inserted: 4, walks: ["backfill"] })
    expect(woken).toMatchObject({ inserted: 4, duplicates: 0, failures: 0, walks: ["lookBack"] })
    expect([versionsOf(away.bench, added), versionsOf(away.bench, late)]).toEqual([[added.ts], [late.ts]])
    expect(liveOf(away.bench, edited)).toBe(`upsert ${editedIn(T + 6 * HOUR)}`)
    expect(liveOf(away.bench, deleted)).toBe("tombstone deleted")
  })

  test("a day offline after polls: a read after 8 hours without one is a look-back by the gap alone, and stores the four", async () => {
    // Read first at T and looked back at L, a day later: the read after the gap comes 16 hours after that look-back.
    const L = T + DAY
    const thread = post(L - 3 * DAY, MAYA, "The quay survey starts on Monday.")
    const answered = reply(thread, L - 3 * DAY + HOUR, THEO, "I will bring the drone.")
    const edited = post(L - 2 * DAY, JONAS, "The crane arrives at 9.", editedAt(L + 11 * HOUR, "The crane arrives at 10."))
    const deleted = post(L - 2 * DAY + HOUR, THEO, "The pontoon budget is 40k.", { deletedAt: iso(L + 12 * HOUR) })
    const added = post(L + 9 * HOUR, MAYA, "The pontoon permit came through.")
    const late = reply(thread, L + 10 * HOUR, JONAS, "The survey moved to Tuesday.")
    const away = scenario([thread, answered, edited, deleted, added, late])

    await away.read()
    const lookedBack = await readAt(away, L)
    const polls = await readUntil(away, L + 8 * HOUR, POLL_MS)
    const woken = await readAt(away, L + 16 * HOUR)

    expect(lookedBack.walks).toEqual(["lookBack"])
    expect(polls).toHaveLength(240)
    expect(new Set(polls.flatMap(({ walks }) => walks))).toEqual(new Set(["poll"]))
    expect(insertedBy(polls)).toBe(0)
    // Not a day since the last look-back, so only the 8 hours since the last read make this one.
    expect(woken).toMatchObject({ inserted: 4, duplicates: 0, failures: 0, walks: ["lookBack"] })
    expect([versionsOf(away.bench, added), versionsOf(away.bench, late)]).toEqual([[added.ts], [late.ts]])
    expect(liveOf(away.bench, edited)).toBe(`upsert ${editedIn(L + 11 * HOUR)}`)
    expect(liveOf(away.bench, deleted)).toBe("tombstone deleted")
  })

  test("an edit and a deletion older than 72 hours, and an edited reply, wait for the daily look-back, which erases the text", async () => {
    const edited = post(
      T - 5 * DAY,
      MAYA,
      "The survey report is due on the 14th.",
      editedAt(T + MINUTE, "The survey report is due on the 21st.")
    )
    const deleted = post(T - 4 * DAY, THEO, "Quokka barge hire costs 12k a week.", { deletedAt: iso(T + MINUTE) })
    const thread = post(T - 6 * DAY, JONAS, "Who checks the mooring lines?")
    const answered = reply(thread, T - 6 * DAY + HOUR, MAYA, "I can.")
    // The thread's last reply, a day old when it is edited: a look-back reads again a thread whose last reply is 72 hours old or less.
    const last = reply(thread, T - DAY, THEO, "Checked: two need replacing.", editedAt(T + MINUTE, "Checked: three need replacing."))
    const quiet = scenario([edited, deleted, thread, answered, last])

    await quiet.read()
    const next = await readAt(quiet, T + POLL_MS)
    const polls = await readUntil(quiet, T + DAY - 1, QUIET_MS)
    await deriveQueued(quiet.bench)
    const foundBefore = search(quiet.bench.db, "quokka")
    const daily = await readAt(quiet, T + DAY)
    await deriveQueued(quiet.bench)

    expect([next, ...polls].map(({ walks }) => walks)).toEqual([next, ...polls].map(() => ["poll"]))
    expect(insertedBy([next, ...polls])).toBe(0)
    expect(foundBefore).toHaveLength(1)
    expect(foundBefore[0]).toContain("Quokka barge hire costs 12k a week.")
    expect(daily).toMatchObject({ inserted: 3, walks: ["lookBack"] })
    expect([liveOf(quiet.bench, edited), liveOf(quiet.bench, last)]).toEqual([
      `upsert ${editedIn(T + MINUTE)}`,
      `upsert ${editedIn(T + MINUTE)}`
    ])
    expect(liveOf(quiet.bench, deleted)).toBe("tombstone deleted")
    expect(search(quiet.bench.db, "quokka")).toEqual([])
  })

  test("a mass deletion the brake holds at the edge of the 14 days is read again a day later past them, and erased with its failures", async () => {
    // Thirty messages 12.5 days old, 25 of them deleted an hour on: the daily look-back holds the 25 while they are 13.5 days old.
    const thirty = Array.from({ length: 30 }, (_, index) =>
      post(T - 12.5 * DAY + index * MINUTE, index % 2 === 0 ? MAYA : THEO, `Wharf note ${index}: tally ${index}.`, {
        ...(index < 25 ? { deletedAt: iso(T + HOUR) } : {})
      })
    )
    const edge = scenario(thirty)

    await edge.read()
    // Reads 599,999 ms apart, so that only the daily rule makes a look-back.
    const reads = await readUntil(edge, T + 3 * DAY, QUIET_MS)
    await deriveQueued(edge.bench)

    const lookBacks = reads.filter(({ walks }) => walks.includes("lookBack"))
    expect(lookBacks.map(({ failures }) => failures)).toEqual([25, 0])
    expect(thirty.slice(0, 25).map((message) => liveOf(edge.bench, message))).toEqual(thirty.slice(0, 25).map(() => "tombstone deleted"))
    expect(thirty.slice(25).map((message) => liveOf(edge.bench, message))).toEqual(thirty.slice(25).map(({ ts }) => `upsert ${ts}`))
    expect(listFailures(edge.bench.db, { accountId: ACCOUNT, stream: READ }, { limit: 100 })).toEqual([])
  })

  test("an edit and a deletion of first messages inside 72 hours arrive at the next poll", async () => {
    const edited = post(
      T - DAY,
      MAYA,
      "The survey report is due on the 14th.",
      editedAt(T + MINUTE, "The survey report is due on the 21st.")
    )
    const deleted = post(T - 2 * DAY, THEO, "Quokka barge hire costs 12k a week.", { deletedAt: iso(T + MINUTE) })
    const recent = scenario([edited, deleted])

    await recent.read()
    const next = await readAt(recent, T + POLL_MS)

    expect(next).toMatchObject({ inserted: 2, walks: ["poll"] })
    expect([liveOf(recent.bench, edited), liveOf(recent.bench, deleted)]).toEqual([`upsert ${editedIn(T + MINUTE)}`, "tombstone deleted"])
  })

  test("a reply in a two-day-old thread arrives at the next poll", async () => {
    const thread = post(T - 2 * DAY, MAYA, "Which crane company did we book?")
    const answer = reply(thread, T + MINUTE, JONAS, "Harbourlift, for Thursday.")
    const polled = scenario([thread, answer])

    await polled.read()
    const next = await readAt(polled, T + POLL_MS)

    expect(next).toMatchObject({ inserted: 1, walks: ["poll"] })
    expect(versionsOf(polled.bench, answer)).toEqual([answer.ts])
  })

  test("a reply posted 2,000 ms before a poll's window ends, which Slack already counts, is left by that poll and stored by the next", async () => {
    const thread = post(T - DAY, MAYA, "Which crane company did we book?")
    const answered = reply(thread, T - DAY + HOUR, THEO, "Harbourlift.")
    const late = reply(thread, T + POLL_MS - 2_000, JONAS, "For Thursday, at 7.")
    const polled = scenario([thread, answered, late])

    await polled.read()
    const left = await readAt(polled, T + POLL_MS)
    const storedThen = versionsOf(polled.bench, late)
    const next = await readAt(polled, T + 2 * POLL_MS)

    expect([left.walks, next.walks]).toEqual([["poll"], ["poll"]])
    expect(storedThen).toEqual([])
    expect(next.inserted).toBe(1)
    expect(versionsOf(polled.bench, late)).toEqual([late.ts])
  })

  test("a reply in a week-old thread waits for the daily look-back: polls up to a millisecond before it do not store it", async () => {
    // Read first at T and looked back at L: the reply comes a second after that look-back.
    const L = T + DAY
    const thread = post(L - 7 * DAY, MAYA, "Where are the harbour drawings?")
    const answered = reply(thread, L - 7 * DAY + HOUR, THEO, "On the drive.")
    const late = reply(thread, L + SECOND, JONAS, "Moved to the shared folder.")
    const daily = scenario([thread, answered, late])

    await daily.read()
    const lookedBack = await readAt(daily, L)
    const polls = await readUntil(daily, L + DAY - 1, QUIET_MS)
    const next = await readAt(daily, L + DAY)

    expect(lookedBack.walks).toEqual(["lookBack"])
    // 144 polls 599,999 ms apart, then one 86,399,999 ms after the look-back: each a poll, since no gap reached 600,000 ms.
    expect(polls).toHaveLength(145)
    expect(polls.map(({ walks }) => walks)).toEqual(polls.map(() => ["poll"]))
    expect(insertedBy(polls)).toBe(0)
    expect(next).toMatchObject({ inserted: 1, walks: ["lookBack"] })
    expect(versionsOf(daily.bench, late)).toEqual([late.ts])
  })

  test("two edits in one second, on a Mac whose clock runs 10 s ahead of Slack's, are stored as two versions, the second live", async () => {
    // A whole second by Slack's clock, with an edit at its 100th millisecond and one at its 800th.
    const S = T + MINUTE
    const note = post(T - HOUR, MAYA, "The site visit is at 10.", {
      edits: [
        { at: iso(S + 100), text: "The site visit is at 11." },
        { at: iso(S + 800), text: "The site visit is at 11:30." }
      ]
    })
    const ahead = scenario([note], { slackBehindMs: 10_000 })

    await ahead.read()
    const between = await readAt(ahead, S + 500 + 10_000)
    const next = await readAt(ahead, S + 500 + 10_000 + POLL_MS)

    expect([between.walks, next.walks]).toEqual([["poll"], ["poll"]])
    expect(versionsOf(ahead.bench, note)).toEqual([note.ts, editedIn(S), `${editedIn(S)}#02`])
    expect(liveOf(ahead.bench, note)).toBe(`upsert ${editedIn(S)}#02`)
    const texts = storedEvents(ahead.bench.db).map(({ payload }) => PAYLOAD_SCHEMAS.message.parse(payload).text)
    expect(texts).toEqual(["The site visit is at 10.", "The site visit is at 11.", "The site visit is at 11:30."])
  })

  test("twenty days asleep: the look-back at wake reaches back to the last read, and stores a message of the second day with its reply", async () => {
    const earlier = post(T - HOUR, THEO, "Leaving for the holidays.")
    // Nearly 19 days old at wake: a look-back of 14 days would not reach it.
    const asked = post(T + DAY + 2 * HOUR, JONAS, "Can someone sign the pontoon invoice?")
    const signed = reply(asked, T + DAY + 3 * HOUR, MAYA, "Signed it.")
    const asleep = scenario([earlier, asked, signed])

    await asleep.read()
    const woken = await readAt(asleep, T + 20 * DAY)

    expect(woken).toMatchObject({ inserted: 2, walks: ["lookBack"] })
    expect([versionsOf(asleep.bench, asked), versionsOf(asleep.bench, signed)]).toEqual([[asked.ts], [signed.ts]])
  })

  test("a channel made private: the next look-back stores the last 14 days again marked private, and an older message stays public", async () => {
    const old = post(T - 20 * DAY, MAYA, "The harbour office opens at 8.", { conversation: GENERAL })
    const recent = post(T - 10 * DAY, THEO, "The tide tables are on the drive.", { conversation: GENERAL })
    const thread = post(T - 3 * DAY, JONAS, "Lunch order for the site visit?", { conversation: GENERAL })
    const answer = reply(thread, T - 3 * DAY + 10 * MINUTE, MAYA, "Sandwiches for six.")
    const general = scenario([old, recent, thread, answer], { conversation: GENERAL, madePrivateAt: T + HOUR })

    await general.read()
    await deriveQueued(general.bench)
    const cutBefore = ["harbour", "tide", "sandwiches"].map((word) => chunksMarked(general.bench, word))
    const lookedBack = await readAt(general, T + DAY)
    await deriveQueued(general.bench)

    expect(cutBefore).toEqual([["public"], ["public"], ["public"]])
    expect(lookedBack).toMatchObject({ inserted: 3, walks: ["lookBack"] })
    expect([recent, thread, answer].map((message) => markedOf(general.bench, message))).toEqual(
      [recent, thread, answer].map(({ ts }) => [`${ts} public`, `${ts}#02 private`])
    )
    expect(markedOf(general.bench, old)).toEqual([`${old.ts} public`])
    expect(["harbour", "tide", "sandwiches"].map((word) => chunksMarked(general.bench, word))).toEqual([
      ["public"],
      ["private"],
      ["private"]
    ])
  })
})
