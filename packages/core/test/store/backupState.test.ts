import path from "node:path"
import { describe, expect, test } from "vitest"
import {
  markErased,
  markRewritten,
  migrate,
  MIGRATIONS,
  openDatabase,
  readBackupState,
  settleOwed,
  startBackupState,
  type Db
} from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import { closing, tempDir } from "./support"

const NINE = "2026-12-04T09:00:00.000Z"
const HALF_PAST_NINE = "2026-12-04T09:30:00.000Z"
const TEN = "2026-12-04T10:00:00.000Z"
const ELEVEN = "2026-12-04T11:00:00.000Z"

/** A database of this build's schema, on which nothing has written the record yet. */
function openMigrated(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  return db
}

describe("readBackupState", () => {
  test("is undefined while nothing has written the record", () => {
    expect(readBackupState(openMigrated())).toBeUndefined()
  })
})

describe("startBackupState", () => {
  test("writes the record with nothing erased, and keeps its first time when it is called again", () => {
    const db = openMigrated()

    startBackupState(db, NINE)
    const first = readBackupState(db)
    startBackupState(db, TEN)

    expect(first).toEqual({ startedAt: NINE, erasures: 0, rewrittenThrough: 0, erasedAt: null, owedSince: null })
    expect(readBackupState(db)).toEqual(first)
  })

  test("leaves a record that an erasure wrote as it is", () => {
    const db = openMigrated()
    markErased(db, NINE)

    startBackupState(db, TEN)

    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 1, rewrittenThrough: 0, erasedAt: NINE, owedSince: NINE })
  })
})

describe("markErased", () => {
  test("writes the record at the first erasure, started, erased and owed at its time, with nothing rewritten", () => {
    const db = openMigrated()

    markErased(db, NINE)

    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 1, rewrittenThrough: 0, erasedAt: NINE, owedSince: NINE })
  })

  test("counts a later erasure, takes its time as the newest, and keeps the debt from the first", () => {
    const db = openMigrated()
    markErased(db, NINE)

    markErased(db, TEN)

    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 2, rewrittenThrough: 0, erasedAt: TEN, owedSince: NINE })
  })

  test("counts an erasure at an earlier time, as after a clock was set back, and keeps the newest time", () => {
    const db = openMigrated()
    markErased(db, NINE)
    markErased(db, TEN)

    markErased(db, HALF_PAST_NINE)

    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 3, rewrittenThrough: 0, erasedAt: TEN, owedSince: NINE })
  })

  test("on a record that no erasure has written yet, counts the first, erased and owed at its own time", () => {
    const db = openMigrated()
    startBackupState(db, NINE)

    markErased(db, TEN)

    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 1, rewrittenThrough: 0, erasedAt: TEN, owedSince: TEN })
  })

  test("after a debt was settled, owes again from its own time", () => {
    const db = openMigrated()
    markErased(db, NINE)
    markRewritten(db, 1)
    settleOwed(db)

    markErased(db, ELEVEN)

    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 2, rewrittenThrough: 1, erasedAt: ELEVEN, owedSince: ELEVEN })
  })
})

describe("settleOwed", () => {
  test("owes nothing once the file was rewritten after every erasure, and leaves the counts and the newest time", () => {
    const db = openMigrated()
    markErased(db, NINE)
    markErased(db, TEN)
    markRewritten(db, 2)
    const rewritten = readBackupState(db)

    settleOwed(db)

    expect(rewritten).toEqual({ startedAt: NINE, erasures: 2, rewrittenThrough: 2, erasedAt: TEN, owedSince: NINE })
    expect(readBackupState(db)).toEqual({ startedAt: NINE, erasures: 2, rewrittenThrough: 2, erasedAt: TEN, owedSince: null })
  })

  test("keeps the debt while an erasure waits for a rewrite: one the rewrite did not cover, or one marked since", () => {
    const [partly, since] = [openMigrated(), openMigrated()]
    for (const db of [partly, since]) {
      markErased(db, NINE)
      markErased(db, TEN)
    }
    markRewritten(partly, 1)
    markRewritten(since, 2)
    markErased(since, ELEVEN)

    settleOwed(partly)
    settleOwed(since)

    expect(readBackupState(partly)).toEqual({ startedAt: NINE, erasures: 2, rewrittenThrough: 1, erasedAt: TEN, owedSince: NINE })
    expect(readBackupState(since)).toEqual({ startedAt: NINE, erasures: 3, rewrittenThrough: 2, erasedAt: ELEVEN, owedSince: NINE })
  })

  test("changes nothing where there is no record", () => {
    const db = openMigrated()

    settleOwed(db)

    expect(readBackupState(db)).toBeUndefined()
  })
})
