import { describe, expect, test } from "vitest"
import {
  countAccountRows,
  insertAccount,
  listAccounts,
  listStreams,
  markStreamError,
  markStreamOk,
  saveCursor
} from "../../src/store/index"
import { ACCOUNT, append, at, connect, deriveQueued, document, message, openBench, OTHER_ACCOUNT } from "../ingest/support"

describe("listAccounts", () => {
  test("gives every account with what it was connected with, oldest first and by id among those of one moment", () => {
    const { db } = openBench()
    insertAccount(db, { id: "acct-b", source: "linear", label: "Later", config: { teams: ["ENG"] }, status: "paused", createdAt: at(5) })
    insertAccount(db, { id: "acct-a", source: "github", label: "Later too", config: null, status: "disconnected", createdAt: at(5) })
    insertAccount(db, { id: "acct-z", source: "slack", label: "Earliest", config: {}, status: "error", createdAt: at(-5) })

    expect(listAccounts(db)).toEqual([
      { id: "acct-z", source: "slack", label: "Earliest", config: {}, status: "error", createdAt: at(-5) },
      { id: ACCOUNT, source: "fixture", label: "A made-up workspace", config: {}, status: "connected", createdAt: at(0) },
      { id: "acct-a", source: "github", label: "Later too", config: null, status: "disconnected", createdAt: at(5) },
      { id: "acct-b", source: "linear", label: "Later", config: { teams: ["ENG"] }, status: "paused", createdAt: at(5) }
    ])
  })

  test("gives none for a store with no account", () => {
    const { db } = openBench()
    db.run("DELETE FROM source_account")

    expect(listAccounts(db)).toEqual([])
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
