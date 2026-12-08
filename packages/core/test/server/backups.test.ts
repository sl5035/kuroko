import { describe, expect, test } from "vitest"
import { backupDueAt } from "../../src/server/backups"
import type { BackupState } from "../../src/store/index"

// Every time below is in milliseconds from T, the clock's reading.
const T = Date.parse("2026-12-08T09:00:00.000Z")

/** The time so many milliseconds from T, as the record and a backup's name write it. */
function at(ms: number): string {
  return new Date(T + ms).toISOString()
}

// When the store first ran with backups, where a test does not say: long before every backup and erasure in it.
const LONG_AGO = -30 * 86_400_000

/** The record of a store whose backups started at `started`, with no erasure. */
function nothingErased(started = LONG_AGO): BackupState {
  return { startedAt: at(started), erasures: 0, rewrittenThrough: 0, erasedAt: null, owedSince: null }
}

/** The record of a store with an erasure at `owedSince`, and one at `erasedAt` when that is later, that no fresh backup followed. */
function owing({ owedSince, erasedAt }: { owedSince: number; erasedAt: number }): BackupState {
  const erasures = erasedAt === owedSince ? 1 : 2
  return { startedAt: at(LONG_AGO), erasures, rewrittenThrough: 0, erasedAt: at(erasedAt), owedSince: at(owedSince) }
}

/** The record of a store with one erasure at `erased`, which a fresh backup has followed. */
function settled(erased: number): BackupState {
  return { startedAt: at(LONG_AGO), erasures: 1, rewrittenThrough: 1, erasedAt: at(erased), owedSince: null }
}

describe("backupDueAt", () => {
  test("with nothing erased, is a day after the newest backup", () => {
    const newest = -3_600_000

    expect(backupDueAt(nothingErased(), at(newest), T)).toBe(T + newest + 86_400_000)
  })

  test("with no backup yet, is a day after the store started with backups", () => {
    const started = -3_600_000

    expect(backupDueAt(nothingErased(started), undefined, T)).toBe(T + started + 86_400_000)
  })

  test("after an erasure long after the newest backup, is five minutes after the erasure", () => {
    const erased = -60_000

    expect(backupDueAt(owing({ owedSince: erased, erasedAt: erased }), at(erased - 7_200_000), T)).toBe(T + erased + 300_000)
  })

  test("after an erasure soon after the newest backup, is an hour after that backup", () => {
    const erased = -60_000

    expect(backupDueAt(owing({ owedSince: erased, erasedAt: erased }), at(erased - 600_000), T)).toBe(T + erased + 3_000_000)
  })

  test("after erasures that keep coming, is an hour after the first, however late the newest", () => {
    const first = -3_480_000

    expect(backupDueAt(owing({ owedSince: first, erasedAt: first + 3_480_000 }), at(first - 7_200_000), T)).toBe(T + first + 3_600_000)
  })

  test("after an erasure, is still the daily one when that comes first", () => {
    const erased = -60_000

    expect(backupDueAt(owing({ owedSince: erased, erasedAt: erased }), at(erased - 86_399_000), T)).toBe(T + erased + 1_000)
  })

  test("after an erasure with no backup yet, is five minutes after the erasure, with no backup's hour to keep", () => {
    const erased = -60_000
    const record = { ...owing({ owedSince: erased, erasedAt: erased }), startedAt: at(erased - 600_000) }

    expect(backupDueAt(record, undefined, T)).toBe(T + erased + 300_000)
  })

  test("after an erasure that a fresh backup has followed, is a day after the newest backup again", () => {
    const newest = -60_000

    expect(backupDueAt(settled(newest - 600_000), at(newest), T)).toBe(T + newest + 86_400_000)
  })

  test("counts a backup named later than the clock reads as taken now", () => {
    expect(backupDueAt(nothingErased(), at(18_000_000), T)).toBe(T + 86_400_000)
  })
})
