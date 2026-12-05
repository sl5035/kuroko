import { describe, expect, test } from "vitest"
import {
  countAccountRows,
  deleteAccount,
  deleteAccountRows,
  finishAnswer,
  insertAccount,
  insertAnswer,
  isBeingRemoved,
  listAccounts,
  listFailures,
  listRemovals,
  listStreams,
  markStreamError,
  markStreamOk,
  readAccount,
  readAnswer,
  saveCursor,
  saveFailure,
  setAccountStatus,
  type AccountTable
} from "../../src/store/index"
import {
  ACCOUNT,
  append,
  assertIndexInStep,
  at,
  connect,
  deriveQueued,
  document,
  message,
  openBench,
  OTHER_ACCOUNT,
  rows,
  search,
  type Bench
} from "../ingest/support"

describe("listAccounts", () => {
  test("gives every account with what it was connected with, oldest first and by id among those of one moment", () => {
    const { db } = openBench()
    insertAccount(db, { id: "acct-b", source: "linear", label: "Later", config: { teams: ["ENG"] }, status: "paused", createdAt: at(5) })
    insertAccount(db, { id: "acct-a", source: "github", label: "Later too", config: null, status: "connected", createdAt: at(5) })
    insertAccount(db, { id: "acct-z", source: "slack", label: "Earliest", config: {}, status: "error", createdAt: at(-5) })

    expect(listAccounts(db)).toEqual([
      { id: "acct-z", source: "slack", label: "Earliest", config: {}, status: "error", createdAt: at(-5) },
      { id: ACCOUNT, source: "fixture", label: "A made-up workspace", config: {}, status: "connected", createdAt: at(0) },
      { id: "acct-a", source: "github", label: "Later too", config: null, status: "connected", createdAt: at(5) },
      { id: "acct-b", source: "linear", label: "Later", config: { teams: ["ENG"] }, status: "paused", createdAt: at(5) }
    ])
  })

  test("leaves out an account whose removal was asked for, which the list of removals names instead, and readAccount still gives", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    insertAccount(db, { id: "acct-going", source: "linear", label: "On its way out", config: {}, status: "error", createdAt: at(-5) })
    const before = { inUse: listAccounts(db).map((account) => account.id), removals: listRemovals(db) }

    setAccountStatus(db, "acct-going", "disconnected")
    setAccountStatus(db, OTHER_ACCOUNT, "disconnected")

    expect(before).toEqual({ inUse: ["acct-going", OTHER_ACCOUNT, ACCOUNT], removals: [] })
    expect(listAccounts(db).map((account) => account.id)).toEqual([ACCOUNT])
    expect(listRemovals(db)).toEqual(["acct-going", OTHER_ACCOUNT])
    expect(readAccount(db, "acct-going")).toMatchObject({ id: "acct-going", status: "disconnected" })
  })

  test("gives none for a store with no account", () => {
    const { db } = openBench()
    db.run("DELETE FROM source_account")

    expect(listAccounts(db)).toEqual([])
  })
})

describe("isBeingRemoved", () => {
  test("is true of an account whose removal was asked for, and of no other: not one in use, in error or unknown", () => {
    const { db } = openBench()
    insertAccount(db, { id: "acct-failing", source: "linear", label: "Failing", config: {}, status: "error", createdAt: at(1) })
    const before = isBeingRemoved(db, ACCOUNT)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(before).toBe(false)
    expect(isBeingRemoved(db, ACCOUNT)).toBe(true)
    expect(isBeingRemoved(db, "acct-failing")).toBe(false)
    expect(isBeingRemoved(db, "acct-nobody")).toBe(false)
  })
})

describe("deleteAccountRows", () => {
  const TABLES: AccountTable[] = ["chunk", "object_head", "source_event", "sync_failure", "sync_stream"]

  /** How many rows each of the tables holds for an account. */
  function held({ db }: Bench, accountId: string): number[] {
    return TABLES.map(
      (table) => db.get<{ held: number }>(`SELECT count(*) AS held FROM ${table} WHERE account_id = ?`, accountId)?.held ?? -1
    )
  }

  /** A bench whose two accounts each hold six short notes, their chunks, a cursor and two failures, the first marked for removal. */
  async function twoAccounts(): Promise<Bench> {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
      const notes = Array.from({ length: 6 }, (_, n) => document(`note-${n}`, { text: `Note ${n} on herons.` }))
      const failures = ["m8", "m9"].map((objectId) => ({ source: "slack", kind: "message", objectId, reason: "unreadable_item" }))
      append(bench, notes, { accountId, cursor: "page-2", failures })
    }
    await deriveQueued(bench)
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    return bench
  }

  test.each(TABLES)(
    "takes at most so many rows of %s, of the account it is given and of no other, and says how many it took",
    async (table) => {
      const bench = await twoAccounts()
      const column = TABLES.indexOf(table)
      const before = held(bench, ACCOUNT)[column] ?? 0
      const others = TABLES.map((other) => rows(bench.db, other).filter((row) => !Object.values(row).includes(ACCOUNT)))

      const taken = [
        deleteAccountRows(bench.db, ACCOUNT, table, { rows: 1 }),
        deleteAccountRows(bench.db, ACCOUNT, table, { rows: 50 }),
        deleteAccountRows(bench.db, ACCOUNT, table, { rows: 50 })
      ]

      expect(before).toBeGreaterThan(0)
      expect(taken).toEqual([1, before - 1, 0])
      expect(held(bench, ACCOUNT)).toEqual(TABLES.map((other, index) => (other === table ? 0 : held(bench, OTHER_ACCOUNT)[index])))
      expect(TABLES.map((other) => rows(bench.db, other).filter((row) => !Object.values(row).includes(ACCOUNT)))).toEqual(others)
      expect(deleteAccountRows(bench.db, "acct-nobody", table, { rows: 50 })).toBe(0)
      assertIndexInStep(bench.db)
    }
  )

  test("of rows that hold content, takes the first and then only those that keep what it takes within so many bytes", async () => {
    const bench = openBench()
    // Chunks of 300, 300, 300, 1,200 and 300 bytes of text, in the order the store keeps them.
    const sizes = [300, 300, 300, 1_200, 300]
    append(
      bench,
      sizes.map((size, n) => document(`note-${n}`, { text: "heron ".repeat(size / 6) }))
    )
    await deriveQueued(bench)
    const left = (): number[] =>
      bench.db.all<{ size: number }>("SELECT octet_length(text) AS size FROM chunk ORDER BY unit_key").map((chunk) => chunk.size)
    const before = left()

    const taken = [deleteAccountRows(bench.db, ACCOUNT, "chunk", { rows: 50, bytes: 700 })]
    const afterOne = left()
    taken.push(deleteAccountRows(bench.db, ACCOUNT, "chunk", { rows: 50, bytes: 700 }))
    const afterTwo = left()
    taken.push(deleteAccountRows(bench.db, ACCOUNT, "chunk", { rows: 50, bytes: 700 }))

    expect(before).toEqual(sizes)
    // Two of 300 bytes fit and a third would not; then the third fits and the long one would not; then the long one goes alone.
    expect([afterOne, afterTwo, left()]).toEqual([[300, 1_200, 300], [1_200, 300], [300]])
    expect(taken).toEqual([2, 1, 1])
    expect(search(bench.db, "heron")).toHaveLength(1)
    assertIndexInStep(bench.db)
  })

  test("counts an event by the content it holds, an erased one as nothing, and keeps to the row limit beside the bytes", async () => {
    const bench = openBench()
    const edits = [0, 1, 2, 3].map((minute) => message("m1", { text: "heron ".repeat(100) }, { occurredAt: at(minute) }))
    append(bench, [...edits, message("m2", { text: "heron ".repeat(100) }, { occurredAt: at(4) })])
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    // The first three versions of the message lose their content, as when it was deleted after them.
    bench.db.run("UPDATE source_event SET payload_json = NULL WHERE seq <= 3")
    const sizes = bench.db.all<{ size: number | null }>("SELECT octet_length(payload_json) AS size FROM source_event ORDER BY seq")
    const left = (): number => bench.db.all("SELECT 1 FROM source_event").length

    const taken = [
      deleteAccountRows(bench.db, ACCOUNT, "source_event", { rows: 2, bytes: 1 }),
      deleteAccountRows(bench.db, ACCOUNT, "source_event", { rows: 50, bytes: 1 }),
      deleteAccountRows(bench.db, ACCOUNT, "source_event", { rows: 50, bytes: 1 }),
      deleteAccountRows(bench.db, ACCOUNT, "source_event", { rows: 50, bytes: 5_000 })
    ]

    expect(sizes.map(({ size }) => (size === null ? null : size > 600))).toEqual([null, null, null, true, true])
    // Two erased events, which cost nothing, at the row limit; the third alone, since the next holds more than a byte;
    // that one as the first of its step, whatever it holds; and the last within bytes enough.
    expect(taken).toEqual([2, 1, 1, 1])
    expect(left()).toBe(0)
  })

  test("refuses the events of an account that is not marked for removal, as the log itself does", async () => {
    const bench = await twoAccounts()

    expect(() => deleteAccountRows(bench.db, OTHER_ACCOUNT, "source_event", { rows: 50, bytes: 1_000_000 })).toThrow(
      "source_event is append-only: rows are removed only with a disconnected account"
    )
    expect(held(bench, OTHER_ACCOUNT)).toEqual([6, 6, 6, 2, 1])
  })

  test("takes the notes of which objects answers were cut from, and with each what its answer said: another account's answer keeps it", async () => {
    const bench = await twoAccounts()
    const text = "Note 0 is on herons [E1]"
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, totalMs: 1 }
    setAccountStatus(bench.db, ACCOUNT, "connected")
    for (const [id, accountId] of [
      ["answer-1", ACCOUNT],
      ["answer-2", ACCOUNT],
      ["answer-3", OTHER_ACCOUNT]
    ] as const) {
      insertAnswer(bench.db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "Which note?", promptVersion: "p" })
      const objects = [{ accountId, source: "gdrive", objectId: "note-0" }]
      finishAnswer(bench.db, id, { state: "cited", reason: null, text, timings, citations: [], objects })
    }
    setAccountStatus(bench.db, ACCOUNT, "disconnected")

    const taken = [
      deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 1 }),
      deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 }),
      deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 })
    ]

    expect(taken).toEqual([1, 1, 0])
    expect(["answer-1", "answer-2", "answer-3"].map((id) => readAnswer(bench.db, id)?.text)).toEqual([null, null, text])
    expect(bench.db.all("SELECT answer_id AS answerId FROM answer_object")).toEqual([{ answerId: "answer-3" }])
  })

  test("names each answer that lost what it said with those notes, once: not one that had nothing left to lose, and none with another table's rows", async () => {
    const bench = await twoAccounts()
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, totalMs: 1 }
    const ofTheAccount = (objectId: string) => ({ accountId: ACCOUNT, source: "gdrive", objectId })
    setAccountStatus(bench.db, ACCOUNT, "connected")
    for (const [id, objects] of [
      ["answer-twice", [ofTheAccount("note-0"), ofTheAccount("note-1")]],
      ["answer-once", [ofTheAccount("note-0")]],
      ["answer-erased", [ofTheAccount("note-0")]]
    ] as const) {
      insertAnswer(bench.db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "Which note?", promptVersion: "p" })
      finishAnswer(bench.db, id, {
        state: "cited",
        reason: null,
        text: "Note 0 is on herons [E1]",
        timings,
        citations: [],
        objects: [...objects]
      })
    }
    bench.db.run("UPDATE answer SET text = NULL WHERE id = 'answer-erased'")
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    const named: string[] = []
    const note = (answerId: string): void => void named.push(answerId)

    const taken = [
      deleteAccountRows(bench.db, ACCOUNT, "chunk", { rows: 50 }, note),
      deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 3 }, note),
      deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 }, note)
    ]

    expect(taken.slice(1)).toEqual([3, 1])
    expect([...named].sort()).toEqual(["answer-once", "answer-twice"])
    expect(bench.db.all("SELECT id FROM answer WHERE text IS NOT NULL")).toEqual([])
  })
})

describe("deleteAccount", () => {
  test("deletes the account's own row and nothing else, once what was read through it is gone, and says whether there was one", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    markStreamOk(db, { accountId: OTHER_ACCOUNT, stream: "tracker" }, { windowEnd: at(1), at: at(1) })

    expect(deleteAccount(db, ACCOUNT)).toBe(true)
    expect(deleteAccount(db, "acct-nobody")).toBe(false)

    expect(readAccount(db, ACCOUNT)).toBeUndefined()
    expect(readAccount(db, OTHER_ACCOUNT)).toMatchObject({ id: OTHER_ACCOUNT })
    expect(listStreams(db, OTHER_ACCOUNT)).toHaveLength(1)
  })

  test("refuses an account whose events are still in the log, which refers to it", () => {
    const bench = openBench()
    append(bench, [message("m1")])

    expect(() => deleteAccount(bench.db, ACCOUNT)).toThrow(/FOREIGN KEY constraint failed/)

    expect(readAccount(bench.db, ACCOUNT)).toMatchObject({ id: ACCOUNT })
  })
})

describe("listStreams", () => {
  test("gives an account's streams by name, each with its cursor and how its last runs went, and no other account's", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    saveCursor(db, { accountId: ACCOUNT, stream: "tracker" }, { cursor: { page: 3 }, windowEnd: at(1), at: at(1) })
    markStreamOk(db, { accountId: ACCOUNT, stream: "tracker" }, { windowEnd: at(2), at: at(2) })
    markStreamError(db, { accountId: ACCOUNT, stream: "chat" }, { error: "ECONNRESET", at: at(3) })
    markStreamOk(db, { accountId: OTHER_ACCOUNT, stream: "elsewhere" }, { windowEnd: at(4), at: at(4) })

    expect(listStreams(db, ACCOUNT)).toEqual([
      { stream: "chat", cursor: null, windowEnd: null, lastOkAt: null, lastError: "ECONNRESET", updatedAt: at(3) },
      { stream: "tracker", cursor: { page: 3 }, windowEnd: at(2), lastOkAt: at(2), lastError: null, updatedAt: at(2) }
    ])
    expect(listStreams(db, "acct-unknown")).toEqual([])
  })
})

describe("listFailures", () => {
  test("gives the items a stream is failing with, a page at a time in the order of source, kind and id, and no other stream's", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const failed = (source: string, kind: string, objectId: string, stream = "chat", accountId = ACCOUNT): void =>
      saveFailure(db, { accountId, stream, source, kind, objectId }, { reason: "unreadable_item", attempts: 1, at: at(0), nextAt: null })
    failed("slack", "message", "m2")
    failed("slack", "message", "m1")
    failed("slack", "comment", "m9")
    failed("fixture", "unknown", "7")
    failed("slack", "message", "m3", "tracker")
    failed("slack", "message", "m4", "chat", OTHER_ACCOUNT)
    const page = (after?: { source: string; kind: string; objectId: string }, limit = 2) =>
      listFailures(db, { accountId: ACCOUNT, stream: "chat" }, { after, limit })
    const item = (source: string, kind: string, objectId: string) => ({ source, kind, objectId })

    const first = page()
    const second = page(first.at(-1))

    expect(first).toEqual([item("fixture", "unknown", "7"), item("slack", "comment", "m9")])
    expect(second).toEqual([item("slack", "message", "m1"), item("slack", "message", "m2")])
    expect(page(second.at(-1))).toEqual([])
    expect(page(undefined, 50)).toEqual([...first, ...second])
    expect(listFailures(db, { accountId: ACCOUNT, stream: "nowhere" }, { limit: 50 })).toEqual([])
  })
})

describe("countAccountRows", () => {
  test("counts an account's own events, chunks and failed items, whatever the other accounts hold", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    const edited = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
    append(bench, [message("m1"), edited, document("doc-1", { text: "# One\n\nFirst.\n\n# Two\n\nSecond.\n" })], {
      failures: [{ source: "slack", kind: "message", objectId: "m9", reason: "http_500" }]
    })
    append(bench, [message("m1"), document("doc-1")], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)

    expect(countAccountRows(bench.db, ACCOUNT)).toEqual({ events: 3, chunks: 3, failures: 1 })
    expect(countAccountRows(bench.db, OTHER_ACCOUNT)).toEqual({ events: 2, chunks: 2, failures: 0 })
    expect(countAccountRows(bench.db, "acct-unknown")).toEqual({ events: 0, chunks: 0, failures: 0 })
  })
})
