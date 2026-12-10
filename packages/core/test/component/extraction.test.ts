import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { EXTRACT_JOB } from "../../src/ingest/extract"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { ScriptedSource, type TempHome, type TestCore } from "../../src/testing/index"
import { comment, issue } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { ownTestCore } from "../server/support"
import { callsAfter, caughtUp, checkedAccount, clockAtStart, jobs, ownConnection, stopped } from "./support"

const KEY = "made-up-openai-key-0123456789"
// The model the shipped catalog names for the role, which a key for OpenAI alone serves.
const EXTRACTION_MODEL = "gpt-6-luna"
const COMMENT_TEXT = "ENG-101 slips to Friday: the quokka review needs another pass."
const QUOTE = "ENG-101 slips to Friday"
const BASIS = "The comment moves the due date of ENG-101 to the Friday after it."
// The tracker's issue, due on 2026-11-21, and a comment made on it at 09:00 UTC on Saturday 2026-10-10, whose next Friday is the 16th.
const TICKET = issue("issue-101", {
  key: "ENG-101",
  title: "Migrate billing to the new ledger service",
  fields: { status: "In Review", assignee: null, dueDate: "2026-11-21" },
  refs: { status: "s-review" },
  statusCategory: "started"
})
const SLIPPING = comment("c1", { parentId: "issue-101", text: COMMENT_TEXT })
/** What the model lists of the comment: its first line moves the due date of the item it was made on, the first item it was told of. */
const REPLY = JSON.stringify({
  claims: [
    {
      line: 1,
      quote: QUOTE,
      basis: BASIS,
      speech_act: "states",
      subject: "S1",
      new_topic: "",
      predicate: "due_date",
      value: "Friday",
      person: "",
      date_phrase: "Friday",
      date_iso: "2026-10-16",
      since_phrase: "",
      since_iso: "",
      replaces: ""
    }
  ]
})

/** A whole core over a tracker that holds the issue and the comment, with one account of it checked; with a key only when given one. */
async function coreOverTheTracker(secrets: Secrets = memorySecrets(), temp: TempHome = ownTempHome()) {
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues").yields([TICKET, SLIPPING])
  const options = { devMethods: true, clock: clockAtStart(), secrets, connectors: { ...CONNECTORS, fixture: tracker.entry } }
  const testCore = await ownTestCore(options, temp)
  await testCore.client.subscribe(["sources.changed"])
  testCore.providers.openai.extractReply([REPLY])
  return { testCore, db: ownConnection(testCore), accountId: await checkedAccount(testCore) }
}

/** The values of the item's due date that are believed now, each with how it stands. */
async function dueDates({ client }: TestCore): Promise<string[]> {
  const { facts } = await client.call("facts.get", { key: "ENG-101" })
  const due = facts.find(({ predicate }) => predicate === "due_date")
  return (due?.history ?? []).map(({ text, status }) => `${text} ${status}`).sort()
}

/** The lines the core logged of what it queued for a reading because a key or a setting changed, or because it started. */
function owedLines({ platform }: TestCore): object[] {
  return platform.logger.records.filter(({ event }) => event === "extract_owed")
}

describe("a core that reads what people write in an account it runs", () => {
  test("reads a comment through its background work as unprompted work, and its claim proposes the item's due date beside the tracker's", async () => {
    const { testCore, db, accountId } = await coreOverTheTracker(memorySecrets({ "openai.apiKey": KEY }))
    const { client, platform, providers } = testCore

    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)

    const sent = providers.openai.extractRequests.map(({ messages }) => JSON.stringify(messages))
    expect(sent).toEqual([expect.stringContaining(COMMENT_TEXT)])
    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
    const stored = db.all<{ derivationId: string }>("SELECT derivation_id AS derivationId FROM extraction_run")
    expect(stored).toHaveLength(1)
    expect(callsAfter(db, 0).filter(({ role }) => role === "extract")).toEqual(
      stored.map(({ derivationId }) => ({ role: "extract", budget: "unprompted", purposeRef: derivationId }))
    )
    expect(jobs(db).filter(({ kind }) => kind === EXTRACT_JOB)).toEqual([])
    expect(owedLines(testCore)).toEqual([])
    // What the comment says, who wrote it and what the model listed of it reach no line of the log.
    platform.logger.assertNoContent([COMMENT_TEXT, QUOTE, BASIS, REPLY, "quokka", "slips", "Priya Raman"])
  })

  test("queues no reading and asks nothing while no key serves the role, and reads the comment once a key is set", async () => {
    const { testCore, db, accountId } = await coreOverTheTracker()
    const { client, platform, providers } = testCore
    await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
    await caughtUp(testCore, db)
    const keyless = { queued: jobs(db).filter(({ kind }) => kind === EXTRACT_JOB), asked: providers.openai.extractRequests.length }
    const facts = await dueDates(testCore)

    await client.call("secrets.set", { name: "openai.apiKey", value: KEY })
    await caughtUp(testCore, db)

    expect(keyless).toEqual({ queued: [], asked: 0 })
    expect(facts).toEqual(["2026-11-21 asserted"])
    expect(providers.openai.extractRequests.map(({ model }) => model)).toEqual([EXTRACTION_MODEL])
    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
    expect(owedLines(testCore)).toEqual([{ level: "info", scope: "ingest", event: "extract_owed", fields: { units: 1 } }])
    platform.logger.assertNoContent([COMMENT_TEXT, QUOTE, BASIS, REPLY, "quokka", "slips", "Priya Raman"])
  })

  test("reads, as it starts with a key, the comment a core before it stored with none, and only once", async () => {
    const temp = ownTempHome()
    const keyless = await coreOverTheTracker(memorySecrets(), temp)
    await keyless.testCore.client.call("sources.configure", { accountId: keyless.accountId, containers: ["issues"], since: null })
    await caughtUp(keyless.testCore, keyless.db)
    await stopped(keyless.testCore)

    const tracker = new ScriptedSource({ source: "linear" })
    tracker.stream("issues")
    const keyed = memorySecrets({ "openai.apiKey": KEY })
    const testCore = await ownTestCore(
      { devMethods: true, clock: clockAtStart(), secrets: keyed, connectors: { ...CONNECTORS, fixture: tracker.entry } },
      temp
    )
    testCore.providers.openai.extractReply([REPLY])
    const db = ownConnection(testCore)
    await caughtUp(testCore, db)
    const owedAtTheStart = owedLines(testCore)
    await testCore.client.call("settings.set", { changes: { "cost.dailyCapUsd": 6 } })
    await caughtUp(testCore, db)

    expect(owedAtTheStart).toEqual([{ level: "info", scope: "ingest", event: "extract_owed", fields: { units: 1 } }])
    // A change of a setting queues what is still owed, and the comment was read in its state.
    expect(owedLines(testCore)).toEqual(owedAtTheStart)
    expect(testCore.providers.openai.extractRequests).toHaveLength(1)
    expect(await dueDates(testCore)).toEqual(["2026-10-16 proposed", "2026-11-21 asserted"])
  })
})
