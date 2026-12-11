import { describe, expect, onTestFinished, test } from "vitest"
import { entityIdOf } from "../../src/ledger/ids"
import { namesIn } from "../../src/live/questions/names"
import type { LlmRequest } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { meetingCandidates, openDatabase, resolveName, type CandidateRecord, type Db } from "../../src/store/index"
import type { TestCore } from "../../src/testing/index"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

const KEY = "made-up-openai-key-0123456789"
// The sample workspace's own question about the owner, as the other side asks it.
const QUESTION = "Who owns the billing migration now?"
const ASK_OWNER = JSON.stringify({ verdict: "ask", kind: "owner" })
// Of the line's every run of words, the project's title alone is a name the store knows, and it names the project alone.
const NAMED = [
  {
    kind: "entity",
    entityId: entityIdOf({ accountId: "fixture-small", source: "linear", objectId: "project:00000000-0000-4000-8000-000000000301" }),
    type: "project"
  }
]

type Noticing = TestCore & { db: Db }

/**
 * A whole core that has loaded the sample workspace and holds an OpenAI key, with a connection of the test's own to its
 * database. When the test finishes, its log is checked for the question: it may not be in it.
 */
async function noticingCore(): Promise<Noticing> {
  const secrets = memorySecrets({ "openai.apiKey": KEY })
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  const db = openDatabase({ file: testCore.core.paths.dbFile, vecExtensionPath: null, logger: testCore.platform.logger })
  onTestFinished(() => db.close())
  onTestFinished(() => testCore.platform.logger.assertNoContent([QUESTION]))
  return { ...testCore, db }
}

/** Starts a meeting the test's connection feeds, in which the other side asks the question and its turn ends; the session stays live. */
async function theyAsk({ client }: Noticing): Promise<string> {
  const { meetingId } = await client.call("session.start", { source: "transcript" })
  await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_900 })
  await client.call("session.transcriptEvent", { kind: "turnEnd", channel: "system", text: "", startMs: 1_900, endMs: 1_900 })
  return meetingId
}

/** The meeting's one record once what the model replied is taken, asking the core again until it is. */
async function judged({ client, db }: Noticing, meetingId: string): Promise<CandidateRecord> {
  for (;;) {
    const [record] = meetingCandidates(db, meetingId)
    if (record !== undefined && record.outcome !== "pending") return record
    await client.call("health", {})
  }
}

/** What the calls of the classify role were made for, in the order the meter kept them. */
function classifyCalls({ db }: Noticing): (string | null)[] {
  return db
    .all<{ purposeRef: string | null }>("SELECT purpose_ref AS purposeRef FROM model_call WHERE role = 'classify' ORDER BY rowid")
    .map(({ purposeRef }) => purposeRef)
}

/** Every request the model providers were sent to stream a reply. */
function requests({ providers }: Noticing): LlmRequest[] {
  return [...providers.openai.requests, ...providers.anthropic.requests]
}

/** The requests that put a line to the classifier: an ask has an answer prepared, whose requests go to the same providers. */
function classifierRequests(testCore: Noticing): LlmRequest[] {
  return requests(testCore).filter(({ jsonSchema }) => jsonSchema?.name === "question_verdict")
}

describe("a whole core with the sample workspace and an OpenAI key", () => {
  test("asks nothing about a question of the other side while the switch is off, and once it is on asks the small model once, under the record's id, with the names the store resolves", async () => {
    const testCore = await noticingCore()
    const { client, providers, db } = testCore

    const unheard = await theyAsk(testCore)
    await client.call("session.finish", {})
    const off = { requests: requests(testCore), records: meetingCandidates(db, unheard), calls: classifyCalls(testCore) }
    await client.call("settings.set", { changes: { "meeting.suggestions": "chips" } })
    providers.openai.reply([ASK_OWNER])
    const meetingId = await theyAsk(testCore)
    const record = await judged(testCore, meetingId)
    await client.call("session.finish", {})

    expect(off).toEqual({ requests: [], records: [], calls: [] })
    expect(classifierRequests(testCore).map(({ jsonSchema, messages }) => [jsonSchema?.name, messages])).toEqual([
      ["question_verdict", [{ role: "user", text: `<heard>${QUESTION}</heard>` }]]
    ])
    expect(classifyCalls(testCore)).toEqual([record.id])
    expect(namesIn(QUESTION, (name) => resolveName(db, name))).toEqual(NAMED)
    expect(record).toEqual({
      id: expect.any(String),
      meetingId,
      firstSeq: 1,
      lastSeq: 1,
      turnEndMs: 1_900,
      words: 6,
      shape: "wh",
      mark: true,
      names: NAMED.length,
      joined: false,
      promptVersion: "trigger-2",
      verdict: "ask",
      kind: "owner",
      outcome: "judged",
      classifyMs: 0,
      createdAt: expect.any(String)
    })
  })

  test("erases the records of a meeting with the meeting, and keeps what their calls cost", async () => {
    const testCore = await noticingCore()
    const { client, providers, db } = testCore
    await client.call("settings.set", { changes: { "meeting.suggestions": "chips" } })
    providers.openai.reply([ASK_OWNER])
    const meetingId = await theyAsk(testCore)
    const { id } = await judged(testCore, meetingId)
    await client.call("session.finish", {})

    await client.call("meetings.delete", { meetingId })

    expect(db.all("SELECT id FROM question_candidate")).toEqual([])
    expect(classifyCalls(testCore)).toEqual([id])
  })
})
