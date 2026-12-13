import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { seededRandom } from "../../src/platform/random"
import { lineTimes, MIGRATIONS, noteLineTimes, openStore, type Db, type ObjectRef } from "../../src/store"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, at, connect, deriveQueued, document, openBench, removal, START, type Bench } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { closing } from "./support"

const DESIGN: ObjectRef = { accountId: ACCOUNT, source: "gdrive", objectId: "doc-design" }
const CAP = "The cap on webhook retries is 3."
const DUAL_WRITE = "Dual-write runs for two weeks before the cutover."
const OWNER = "Theo Brandt owns the cutover."
// The schema of the build before the one that notes when lines were written.
const BEFORE_LINES = MIGRATIONS.findIndex((migration) => migration.name === "written_times")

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

/** When the design document's lines were first written, by each line as given. */
function timesOf(db: Db, lines: readonly string[]): Record<string, string> {
  return Object.fromEntries(lineTimes(db, DESIGN, lines))
}

function rowsHeld(db: Db): { lines: number; seen: number } {
  const lines = db.get<{ count: number }>("SELECT count(*) AS count FROM document_line")?.count ?? -1
  const seen = db.get<{ count: number }>("SELECT count(*) AS count FROM document_line_seen")?.count ?? -1
  return { lines, seen }
}

describe("when a document's lines were first written", () => {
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

  test("stays the first version's for a line a version deleted and a later one wrote again", async () => {
    const bench = openBench()

    await saved(bench, version(0, [CAP, DUAL_WRITE]), version(60, [CAP]), version(120, [CAP, DUAL_WRITE]))

    expect(timesOf(bench.db, [CAP, DUAL_WRITE])).toEqual({ [CAP]: at(0), [DUAL_WRITE]: at(0) })
  })

  test("is the earlier version's when a version older than one already read is stored after it", async () => {
    const bench = openBench()
    await saved(bench, version(60, [CAP, OWNER]))

    append(bench, [version(0, [CAP])])
    const read = noteLineTimes(bench.db, DESIGN)

    expect(read).toBe(1)
    expect(timesOf(bench.db, [CAP, OWNER])).toEqual({ [CAP]: at(0), [OWNER]: at(60) })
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

describe("a store of a build that noted no line's first writing", () => {
  /** A data folder whose store has the schema before the lines were noted, and holds two versions of the design document. */
  function olderHome() {
    const home = ownTempHome()
    const clock = new FakeClock(START)
    const older = openStore({
      paths: home.paths,
      clock,
      logger: new MemoryLogger(),
      vecExtensionPath: null,
      migrations: MIGRATIONS.slice(0, BEFORE_LINES)
    })
    connect(older, ACCOUNT)
    append({ db: older, clock, random: seededRandom(1), logger: new MemoryLogger() }, [version(0, [CAP]), version(60, [CAP, OWNER])])
    older.close()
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
