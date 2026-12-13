import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { NOTE_JOB } from "../../src/ingest/notes"
import { ProviderError, type LlmRequest } from "../../src/models/types"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { openDatabase, type Db } from "../../src/store/index"
import { ScriptedSource, type TestCore } from "../../src/testing/index"
import { message } from "../ingest/support"
import { ownTestCore } from "../server/support"
import { caughtUp, callsAfter, checkedAccount, clockAtStart, ownConnection, until } from "./support"

const KEY = "made-up-openai-key-0123456789"
const KICKOFF = message("m1", { text: "The rollout starts on Monday." })
const SECRET_TEXT = "The quokka password is under the desk."
// A message in a conversation of two people: never sent to the reading's model.
const PRIVATE = message("d1", { containerId: "D-ravi", containerName: "Ravi", text: SECRET_TEXT }, { visibility: "dm" })
const STATEMENT = { says: "The rollout starts on Monday.", answers: "When does the rollout start?" }

/** A whole core over a chat that holds a message in a channel and one in a conversation of two, with one account of it checked. */
async function coreOverTheChat(secrets: Secrets = memorySecrets()) {
  const chat = new ScriptedSource({ source: "slack" })
  chat.stream("messages").yields([KICKOFF, PRIVATE])
  const testCore = await ownTestCore({
    devMethods: true,
    clock: clockAtStart(),
    secrets,
    connectors: { ...CONNECTORS, fixture: chat.entry }
  })
  await testCore.client.subscribe(["sources.changed"])
  testCore.providers.openai.noteReplyAlways((request) => [
    JSON.stringify({ statements: excerptOf(request).includes("rollout") ? [STATEMENT] : [] })
  ])
  return { testCore, db: ownConnection(testCore), accountId: await checkedAccount(testCore) }
}

/** Catches up, and again once a chat's messages have been quiet for the 10 seconds their cut waits. */
async function cutAndRead(testCore: TestCore, db: Db): Promise<void> {
  await caughtUp(testCore, db)
  testCore.platform.clock.advance(10_000)
  await caughtUp(testCore, db)
}

function excerptOf(request: LlmRequest): string {
  return request.messages.map(({ text }) => text).join("\n")
}

/** How many rows each index's tables of notes' vectors hold, which only a connection with the vector extension can read. */
function noteVectorsHeld({ core, platform }: TestCore): number[] {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  try {
    const tables = db
      .all<{ name: string }>("SELECT name FROM vector_index ORDER BY name")
      .flatMap(({ name }) => [`${name}_notes`, `${name}_notes_full`])
    return tables.map((table) => db.get<{ vectors: number }>(`SELECT count(*) AS vectors FROM ${table}`)?.vectors ?? -1)
  } finally {
    db.close()
  }
}

describe("a core that reads for search what people write in an account it runs", () => {
  test("reads each chunk once as unprompted work named by the chunk, never a direct message, and embeds what it settles", async () => {
    const { testCore, db, accountId } = await coreOverTheChat(memorySecrets({ "openai.apiKey": KEY }))
    const { client, platform, providers } = testCore

    await client.call("sources.configure", { accountId, containers: ["messages"], since: null })
    await cutAndRead(testCore, db)

    const read = db.all<{ id: string }>("SELECT id FROM chunk WHERE visibility <> 'dm' ORDER BY rowid").map(({ id }) => id)
    expect([read.length, db.all("SELECT id FROM chunk WHERE visibility = 'dm'").length]).toEqual([1, 1])
    expect(providers.openai.noteRequests.map(excerptOf)).toEqual([expect.stringContaining("The rollout starts on Monday.")])
    expect(providers.openai.noteRequests.map(excerptOf).filter((text) => text.includes("quokka"))).toEqual([])
    expect(callsAfter(db, 0).filter(({ purposeRef }) => purposeRef === read[0])).toEqual([
      { role: "extract", budget: "unprompted", purposeRef: read[0] }
    ])
    expect((await client.call("health", {})).notes).toEqual({ read: 1, waiting: 0, failing: 0, failure: null, unembedded: 0 })
    expect(db.all("SELECT side, text FROM chunk_note ORDER BY place, side = 'answers'")).toEqual([
      { side: "says", text: STATEMENT.says },
      { side: "answers", text: STATEMENT.answers }
    ])
    expect(noteVectorsHeld(testCore)).toEqual([2, 2])
    platform.logger.assertNoContent([STATEMENT.says, STATEMENT.answers, SECRET_TEXT, "quokka password"])
  })

  test("queues what it is to read while no key serves the role, asks nothing, and reads it once a key is set", async () => {
    const { testCore, db, accountId } = await coreOverTheChat()
    const { client, providers } = testCore
    await client.call("sources.configure", { accountId, containers: ["messages"], since: null })
    await cutAndRead(testCore, db)
    const keyless = { notes: (await client.call("health", {})).notes, asked: providers.openai.noteRequests.length }

    await client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await caughtUp(testCore, db)

    expect(keyless).toEqual({ notes: { read: 0, waiting: 1, failing: 0, failure: null, unembedded: 0 }, asked: 0 })
    expect(providers.openai.noteRequests).toHaveLength(1)
    expect((await client.call("health", {})).notes).toEqual({ read: 1, waiting: 0, failing: 0, failure: null, unembedded: 0 })
  })

  test("keeps a chunk whose request the provider rejects queued, says why, and reads it as soon as the Mac wakes", async () => {
    const { testCore, db, accountId } = await coreOverTheChat(memorySecrets({ "openai.apiKey": KEY }))
    const { client, providers } = testCore
    providers.openai.noteReply([{ fail: new ProviderError("openai", "bad_request", 400) }])
    await client.call("sources.configure", { accountId, containers: ["messages"], since: null })
    await cutAndRead(testCore, db)
    const rejected = { notes: (await client.call("health", {})).notes, asked: providers.openai.noteRequests.length }

    await client.call("system.resumed", {})
    await caughtUp(testCore, db)

    expect(rejected).toEqual({ notes: { read: 0, waiting: 1, failing: 1, failure: "bad_request", unembedded: 0 }, asked: 1 })
    expect(providers.openai.noteRequests).toHaveLength(2)
    expect((await client.call("health", {})).notes).toEqual({ read: 1, waiting: 0, failing: 0, failure: null, unembedded: 0 })
    expect(noteVectorsHeld(testCore)).toEqual([2, 2])
    testCore.platform.logger.assertNoContent([STATEMENT.says, STATEMENT.answers])
  })

  test("holds the reading while a meeting is live, embeds meanwhile, and reads once the meeting ends", async () => {
    const { testCore, db, accountId } = await coreOverTheChat(memorySecrets({ "openai.apiKey": KEY }))
    const { client, platform, providers } = testCore
    // Kept, and with no line: nothing but the meeting's end wakes the queue, which lets the reading go.
    await client.call("session.start", { title: "Quorum check", keep: true, source: "transcript" })
    await client.call("sources.configure", { accountId, containers: ["messages"], since: null })
    // The meeting's rest passes at each turn: twenty seconds, past the ten the chat's cut waits for its quiet.
    for (let turn = 0; turn < 100; turn++) {
      platform.clock.advance(MEETING_REST_MS)
      await client.call("health", {})
    }
    const live = await client.call("health", {})
    const asked = providers.openai.noteRequests.length

    await client.call("session.finish", {})
    await caughtUp(testCore, db)

    expect({ session: live.session, embedded: live.vectors.embedded > 0, notes: live.notes, asked }).toEqual({
      session: "live",
      embedded: true,
      notes: { read: 0, waiting: 1, failing: 0, failure: null, unembedded: 0 },
      asked: 0
    })
    expect(providers.openai.noteRequests).toHaveLength(1)
    expect((await client.call("health", {})).notes).toEqual({ read: 1, waiting: 0, failing: 0, failure: null, unembedded: 0 })
    expect(platform.logger.records.filter(({ scope, event }) => scope === "jobs" && (event === "held" || event === "hold_ended"))).toEqual([
      { level: "info", scope: "jobs", event: "held", fields: { kinds: NOTE_JOB, until: null } },
      { level: "info", scope: "jobs", event: "hold_ended", fields: { kinds: NOTE_JOB } }
    ])
  })

  test("counts in its health only a reading by its instructions now, not one by those it had before", async () => {
    const { testCore, db, accountId } = await coreOverTheChat(memorySecrets({ "openai.apiKey": KEY }))
    const { client } = testCore
    await client.call("sources.configure", { accountId, containers: ["messages"], since: null })
    await cutAndRead(testCore, db)
    const current = (await client.call("health", {})).notes.read

    db.run("UPDATE chunk_reading SET version = 'find-1'")

    expect([current, (await client.call("health", {})).notes.read]).toEqual([1, 0])
  })

  test("takes the readings, the notes and the notes' vectors with the account when it is removed", async () => {
    const { testCore, db, accountId } = await coreOverTheChat(memorySecrets({ "openai.apiKey": KEY }))
    const { client } = testCore
    await client.call("sources.configure", { accountId, containers: ["messages"], since: null })
    await cutAndRead(testCore, db)
    const before = { notes: db.all("SELECT rowid FROM chunk_note").length, vectors: noteVectorsHeld(testCore) }

    await client.call("sources.remove", { accountId })
    await until(testCore, () => db.get("SELECT 1 AS found FROM source_account WHERE id = ?", accountId) === undefined)

    expect(before).toEqual({ notes: 2, vectors: [2, 2] })
    const tables = ["chunk_reading", "chunk_note", "note_queue", "note_embedding", "note_embed_queue"]
    expect(tables.map((table) => db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table}`)?.rows)).toEqual([0, 0, 0, 0, 0])
    expect(noteVectorsHeld(testCore)).toEqual([0, 0])
    expect((await client.call("health", {})).notes).toEqual({ read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 })
  })
})
