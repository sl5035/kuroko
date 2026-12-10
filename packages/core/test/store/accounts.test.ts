import { describe, expect, test } from "vitest"
import {
  countAccountRows,
  deleteAccount,
  deleteAccountRows,
  dueFailures,
  finishAnswer,
  giveUpFailures,
  insertAccount,
  insertAnswer,
  insertManagedAccount,
  isBeingRemoved,
  listAccounts,
  listFailures,
  listRemovals,
  listStreams,
  markStreamError,
  markStreamOk,
  nextFailureAt,
  OTHER_IDENTITY,
  readAccount,
  readAccountState,
  readAnswer,
  readFailure,
  readStream,
  restartStream,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  saveCursor,
  saveFailure,
  saveLimit,
  setAccountPaused,
  setAccountStatus,
  setAsideCounts,
  type AccountIdentity,
  type AccountState,
  type AccountTable,
  type CheckAnswer,
  type Db,
  type FailedItem,
  type SourceAccount,
  type StreamRef
} from "../../src/store/index"
import {
  ACCOUNT,
  afterMs,
  append,
  assertIndexInStep,
  at,
  connect,
  deriveQueued,
  document,
  message,
  MINUTE,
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
  const TABLES: AccountTable[] = [
    "chunk",
    "object_head",
    "source_event",
    "sweep",
    "sweep_item",
    "sync_failure",
    "sync_limit",
    "sync_stream"
  ]

  /** How many rows each of the tables holds for an account. */
  function held({ db }: Bench, accountId: string): number[] {
    return TABLES.map(
      (table) => db.get<{ held: number }>(`SELECT count(*) AS held FROM ${table} WHERE account_id = ?`, accountId)?.held ?? -1
    )
  }

  /**
   * A bench whose two accounts each hold six short notes, their chunks, a cursor, two failures, two limits, and two sweeps with
   * three ids gathered, the first marked for removal.
   */
  async function twoAccounts(): Promise<Bench> {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    for (const accountId of [ACCOUNT, OTHER_ACCOUNT]) {
      const notes = Array.from({ length: 6 }, (_, n) => document(`note-${n}`, { text: `Note ${n} on herons.` }))
      const failures = ["m8", "m9"].map((objectId) => ({ source: "slack", kind: "message", objectId, reason: "unreadable_item" }))
      append(bench, notes, { accountId, cursor: "page-2", failures })
      for (const resource of ["core", "search"]) saveLimit(bench.db, { accountId, resource, until: at(60), at: at(0) })
      for (const stream of ["team-a", "team-b"]) {
        const sweep = "INSERT INTO sweep (account_id, stream, phase, due_at, updated_at) VALUES (?, ?, 'idle', ?, ?)"
        bench.db.run(sweep, accountId, stream, at(0), at(0))
      }
      for (const objectId of ["issue-1", "issue-2", "issue-3"]) {
        bench.db.run("INSERT INTO sweep_item (account_id, stream, object_id, found) VALUES (?, 'team-a', ?, 'listed')", accountId, objectId)
      }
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
    expect(held(bench, OTHER_ACCOUNT)).toEqual([6, 6, 6, 2, 3, 2, 2, 1])
  })

  test("takes the notes of which objects answers were cut from, and with each what its answer said: another account's answer keeps it", async () => {
    const bench = await twoAccounts()
    const text = "Note 0 is on herons [E1]"
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
    setAccountStatus(bench.db, ACCOUNT, "connected")
    for (const [id, accountId] of [
      ["answer-1", ACCOUNT],
      ["answer-2", ACCOUNT],
      ["answer-3", OTHER_ACCOUNT]
    ] as const) {
      insertAnswer(bench.db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "Which note?", promptVersion: "p" })
      const objects = [{ accountId, source: "gdrive", objectId: "note-0" }]
      finishAnswer(bench.db, id, { state: "cited", reason: null, text, lines: null, checkVersion: null, timings, citations: [], objects })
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

  test("takes what the checks of an answer's lines came to with what it said, and leaves the version they were checked under", async () => {
    const bench = await twoAccounts()
    const lines = [{ n: 1, kind: "headline", state: "confirmed", reason: "supported" }] as const
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
    const checked = {
      state: "cited",
      reason: null,
      text: "Note 0 is on herons [E1]",
      lines,
      checkVersion: "made-up-check-1",
      timings
    } as const
    setAccountStatus(bench.db, ACCOUNT, "connected")
    for (const [id, accountId] of [
      ["answer-1", ACCOUNT],
      ["answer-2", OTHER_ACCOUNT]
    ] as const) {
      insertAnswer(bench.db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "Which note?", promptVersion: "p" })
      finishAnswer(bench.db, id, { ...checked, citations: [], objects: [{ accountId, source: "gdrive", objectId: "note-0" }] })
    }
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    const held = (): unknown[] => bench.db.all("SELECT id, text, lines_json, check_version FROM answer ORDER BY id")
    const before = held()

    deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 })

    const kept = { id: "answer-2", text: checked.text, lines_json: JSON.stringify(lines), check_version: "made-up-check-1" }
    expect(before).toEqual([{ ...kept, id: "answer-1" }, kept])
    expect(held()).toEqual([{ id: "answer-1", text: null, lines_json: null, check_version: "made-up-check-1" }, kept])
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ text: null, lines: null, checkVersion: "made-up-check-1" })
  })

  test("takes the steps of an answer's deeper search with what it said, and names an answer that held only those steps: another account's answer keeps its own", async () => {
    const bench = await twoAccounts()
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
    const trail = [{ round: 1, tool: "search", say: "heron notes", found: 2 }] as const
    const lines = [{ n: 1, kind: "headline", state: "confirmed", reason: "supported" }] as const
    const said = { state: "cited", reason: null, text: "Note 0 is on herons [E1]", lines, checkVersion: "made-up-check-1" } as const
    const searched = { state: "not_recorded", reason: "model_said_so", text: null, lines: null, checkVersion: null } as const
    setAccountStatus(bench.db, ACCOUNT, "connected")
    for (const [id, accountId, end] of [
      ["answer-said", ACCOUNT, said],
      ["answer-searched", ACCOUNT, searched],
      ["answer-elsewhere", OTHER_ACCOUNT, searched]
    ] as const) {
      insertAnswer(bench.db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "Which note?", promptVersion: "p" })
      finishAnswer(bench.db, id, { ...end, timings, citations: [], objects: [{ accountId, source: "gdrive", objectId: "note-0" }], trail })
    }
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    const named: string[] = []

    const taken = deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 }, (answerId) => void named.push(answerId))

    expect([taken, [...named].sort()]).toEqual([2, ["answer-said", "answer-searched"]])
    expect(bench.db.all("SELECT id, text, lines_json, trail_json, check_version FROM answer ORDER BY id")).toEqual([
      { id: "answer-elsewhere", text: null, lines_json: null, trail_json: JSON.stringify(trail), check_version: null },
      { id: "answer-said", text: null, lines_json: null, trail_json: null, check_version: "made-up-check-1" },
      { id: "answer-searched", text: null, lines_json: null, trail_json: null, check_version: null }
    ])
    expect(readAnswer(bench.db, "answer-searched")).toMatchObject({ state: "not_recorded", text: null, trail: null })
  })

  test("leaves an answer whose every line was taken away what the checks came to: it stored no text, and names no object of the account to lose that with", async () => {
    const bench = await twoAccounts()
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
    const objects = [{ accountId: ACCOUNT, source: "gdrive", objectId: "note-0" }]
    const ended = { checkVersion: "made-up-check-1", timings, citations: [], objects }
    const shown = [{ n: 1, kind: "headline", state: "confirmed", reason: "supported" }] as const
    const withdrawn = [{ n: 1, kind: "headline", state: "withdrawn", reason: "contradicted" }] as const
    setAccountStatus(bench.db, ACCOUNT, "connected")
    for (const id of ["answer-shown", "answer-withdrawn"]) {
      insertAnswer(bench.db, { id, meetingId: null, askedAt: at(0), trigger: "typed", question: "Which note?", promptVersion: "p" })
    }
    // The first answer is the contrast: it was sent the same note, stored a line, and loses it.
    finishAnswer(bench.db, "answer-shown", { ...ended, state: "cited", reason: null, text: "Note 0 is on herons [E1]", lines: shown })
    finishAnswer(bench.db, "answer-withdrawn", { ...ended, state: "not_recorded", reason: "unsupported", text: null, lines: withdrawn })
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    const named: string[] = []

    const taken = deleteAccountRows(bench.db, ACCOUNT, "answer_object", { rows: 50 }, (answerId) => void named.push(answerId))

    expect([taken, named]).toEqual([1, ["answer-shown"]])
    expect(bench.db.all("SELECT id, text, lines_json, check_version FROM answer ORDER BY id")).toEqual([
      { id: "answer-shown", text: null, lines_json: null, check_version: "made-up-check-1" },
      { id: "answer-withdrawn", text: null, lines_json: JSON.stringify(withdrawn), check_version: "made-up-check-1" }
    ])
    expect(readAnswer(bench.db, "answer-withdrawn")).toMatchObject({ state: "not_recorded", text: null, lines: withdrawn })
  })

  test("names each answer that lost what it said with those notes, once: not one that had nothing left to lose, and none with another table's rows", async () => {
    const bench = await twoAccounts()
    const timings = { retrievalMs: 1, firstTextMs: 1, firstLineMs: 1, firstConfirmedMs: null, totalMs: 1 }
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
        lines: null,
        checkVersion: null,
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

describe("restartStream", () => {
  function streams(db: Db): unknown[] {
    return db.all(
      `SELECT account_id AS accountId, stream, cursor_json AS cursorJson, window_end AS windowEnd, last_ok_at AS lastOkAt,
         last_error AS lastError, reconcile, updated_at AS updatedAt
       FROM sync_stream ORDER BY account_id, stream`
    )
  }

  test("clears the cursor and marks the stream, keeps how far it was read, and touches no other stream and no stream that has no row", () => {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    const tracker = { accountId: ACCOUNT, stream: "tracker" }
    saveCursor(db, tracker, { cursor: { page: 3 }, windowEnd: at(1), at: at(1) })
    markStreamOk(db, tracker, { windowEnd: at(2), at: at(2) })
    markStreamError(db, tracker, { error: "rate_limited", at: at(3) })
    saveCursor(db, { accountId: ACCOUNT, stream: "chat" }, { cursor: { page: 5 }, windowEnd: at(1), at: at(1) })
    saveCursor(db, { accountId: OTHER_ACCOUNT, stream: "tracker" }, { cursor: { page: 7 }, windowEnd: at(1), at: at(1) })
    const read = { windowEnd: at(1), lastOkAt: null, lastError: null, reconcile: 0, updatedAt: at(1) }
    const others = [
      { accountId: OTHER_ACCOUNT, stream: "tracker", cursorJson: '{"page":7}', ...read },
      { accountId: ACCOUNT, stream: "chat", cursorJson: '{"page":5}', ...read }
    ]
    const asRead = { accountId: ACCOUNT, stream: "tracker", windowEnd: at(2), lastOkAt: at(2), lastError: "rate_limited" }
    const before = streams(db)

    restartStream(db, tracker, at(9))
    restartStream(db, { accountId: ACCOUNT, stream: "never-read" }, at(9))

    expect(before).toEqual([...others, { ...asRead, cursorJson: '{"page":3}', reconcile: 0, updatedAt: at(3) }])
    expect(streams(db)).toEqual([...others, { ...asRead, cursorJson: null, reconcile: 1, updatedAt: at(9) }])
    expect(readStream(db, tracker)).toMatchObject({ cursor: null, windowEnd: at(2), lastOkAt: at(2) })
  })

  test("stays marked when the read that follows stores its cursor, and clears that cursor at the next restart", () => {
    const { db } = openBench()
    const tracker = { accountId: ACCOUNT, stream: "tracker" }
    const marked = { ...tracker, windowEnd: at(3), lastOkAt: null, lastError: null, reconcile: 1 }
    saveCursor(db, tracker, { cursor: { page: 3 }, windowEnd: at(1), at: at(1) })
    restartStream(db, tracker, at(2))
    saveCursor(db, tracker, { cursor: { page: 1 }, windowEnd: at(3), at: at(3) })
    const readOn = streams(db)

    restartStream(db, tracker, at(4))

    expect(readOn).toEqual([{ ...marked, cursorJson: '{"page":1}', updatedAt: at(3) }])
    expect(streams(db)).toEqual([{ ...marked, cursorJson: null, updatedAt: at(4) }])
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

describe("what is set aside to be read again by id", () => {
  const ISSUES: StreamRef = { accountId: ACCOUNT, stream: "issues" }
  // Beside ISSUES: other streams of the same account, and the same stream of the other account.
  const PULLS: StreamRef = { accountId: ACCOUNT, stream: "pulls" }
  const DOCS: StreamRef = { accountId: ACCOUNT, stream: "docs" }
  const ELSEWHERE: StreamRef = { accountId: OTHER_ACCOUNT, stream: "issues" }
  // What a read by id may ask the tracker for here: its issues and its pull requests.
  const ASKED = { source: "github", kinds: ["issue", "pull_request"] }

  function item(objectId: string, kind = "issue", source = "github"): FailedItem {
    return { source, kind, objectId }
  }

  /** A store with two accounts, in which each item fails in its stream and is set aside until its time, or given up where it has none. */
  function failing(items: [ref: StreamRef, failed: FailedItem, nextAt: string | null, attempts?: number][]): Db {
    const { db } = openBench()
    connect(db, OTHER_ACCOUNT)
    for (const [ref, failed, nextAt, attempts = 2] of items) {
      saveFailure(db, { ...ref, ...failed }, { reason: "unreadable_item", attempts, at: at(0), nextAt })
    }
    return db
  }

  test("dueFailures gives the items whose time has come, the longest due first, and no more than it may", () => {
    const now = at(30)
    // 2 and 3 are due at one time, and the store's own order puts the issue 3 before the pull request 2: their ids decide.
    const db = failing([
      [ISSUES, item("0"), afterMs(30 * MINUTE + 1)],
      [ISSUES, item("1"), now],
      [ISSUES, item("3"), at(10)],
      [ISSUES, item("4"), at(20)],
      [ISSUES, item("9"), null],
      [ISSUES, item("2", "pull_request"), at(10)]
    ])
    const due = (limit: number): FailedItem[] => dueFailures(db, ISSUES, { ...ASKED, now, limit })

    expect(due(3)).toEqual([item("2", "pull_request"), item("3"), item("4")])
    expect(due(50)).toEqual([item("2", "pull_request"), item("3"), item("4"), item("1")])
  })

  test("dueFailures gives what is due of the source and the kinds asked for alone, in the stream it is given", () => {
    const db = failing([
      [ISSUES, item("1"), at(10)],
      [ISSUES, item("2", "issue", "linear"), at(10)],
      [ISSUES, item("3", "unknown"), at(10)],
      [ISSUES, item("4", "comment"), at(10)],
      [PULLS, item("5"), at(10)],
      [ELSEWHERE, item("6"), at(10)]
    ])
    const due = (kinds: readonly string[]): FailedItem[] => dueFailures(db, ISSUES, { ...ASKED, kinds, now: at(30), limit: 50 })

    expect(due(ASKED.kinds)).toEqual([item("1")])
    expect(due([])).toEqual([])
  })

  test("nextFailureAt is the earliest time planned in the stream, among what can be asked for", () => {
    const db = failing([
      [ISSUES, item("1"), at(40)],
      [ISSUES, item("2", "pull_request"), at(30)],
      [ISSUES, item("3"), null],
      // Each earlier than both, and none an item of ISSUES that can be asked for.
      [ISSUES, item("4", "issue", "linear"), at(10)],
      [ISSUES, item("5", "unknown"), at(10)],
      [PULLS, item("6"), at(10)],
      [ELSEWHERE, item("7"), at(10)]
    ])

    expect(nextFailureAt(db, ISSUES, ASKED)).toBe(at(30))
    expect(nextFailureAt(db, PULLS, ASKED)).toBe(at(10))
  })

  test("nextFailureAt is undefined where no item that can be asked for has a time, and for no kinds", () => {
    const db = failing([
      [DOCS, item("1"), null],
      [DOCS, item("2", "unknown"), at(10)],
      [ISSUES, item("3"), at(10)]
    ])

    expect(nextFailureAt(db, DOCS, ASKED)).toBeUndefined()
    expect(nextFailureAt(db, ISSUES, { ...ASKED, kinds: [] })).toBeUndefined()
    expect(nextFailureAt(db, { accountId: ACCOUNT, stream: "nowhere" }, ASKED)).toBeUndefined()
  })

  test("giveUpFailures plans no further try for what can never be asked for, and says how many there were", () => {
    const items: [StreamRef, FailedItem, string | null, number][] = [
      [ISSUES, item("1", "issue", "linear"), at(10), 2],
      [ISSUES, item("2", "unknown"), at(20), 3],
      [ISSUES, item("3"), at(30), 2],
      [ISSUES, item("4", "unknown"), null, 5],
      [PULLS, item("5", "unknown"), at(10), 2],
      [ELSEWHERE, item("6", "unknown"), at(10), 2]
    ]
    const db = failing(items)

    const given = [giveUpFailures(db, ISSUES, ASKED), giveUpFailures(db, ISSUES, ASKED)]

    expect(given).toEqual([2, 0])
    expect(items.map(([ref, failed]) => readFailure(db, { ...ref, ...failed }))).toEqual([
      { attempts: 2, nextAt: null },
      { attempts: 3, nextAt: null },
      { attempts: 2, nextAt: at(30) },
      { attempts: 5, nextAt: null },
      { attempts: 2, nextAt: at(10) },
      { attempts: 2, nextAt: at(10) }
    ])
    // The two stay among the stream's failures, and are no longer counted as set aside to be read again.
    expect(listFailures(db, ISSUES, { limit: 50 })).toHaveLength(4)
    expect(setAsideCounts(db, ACCOUNT)).toEqual(
      new Map([
        ["issues", 1],
        ["pulls", 1]
      ])
    )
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

describe("how an account stands", () => {
  const OWN = "acct-own"
  const NOTHING_CHOSEN = { containers: [], since: null, options: {} }
  const OWN_ACCOUNT: SourceAccount = {
    id: OWN,
    source: "linear",
    label: "The tracker",
    config: NOTHING_CHOSEN,
    status: "connected",
    createdAt: at(1)
  }
  const AS_CONNECTED: AccountState = { managed: true, configured: false, streams: [], identity: null, check: null }
  const MAYA: AccountIdentity = { ref: "linear:user:u-maya", name: "Maya Okafor" }
  const THEO: AccountIdentity = { ref: "linear:user:u-theo", name: "Theo Brandt" }
  const PASSED: CheckAnswer = {
    problem: null,
    missing: [],
    containers: [{ id: "team-eng", name: "Engineering", visibility: "private" }],
    expiresAt: null
  }
  const REFUSED: CheckAnswer = { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
  // Each of the three that write how an account stands, storing what no account of these tests holds before the call.
  const WRITERS: [name: string, write: (db: Db, id: string) => boolean][] = [
    ["saveAccountConfig", (db, id) => saveAccountConfig(db, id, { containers: ["team-ops"], since: null, options: {} }, ["cycles"])],
    ["saveCheckAnswer", (db, id) => saveCheckAnswer(db, id, { at: at(9), answer: REFUSED, identity: THEO })],
    ["saveCheckError", (db, id) => saveCheckError(db, id, { error: "unavailable", at: at(9) })]
  ]

  /** The database of a bench that holds, beside the account every bench has, one the core connected itself. */
  function withOwnAccount(): Db {
    const { db } = openBench()
    insertManagedAccount(db, OWN_ACCOUNT)
    return db
  }

  test("an account the core connects is stored as any account is, and marked as the core's own", () => {
    const db = withOwnAccount()
    insertAccount(db, { ...OWN_ACCOUNT, id: "acct-twin" })
    const stored = (id: string) => db.get<Record<string, unknown>>("SELECT * FROM source_account WHERE id = ?", id)

    expect(readAccount(db, OWN)).toEqual(OWN_ACCOUNT)
    expect(stored(OWN)).toEqual({ ...stored("acct-twin"), id: OWN, managed: 1 })
    expect(readAccountState(db, OWN)).toEqual(AS_CONNECTED)
  })

  // An account that is stored and not marked would be listed for good: no method changes or removes one the core does not run.
  test("stores nothing of an account it could not mark as the core's own", () => {
    const { db } = openBench()
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    expect(() => insertManagedAccount(db, OWN_ACCOUNT)).toThrow("refused by the test")

    expect(readAccount(db, OWN)).toBeUndefined()
    expect(listAccounts(db).map(({ id }) => id)).toEqual([ACCOUNT])
  })

  test("an account stored any other way is not the core's, and one that is not there has no state", () => {
    const db = withOwnAccount()
    insertAccount(db, { ...OWN_ACCOUNT, id: "acct-later" })

    // The one stored before the core connected its own, and the one stored after.
    expect([ACCOUNT, "acct-later"].map((id) => readAccountState(db, id))).toEqual([
      { ...AS_CONNECTED, managed: false },
      { ...AS_CONNECTED, managed: false }
    ])
    expect(readAccountState(db, "acct-nobody")).toBeUndefined()
  })

  test("saveAccountConfig stores what the account reads with its streams, in their order, and that it was chosen", () => {
    const db = withOwnAccount()
    const config = { containers: ["team-ops", "team-eng"], since: at(-60), options: {} }
    saveCheckAnswer(db, OWN, { at: at(2), answer: PASSED, identity: MAYA })
    const checked = readAccountState(db, OWN)

    const stored = saveAccountConfig(db, OWN, config, ["issues", "comments"])
    const chosen = {
      account: readAccount(db, OWN),
      state: readAccountState(db, OWN),
      ...db.get<{ streamsJson: string | null }>("SELECT streams_json AS streamsJson FROM source_account WHERE id = ?", OWN)
    }
    const storedNone = saveAccountConfig(db, OWN, NOTHING_CHOSEN, [])

    expect([stored, storedNone]).toEqual([true, true])
    expect(checked).toEqual({ ...AS_CONNECTED, identity: MAYA, check: { at: at(2), error: null, answer: PASSED } })
    expect(chosen).toEqual({
      account: { ...OWN_ACCOUNT, config },
      state: { ...checked, configured: true, streams: ["issues", "comments"] },
      streamsJson: '["issues","comments"]'
    })
    expect(readAccount(db, OWN)).toEqual(OWN_ACCOUNT)
    expect(readAccountState(db, OWN)).toEqual({ ...checked, configured: true, streams: [] })
  })

  test("saveCheckAnswer stores the answer whole and clears the error of an earlier try", () => {
    const db = withOwnAccount()
    const lacking: CheckAnswer = {
      problem: "forbidden",
      missing: ["issues:read", "comments:read"],
      containers: [
        { id: "team-eng", name: "Engineering", visibility: "public" },
        { id: "team-ops", name: "Operations", visibility: "private" },
        { id: "dm-maya", name: "Notes to self", visibility: "dm" }
      ],
      expiresAt: at(60)
    }
    saveCheckError(db, OWN, { error: "unavailable", at: at(2) })

    const stored = saveCheckAnswer(db, OWN, { at: at(3), answer: lacking, identity: null })
    const first = readAccountState(db, OWN)
    const storedNext = saveCheckAnswer(db, OWN, { at: at(4), answer: PASSED, identity: null })

    expect([stored, storedNext]).toEqual([true, true])
    expect(first).toEqual({ ...AS_CONNECTED, check: { at: at(3), error: null, answer: lacking } })
    // The next answer takes the place of the whole of the one before: nothing of that one shows where this one says nothing.
    expect(readAccountState(db, OWN)).toEqual({ ...AS_CONNECTED, check: { at: at(4), error: null, answer: PASSED } })
  })

  test("keeps the first identity a check names", () => {
    const db = withOwnAccount()
    const renamed: AccountIdentity = { ...MAYA, name: "Maya Okafor-Brandt" }
    // Who the account acts as once a check that named this identity, or nobody, has been stored.
    const after = (identity: AccountIdentity | null): AccountIdentity | null | undefined => {
      saveCheckAnswer(db, OWN, { at: at(2), answer: PASSED, identity })
      return readAccountState(db, OWN)?.identity
    }

    // Nobody; the first; another, who is not taken; the first under a new name, which is; the other again; and nobody.
    expect([null, MAYA, THEO, renamed, THEO, null].map(after)).toEqual([null, MAYA, MAYA, renamed, renamed, renamed])
  })

  test("saveCheckError stores the code and the time and keeps what the source last answered", () => {
    const db = withOwnAccount()
    saveCheckAnswer(db, OWN, { at: at(2), answer: PASSED, identity: MAYA })
    saveCheckAnswer(db, OWN, { at: at(3), answer: REFUSED, identity: null })

    const stored = saveCheckError(db, OWN, { error: "rate_limited", at: at(4) })

    expect(stored).toBe(true)
    expect(readAccountState(db, OWN)).toEqual({
      ...AS_CONNECTED,
      identity: MAYA,
      check: { at: at(4), error: "rate_limited", answer: REFUSED }
    })
  })

  test("a check that could not be made before any was answered reads as { at, error, answer: null }", () => {
    const db = withOwnAccount()

    saveCheckError(db, OWN, { error: "unavailable", at: at(2) })

    expect(readAccountState(db, OWN)).toEqual({ ...AS_CONNECTED, check: { at: at(2), error: "unavailable", answer: null } })
  })

  // A credential that acts as somebody else is not read with: a check that met no network must not put it back to reading.
  test("a check that could not be made leaves a credential recorded as acting as somebody else so recorded, and moves the time", () => {
    const db = withOwnAccount()
    saveCheckAnswer(db, OWN, { at: afterMs(0), answer: PASSED, identity: MAYA })
    saveCheckError(db, OWN, { error: OTHER_IDENTITY, at: afterMs(1) })

    const stored = saveCheckError(db, OWN, { error: "unavailable", at: afterMs(2) })
    const later = readAccountState(db, OWN)
    const storedAgain = [
      saveCheckError(db, OWN, { error: OTHER_IDENTITY, at: afterMs(3) }),
      saveCheckError(db, OWN, { error: "rate_limited", at: afterMs(4) })
    ]

    expect(OTHER_IDENTITY).toBe("other_identity")
    expect([stored, ...storedAgain]).toEqual([true, true, true])
    expect(later).toEqual({ ...AS_CONNECTED, identity: MAYA, check: { at: afterMs(2), error: "other_identity", answer: PASSED } })
    expect(readAccountState(db, OWN)?.check).toEqual({ at: afterMs(4), error: "other_identity", answer: PASSED })
  })

  test("an answer of the source ends the record of acting as somebody else: a check that fails after it is stored as any other", () => {
    const db = withOwnAccount()
    saveCheckAnswer(db, OWN, { at: at(2), answer: PASSED, identity: MAYA })
    saveCheckError(db, OWN, { error: OTHER_IDENTITY, at: at(3) })

    saveCheckAnswer(db, OWN, { at: at(4), answer: REFUSED, identity: null })
    const answered = readAccountState(db, OWN)?.check
    saveCheckError(db, OWN, { error: "unavailable", at: at(5) })

    expect(answered).toEqual({ at: at(4), error: null, answer: REFUSED })
    expect(readAccountState(db, OWN)?.check).toEqual({ at: at(5), error: "unavailable", answer: REFUSED })
  })

  test("every other code of a check that could not be made gives way to the next, and to that of acting as somebody else", () => {
    const db = withOwnAccount()
    // The code the account holds once a check that could not be made for this reason has been stored.
    const after = (error: string): string | null | undefined => {
      saveCheckError(db, OWN, { error, at: at(2) })
      return readAccountState(db, OWN)?.check?.error
    }

    expect(["unavailable", "rate_limited", "invalid_result", OTHER_IDENTITY].map(after)).toEqual([
      "unavailable",
      "rate_limited",
      "invalid_result",
      "other_identity"
    ])
  })

  test("setAccountPaused has an account rest and be read again, and writes nothing for one that is on its way out or not there", () => {
    const db = withOwnAccount()
    saveAccountConfig(db, OWN, { containers: ["team-eng"], since: null, options: {} }, ["issues"])
    const status = (id = OWN) => readAccount(db, id)?.status
    const others = (): unknown[] => db.all("SELECT * FROM source_account WHERE id <> ? ORDER BY id", OWN)
    const before = others()

    const rested = [setAccountPaused(db, OWN, true), status()]
    const restedAgain = [setAccountPaused(db, OWN, true), status()]
    const read = [setAccountPaused(db, OWN, false), status()]
    const whole = db.get("SELECT * FROM source_account WHERE id = ?", OWN)
    setAccountStatus(db, OWN, "disconnected")
    const goingOut = [setAccountPaused(db, OWN, true), status(), setAccountPaused(db, OWN, false), status()]

    expect([rested, restedAgain, read]).toEqual([
      [true, "paused"],
      [true, "paused"],
      [true, "connected"]
    ])
    // The status alone moved: what the account reads, and that it was chosen, are what they were.
    expect(whole).toMatchObject({ status: "connected", configured: 1, streams_json: '["issues"]', managed: 1 })
    // An account whose removal was asked for is never brought back, whichever way it is asked.
    expect(goingOut).toEqual([false, "disconnected", false, "disconnected"])
    expect([setAccountPaused(db, "acct-nobody", true), setAccountPaused(db, "acct-nobody", false)]).toEqual([false, false])
    expect([status("acct-nobody"), others()]).toEqual([undefined, before])
  })

  test("setAccountPaused takes an account that is marked as failing to rest, and reads it again as a connected one", () => {
    const db = withOwnAccount()
    setAccountStatus(db, OWN, "error")

    const rested = [setAccountPaused(db, OWN, true), readAccount(db, OWN)?.status]
    setAccountStatus(db, OWN, "error")

    expect(rested).toEqual([true, "paused"])
    expect([setAccountPaused(db, OWN, false), readAccount(db, OWN)?.status]).toEqual([true, "connected"])
  })

  test.each(WRITERS)("%s stores nothing for an account whose removal was asked for, nor for one that is not there", (_name, write) => {
    const db = withOwnAccount()
    saveAccountConfig(db, OWN, { containers: ["team-eng"], since: at(-60), options: {} }, ["issues", "comments"])
    saveCheckAnswer(db, OWN, { at: at(2), answer: PASSED, identity: MAYA })
    setAccountStatus(db, OWN, "disconnected")
    const before = rows(db, "source_account")

    expect([write(db, OWN), write(db, "acct-nobody")]).toEqual([false, false])

    expect(before).toHaveLength(2)
    expect(rows(db, "source_account")).toEqual(before)
  })

  // A pause stops reading and nothing else: an account that rests is still checked and set up.
  test.each(WRITERS)(
    "%s stores for an account that rests or is marked as failing as for one that is read, and for no other",
    (_name, write) => {
      const db = withOwnAccount()
      const others = (): unknown[] => db.all("SELECT * FROM source_account WHERE id <> ? ORDER BY id", OWN)
      const before = others()

      const stored = (["connected", "paused", "error"] as const).map((status) => {
        setAccountStatus(db, OWN, status)
        return write(db, OWN)
      })

      expect(stored).toEqual([true, true, true])
      expect(before).toHaveLength(1)
      expect(others()).toEqual(before)
    }
  )

  test.each([
    ["streams that are not all names", "streams_json", ["issues", 7], /expected string/],
    [
      "a container whose visibility is none of the three",
      "check_json",
      { missing: [], containers: [{ id: "team-eng", name: "Engineering", visibility: "secret" }] },
      /visibility/
    ],
    ["a check's answer with a member too many", "check_json", { missing: [], containers: [], problem: null }, /problem/],
    ["a check's answer that names no container", "check_json", { missing: [] }, /containers/]
  ])("refuses %s, and hands nothing on", (_what, column, held, named) => {
    const db = withOwnAccount()
    db.run(`UPDATE source_account SET ${column} = ? WHERE id = ?`, JSON.stringify(held), OWN)

    expect(() => readAccountState(db, OWN)).toThrow(named)
  })

  test("shows an identity that was stored without a name by its id", () => {
    const db = withOwnAccount()
    db.run("UPDATE source_account SET identity_ref = ? WHERE id = ?", MAYA.ref, OWN)

    expect(readAccountState(db, OWN)?.identity).toEqual({ ref: MAYA.ref, name: MAYA.ref })
  })
})
