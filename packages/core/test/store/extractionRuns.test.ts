import { describe, expect, test } from "vitest"
import { insertAccount, insertManagedAccount, setAccountStatus } from "../../src/store/accounts"
import type { UnitRef } from "../../src/store/chunks"
import type { Db } from "../../src/store/database"
import type { ObjectRef, Visibility } from "../../src/store/events"
import {
  deleteExtractionRuns,
  hasExtractionRun,
  insertExtractionRun,
  objectsSentTo,
  runsSentAccount,
  runsSentObject,
  unitRuns,
  unitsOwedExtraction,
  type ExtractionRun
} from "../../src/store/extractionRuns"
import { MEETINGS_ACCOUNT } from "../../src/store/meetings"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CREATED, timelineDatabase } from "./timelineTables/support"

/** A chat workspace the core runs, beside the tracker's workspace of the database, which was loaded and is not run. */
const CHAT = "acct-chat"
const THREAD: UnitRef = { accountId: CHAT, source: "slack", unitKey: "thread:m1" }
const FIRST: ObjectRef = { accountId: CHAT, source: "slack", objectId: "message:m1" }
const REPLY: ObjectRef = { accountId: CHAT, source: "slack", objectId: "message:m2" }
/** An item a reading of the thread was told of. */
const ITEM: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101" }
const READ_AT = "2026-10-10T10:07:00.000Z"
// A step that reads a table whole: the list of ids a statement is handed is walked whole, and is no table.
const SCAN_OF_A_TABLE = /SCAN (?!json_each)/

/** The database with the chat workspace in it. */
function withChat(): Db {
  const db = timelineDatabase()
  insertManagedAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** One reading of a unit, the thread unless the test says otherwise. */
function run(derivationId: string, unit: UnitRef = THREAD): ExtractionRun {
  return { derivationId, ...unit, model: "made-up-model", promptVersion: "made-up-prompt-1", proposed: 3, kept: 2, at: READ_AT }
}

/** Stores the note of a reading and every object it was sent, by hand. */
function stored(db: Db, reading: ExtractionRun, sent: readonly ObjectRef[]): void {
  insert(db, "extraction_run", {
    derivation_id: reading.derivationId,
    account_id: reading.accountId,
    source: reading.source,
    unit_key: reading.unitKey,
    model: reading.model,
    prompt_version: reading.promptVersion,
    proposed: reading.proposed,
    kept: reading.kept,
    at: reading.at
  })
  for (const { accountId, source, objectId } of sent) {
    insert(db, "extraction_object", { derivation_id: reading.derivationId, account_id: accountId, source, object_id: objectId })
  }
}

/** Every object a stored reading was sent, as "derivation account source id", in that order. */
function sentRows(db: Db): string[] {
  return db
    .all<{ row: string }>(
      `SELECT derivation_id || ' ' || account_id || ' ' || source || ' ' || object_id AS row FROM extraction_object
       ORDER BY derivation_id, account_id, source, object_id`
    )
    .map(({ row }) => row)
}

function storedRuns(db: Db): string[] {
  return db.all<{ id: string }>("SELECT derivation_id AS id FROM extraction_run ORDER BY derivation_id").map((reading) => reading.id)
}

describe("insertExtractionRun", () => {
  test("stores the note of a reading, every column as given, and each object it was sent once", () => {
    const db = withChat()

    insertExtractionRun(db, run("derivation-1"), [REPLY, FIRST, ITEM, FIRST])

    expect(db.all("SELECT * FROM extraction_run")).toEqual([
      {
        derivation_id: "derivation-1",
        account_id: CHAT,
        source: "slack",
        unit_key: "thread:m1",
        model: "made-up-model",
        prompt_version: "made-up-prompt-1",
        proposed: 3,
        kept: 2,
        at: READ_AT
      }
    ])
    expect(sentRows(db)).toEqual([
      `derivation-1 ${CHAT} slack message:m1`,
      `derivation-1 ${CHAT} slack message:m2`,
      `derivation-1 ${ACCOUNT} linear issue:ENG-101`
    ])
  })

  test("refuses a second reading under a derivation that is stored, and leaves the first with what it was sent", () => {
    const db = withChat()
    insertExtractionRun(db, run("derivation-1"), [FIRST])

    expect(() => insertExtractionRun(db, { ...run("derivation-1"), kept: 0 }, [REPLY])).toThrow(
      /^UNIQUE constraint failed: extraction_run\.derivation_id$/
    )

    expect(db.all("SELECT kept FROM extraction_run")).toEqual([{ kept: 2 }])
    expect(sentRows(db)).toEqual([`derivation-1 ${CHAT} slack message:m1`])
  })
})

describe("hasExtractionRun", () => {
  test("says whether a unit was read in the state a derivation names", () => {
    const db = withChat()
    stored(db, run("derivation-1"), [FIRST])

    expect(hasExtractionRun(db, "derivation-1")).toBe(true)
    expect(hasExtractionRun(db, "derivation-2")).toBe(false)
  })

  test("finds a reading through its own key", () => {
    const steps = planOf(withChat(), (noting) => hasExtractionRun(noting, "derivation-1"))

    expect(steps).toBe("SEARCH extraction_run USING COVERING INDEX sqlite_autoindex_extraction_run_1 (derivation_id=?)")
  })
})

describe("unitRuns", () => {
  test("gives the derivations of a unit's stored readings in order, none before its first, and none of the same key elsewhere", () => {
    const db = withChat()
    const before = unitRuns(db, THREAD)
    stored(db, run("derivation-2"), [FIRST])
    const once = unitRuns(db, THREAD)
    // Not the rule, but nothing refuses it: a second reading of the unit, and the same key under another source and another account.
    stored(db, run("derivation-1"), [FIRST])
    stored(db, run("derivation-3", { ...THREAD, source: "github" }), [FIRST])
    stored(db, run("derivation-4", { ...THREAD, accountId: ACCOUNT }), [FIRST])

    expect(before).toEqual([])
    expect(once).toEqual(["derivation-2"])
    expect(unitRuns(db, THREAD)).toEqual(["derivation-1", "derivation-2"])
  })

  test("finds a unit's readings through the index of their units", () => {
    const steps = planOf(withChat(), (noting) => unitRuns(noting, THREAD))

    expect(steps).toContain("SEARCH extraction_run USING INDEX extraction_run_unit (account_id=? AND source=? AND unit_key=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("deleteExtractionRuns", () => {
  test("deletes the readings named with the objects they were sent, says how many, and leaves another reading with what it was sent", () => {
    const db = withChat()
    stored(db, run("derivation-1"), [FIRST, REPLY])
    stored(db, run("derivation-2"), [FIRST, ITEM])
    stored(db, run("derivation-3"), [REPLY])

    expect(deleteExtractionRuns(db, ["derivation-3", "derivation-1", "derivation-9"])).toBe(2)

    expect(storedRuns(db)).toEqual(["derivation-2"])
    expect(sentRows(db)).toEqual([`derivation-2 ${CHAT} slack message:m1`, `derivation-2 ${ACCOUNT} linear issue:ENG-101`])
    expect(deleteExtractionRuns(db, [])).toBe(0)
    expect(storedRuns(db)).toEqual(["derivation-2"])
  })

  test("finds the readings through their own key, and what they were sent through its own", () => {
    const steps = planOf(withChat(), (noting) => deleteExtractionRuns(noting, ["derivation-1", "derivation-2"]))

    expect(steps).toContain("sqlite_autoindex_extraction_run_1 (derivation_id=?)")
    expect(steps).toContain("SEARCH extraction_object USING PRIMARY KEY (derivation_id=?)")
    expect(steps).not.toMatch(SCAN_OF_A_TABLE)
  })
})

describe("objectsSentTo", () => {
  test("gives each object any of the readings named was sent once, in the order of account, source and id, and none of another reading", () => {
    const db = withChat()
    stored(db, run("derivation-1"), [REPLY, ITEM])
    stored(db, run("derivation-2", { ...THREAD, unitKey: "thread:m3" }), [FIRST, REPLY])
    stored(db, run("derivation-3"), [{ ...FIRST, source: "github" }])

    expect(objectsSentTo(db, ["derivation-2", "derivation-1", "derivation-9"])).toEqual([FIRST, REPLY, ITEM])
    expect(objectsSentTo(db, ["derivation-3"])).toEqual([{ ...FIRST, source: "github" }])
    expect(objectsSentTo(db, [])).toEqual([])
  })

  test("finds what the readings were sent through its own key", () => {
    const steps = planOf(withChat(), (noting) => objectsSentTo(noting, ["derivation-1", "derivation-2"]))

    expect(steps).toContain("SEARCH extraction_object USING PRIMARY KEY (derivation_id=?)")
    expect(steps).not.toMatch(SCAN_OF_A_TABLE)
  })
})

describe("runsSentObject", () => {
  test("gives each reading that was sent the object once, in order, and none that was sent its id under another source or in another account", () => {
    const db = withChat()
    stored(db, run("derivation-2"), [REPLY, FIRST])
    stored(db, run("derivation-1", { ...THREAD, unitKey: "thread:m3" }), [FIRST])
    stored(db, run("derivation-3"), [{ ...FIRST, source: "github" }, { ...FIRST, accountId: ACCOUNT }, REPLY])

    expect(runsSentObject(db, FIRST)).toEqual(["derivation-1", "derivation-2"])
    expect(runsSentObject(db, REPLY)).toEqual(["derivation-2", "derivation-3"])
    expect(runsSentObject(db, ITEM)).toEqual([])
  })

  test("finds the readings through the index of the objects they were sent, which holds them in order", () => {
    const steps = planOf(withChat(), (noting) => runsSentObject(noting, FIRST))

    expect(steps).toBe("SEARCH extraction_object USING COVERING INDEX extraction_object_object (account_id=? AND source=? AND object_id=?)")
  })
})

describe("runsSentAccount", () => {
  test("gives the readings that were sent an object of the account, each once, so many at most, whatever unit they read", () => {
    const db = withChat()
    const readings = ["derivation-1", "derivation-2", "derivation-3", "derivation-4", "derivation-5"]
    stored(db, run("derivation-1"), [FIRST, REPLY])
    stored(db, run("derivation-2", { ...THREAD, unitKey: "thread:m2" }), [REPLY])
    stored(db, run("derivation-3", { ...THREAD, unitKey: "thread:m3" }), [{ ...FIRST, objectId: "message:m3" }])
    stored(db, run("derivation-4", { ...THREAD, source: "github" }), [{ ...FIRST, source: "github" }])
    // A reading of the tracker's comment that was told of a message of the chat, and one that was sent the tracker's objects alone.
    stored(db, run("derivation-5", { accountId: ACCOUNT, source: "linear", unitKey: "object:comment:c-1" }), [ITEM, FIRST])
    stored(db, run("derivation-6", { accountId: ACCOUNT, source: "linear", unitKey: "object:comment:c-2" }), [ITEM])

    // A removal deletes the readings of each step before it asks for the next.
    const first = runsSentAccount(db, CHAT, 4)
    deleteExtractionRuns(db, first)
    const second = runsSentAccount(db, CHAT, 4)
    deleteExtractionRuns(db, second)

    expect(first).toHaveLength(4)
    expect(second).toHaveLength(1)
    expect([...first, ...second].sort()).toEqual(readings)
    expect(runsSentAccount(db, CHAT, 4)).toEqual([])
    expect(runsSentAccount(db, ACCOUNT, 4)).toEqual(["derivation-6"])
    expect(runsSentAccount(db, "acct-nobody", 4)).toEqual([])
  })

  test("finds the readings through the index of the objects they were sent", () => {
    const steps = planOf(withChat(), (noting) => runsSentAccount(noting, CHAT, 4))

    expect(steps).toContain("SEARCH extraction_object USING COVERING INDEX extraction_object_object (account_id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("unitsOwedExtraction", () => {
  const KINDS = ["thread", "window", "comment", "document", "meeting"]
  // Workspaces the core runs: one that is paused, one on its way out, and a tracker.
  const PAUSED = "acct-paused"
  const GOING = "acct-going"
  const TRACKER = "acct-tracker"

  /** Stores one chunk of a unit, of the kind and visibility given. */
  function chunk(db: Db, unit: UnitRef, ordinal: number, unitKind: string, visibility: Visibility = "public"): void {
    insert(db, "chunk", {
      id: `${unit.accountId} ${unit.source} ${unit.unitKey} ${ordinal}`,
      account_id: unit.accountId,
      source: unit.source,
      unit_key: unit.unitKey,
      ordinal,
      unit_kind: unitKind,
      title: "#launch",
      text: "made-up words",
      spans_json: "[]",
      text_hash: "text-hash",
      meta_hash: "meta-hash",
      url: null,
      ts: CREATED,
      visibility,
      derivation_id: "derivation-cut"
    })
  }

  /**
   * Three units owed a reading, in another order than they are stored in: a thread of two chunks in the chat, a thread of the
   * paused workspace and a stretch of a kept meeting. Beside them, five that are owed none.
   */
  function withUnits(): Db {
    const db = withChat()
    const managed = (id: string, source: string): void =>
      insertManagedAccount(db, { id, source, label: "A made-up workspace", config: {}, status: "connected", createdAt: CREATED })
    managed(PAUSED, "slack")
    managed(GOING, "slack")
    managed(TRACKER, "linear")
    insertAccount(db, { id: MEETINGS_ACCOUNT, source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: CREATED })
    setAccountStatus(db, PAUSED, "paused")
    chunk(db, { accountId: MEETINGS_ACCOUNT, source: "meeting", unitKey: "meeting:mt-1:1" }, 0, "meeting")
    chunk(db, { ...THREAD, accountId: PAUSED }, 0, "thread")
    chunk(db, THREAD, 1, "thread")
    chunk(db, THREAD, 0, "thread")
    // A direct message, a thread read already, and an issue's own text, which code reads.
    chunk(db, { ...THREAD, unitKey: "thread:m2" }, 0, "thread", "dm")
    chunk(db, { ...THREAD, unitKey: "thread:m3" }, 0, "thread")
    stored(db, run("derivation-1", { ...THREAD, unitKey: "thread:m3" }), [FIRST])
    chunk(db, { accountId: TRACKER, source: "linear", unitKey: "object:issue:ENG-7" }, 0, "issue")
    // A thread of the loaded workspace, never read, beside a reading of that workspace under the owed thread's source and key.
    chunk(db, { ...THREAD, accountId: ACCOUNT, unitKey: "thread:m4" }, 0, "thread")
    stored(db, run("derivation-2", { ...THREAD, accountId: ACCOUNT }), [FIRST])
    // A thread of a workspace on its way out.
    chunk(db, { ...THREAD, accountId: GOING }, 0, "thread")
    setAccountStatus(db, GOING, "disconnected")
    return db
  }

  const OWED: UnitRef[] = [
    THREAD,
    { ...THREAD, accountId: PAUSED },
    { accountId: MEETINGS_ACCOUNT, source: "meeting", unitKey: "meeting:mt-1:1" }
  ]

  test("gives each unit of a kind named that holds a chunk and was never read, of an account the core runs or of the kept meetings, a page at a time", () => {
    const db = withUnits()
    const page = (after: UnitRef | null, limit = 1): UnitRef[] => unitsOwedExtraction(db, { kinds: KINDS, after, limit })

    const first = page(null)
    const second = page(first[0] ?? null)
    const third = page(second[0] ?? null)

    expect([...first, ...second, ...third]).toEqual(OWED)
    expect(page(third[0] ?? null)).toEqual([])
    expect(page(null, 50)).toEqual(OWED)
  })

  test("gives none of a kind not named, and a unit again once its readings are gone", () => {
    const db = withUnits()
    const read = { ...THREAD, unitKey: "thread:m3" }

    expect(unitsOwedExtraction(db, { kinds: ["meeting"], after: null, limit: 50 })).toEqual([OWED[2]])
    expect(unitsOwedExtraction(db, { kinds: ["issue"], after: null, limit: 50 })).toEqual([
      { accountId: TRACKER, source: "linear", unitKey: "object:issue:ENG-7" }
    ])
    deleteExtractionRuns(db, ["derivation-1"])
    expect(unitsOwedExtraction(db, { kinds: KINDS, after: null, limit: 50 })).toEqual([THREAD, read, ...OWED.slice(1)])
  })

  test("reads the units' first chunks through the chunks' unique index in its order, and each unit's readings through theirs", () => {
    const db = withUnits()

    const steps = planOf(db, (noting) => unitsOwedExtraction(noting, { kinds: KINDS, after: THREAD, limit: 2 }))

    expect(steps).toContain("SEARCH c USING INDEX sqlite_autoindex_chunk_2 ((account_id,source,unit_key)>(?,?,?))")
    expect(steps).toContain("SEARCH r USING COVERING INDEX extraction_run_unit (account_id=? AND source=? AND unit_key=?)")
    expect(steps).not.toContain("SCAN")
    expect(steps).not.toContain("TEMP B-TREE")
  })
})
