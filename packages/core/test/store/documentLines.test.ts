import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { seededRandom } from "../../src/platform/random"
import { forgetLineTimes, lineTimes, MIGRATIONS, noteLineTimes, openStore, VERSIONS_A_READ, type Db, type ObjectRef } from "../../src/store"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, at, connect, deriveQueued, document, openBench, removal, START, type Bench } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { closing } from "./support"

const DESIGN: ObjectRef = { accountId: ACCOUNT, source: "gdrive", objectId: "doc-design" }
const CAP = "The cap on webhook retries is 3."
const DUAL_WRITE = "Dual-write runs for two weeks before the cutover."
const OWNER = "Theo Brandt owns the cutover."
const RAVI = "Owner: Ravi Menon"
const INGRID = "Owner: Ingrid Solberg"
const WRITTEN_TIMES_VERSION = MIGRATIONS.find((migration) => migration.name === "written_times")?.version ?? 0

/** A version of the made-up design document, with these lines, saved so many minutes after the start. */
function version(minutes: number, lines: readonly string[]): SourceEvent {
  return document("doc-design", { title: "Billing migration design", text: lines.join("\n") }, { occurredAt: at(minutes) })
}

/** Stores the versions, in the order given, and cuts the document as the core does after each batch. */
async function saved(bench: Bench, ...versions: SourceEvent[]): Promise<void> {
  for (const event of versions) {
    append(bench, [event])
    await deriveQueued(bench)
  }
}

/** Since when the design document's lines have stood in it, by each line as given. */
function timesOf(db: Db, lines: readonly string[]): Record<string, string> {
  return Object.fromEntries(lineTimes(db, DESIGN, lines))
}

function rowsHeld(db: Db): { lines: number; seen: number } {
  const lines = db.get<{ count: number }>("SELECT count(*) AS count FROM document_line")?.count ?? -1
  const seen = db.get<{ count: number }>("SELECT count(*) AS count FROM document_line_seen")?.count ?? -1
  return { lines, seen }
}

describe("since when a document's lines have stood in it", () => {
  test("is the time of the version that first held each, through two versions", async () => {
    const bench = openBench()

    await saved(bench, version(0, [CAP, DUAL_WRITE]), version(60, [CAP, DUAL_WRITE, OWNER]))

    expect(timesOf(bench.db, [CAP, DUAL_WRITE, OWNER])).toEqual({ [CAP]: at(0), [DUAL_WRITE]: at(0), [OWNER]: at(60) })
  })

  test("stays the first version's for a line that moved to another place", async () => {
    const bench = openBench()

    await saved(bench, version(0, [CAP, DUAL_WRITE]), version(60, [OWNER, DUAL_WRITE, "", CAP]))

    expect(timesOf(bench.db, [CAP, DUAL_WRITE, OWNER])).toEqual({ [CAP]: at(0), [DUAL_WRITE]: at(0), [OWNER]: at(60) })
  })

  test("is the time a line came back for one a version deleted and a later one wrote again, and the first for one never gone", async () => {
    const bench = openBench()

    await saved(bench, version(0, [RAVI, CAP]), version(60, [INGRID, CAP]), version(120, [RAVI, CAP]))

    expect(timesOf(bench.db, [RAVI, INGRID, CAP])).toEqual({ [RAVI]: at(120), [INGRID]: at(60), [CAP]: at(0) })
  })

  test("counts a line a version holds twice once: it goes on in its run", async () => {
    const bench = openBench()

    await saved(bench, version(0, [CAP]), version(60, [CAP, DUAL_WRITE, CAP]))

    expect(timesOf(bench.db, [CAP, DUAL_WRITE])).toEqual({ [CAP]: at(0), [DUAL_WRITE]: at(60) })
  })

  test("is noted as each version is stored, a version older than the latest included, though no cut follows that one", async () => {
    const bench = openBench()
    await saved(bench, version(60, [INGRID, CAP]))

    append(bench, [version(0, [RAVI, CAP])])

    expect(timesOf(bench.db, [RAVI, INGRID, CAP])).toEqual({ [RAVI]: at(0), [INGRID]: at(60), [CAP]: at(0) })
    expect(noteLineTimes(bench.db, DESIGN)).toBe(0)
  })

  test.each([
    ["in the order they were written", [0, 1, 2]],
    ["the latest first", [2, 0, 1]],
    ["the middle one last", [0, 2, 1]],
    ["the earliest last", [1, 2, 0]]
  ])("is the same whatever order the versions are stored in: %s", (_order, order) => {
    const bench = openBench()
    const versions = [version(0, [RAVI, CAP]), version(60, [INGRID, CAP]), version(120, [RAVI, CAP, CAP])]

    for (const place of order) append(bench, [versions[place] ?? version(0, [])])

    expect(timesOf(bench.db, [RAVI, INGRID, CAP])).toEqual({ [RAVI]: at(120), [INGRID]: at(60), [CAP]: at(0) })
  })

  test("is found for a line by its words, its blanks made one space and none at either end, and for no blank line", async () => {
    const bench = openBench()

    await saved(bench, version(0, ["  The cap on   webhook\tretries is 3.  ", "   "]))

    expect(timesOf(bench.db, [CAP, "", "   ", "The cap on webhook retries is 30."])).toEqual({ [CAP]: at(0) })
  })

  test("reads only the versions stored since it last read the document", async () => {
    const bench = openBench()
    await saved(bench, version(0, [CAP]), version(60, [CAP, OWNER]))

    expect(noteLineTimes(bench.db, DESIGN)).toBe(0)
  })

  test("reads a history a hundred versions at a time, and a run of a line goes on from one read to the next", () => {
    const bench = openBench()
    // The cap is in every version; the owner line leaves at the hundredth and comes back at the hundred and first.
    const versions = Array.from({ length: VERSIONS_A_READ + 1 }, (_each, place) =>
      version(place, place === VERSIONS_A_READ - 1 ? [CAP] : [CAP, OWNER, `Save ${place + 1}`])
    )
    append(bench, versions)
    forgetLineTimes(bench.db, DESIGN)

    const read = noteLineTimes(bench.db, DESIGN)

    expect(VERSIONS_A_READ).toBe(100)
    expect(read).toBe(101)
    expect(timesOf(bench.db, [CAP, OWNER, "Save 100", "Save 101"])).toEqual({ [CAP]: at(0), [OWNER]: at(100), "Save 101": at(100) })
  })

  test("goes with the document's content at its deletion, and a version written after it is read anew", async () => {
    const bench = openBench()
    const first = version(0, [CAP, DUAL_WRITE])
    await saved(bench, first)
    const held = rowsHeld(bench.db)

    append(bench, [removal("tombstone", first, at(30))])
    const deleted = rowsHeld(bench.db)
    await saved(bench, version(90, [CAP]))

    expect(held).toEqual({ lines: 2, seen: 1 })
    expect(deleted).toEqual({ lines: 0, seen: 0 })
    expect(timesOf(bench.db, [CAP, DUAL_WRITE])).toEqual({ [CAP]: at(90) })
  })
})

describe("a store of a build that noted no line's day", () => {
  /**
   * A data folder whose store holds two versions of the design document, at the schema of the build before the one that notes the lines:
   * stored by this build migrated as far as the migration that notes them, then without its two tables and at the version before it.
   */
  function olderHome() {
    const home = ownTempHome()
    const clock = new FakeClock(START)
    const migrations = MIGRATIONS.slice(0, WRITTEN_TIMES_VERSION)
    const store = openStore({ paths: home.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null, migrations })
    connect(store, ACCOUNT)
    append({ db: store, clock, random: seededRandom(1), logger: new MemoryLogger() }, [version(0, [CAP]), version(60, [CAP, OWNER])])
    store.exec(`DROP TABLE document_line; DROP TABLE document_line_seen; PRAGMA user_version = ${WRITTEN_TIMES_VERSION - 1}`)
    store.close()
    return home
  }

  test("has every document's lines noted as it opens, before anything can read them, and says how many documents and how long", () => {
    const home = olderHome()
    const logger = new MemoryLogger()

    const db = closing(openStore({ paths: home.paths, clock: new FakeClock(START), logger, vecExtensionPath: null }))

    expect(timesOf(db, [CAP, OWNER])).toEqual({ [CAP]: at(0), [OWNER]: at(60) })
    expect(logger.records.filter(({ event }) => event === "line_times_noted")).toEqual([
      { level: "info", scope: "store", event: "line_times_noted", fields: { documents: 1, ms: 0 } }
    ])
  })

  test("notes nothing more, and says nothing, when it opens again", () => {
    const home = olderHome()
    openStore({ paths: home.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null }).close()
    const logger = new MemoryLogger()

    const db = closing(openStore({ paths: home.paths, clock: new FakeClock(START), logger, vecExtensionPath: null }))

    expect(timesOf(db, [CAP, OWNER])).toEqual({ [CAP]: at(0), [OWNER]: at(60) })
    expect(logger.records.filter(({ event }) => event === "line_times_noted")).toEqual([])
  })
})
