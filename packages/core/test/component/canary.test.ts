import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { connectCore } from "../../src/client/index"
import type { SourceEvent } from "../../src/connectors/contract"
import { startCore } from "../../src/main"
import { ProviderError } from "../../src/models/types"
import { HostNotAllowedError } from "../../src/platform/http"
import { MEETINGS_ACCOUNT } from "../../src/store/meetings"
import { createTestPlatform, FakeClock, type RecordedExchange, ScriptedLlm } from "../../src/testing/index"
import { get, json } from "../connectors/github/scripted"
import { HOUR, issue, message, person, START } from "../ingest/support"
import { logRecords, ownTempHome, stoppedAfterTest, temporary } from "../platform/support"
import { checkEnded, eventLoopTurn } from "../server/support"

// A word of its own for each kind of content the scenario plants: none is a word, a name or an identifier of Kuroko's.
const PLANTED = {
  title: "quillmarsh",
  text: "brackenfold",
  person: "varnstrom",
  channel: "saltmarrow",
  path: "canary-user",
  notes: "wrenfeather",
  openaiKey: "gullstreamkey",
  deepgramKey: "fernhollowkey",
  token: "pipitbramble",
  label: "larkspindle",
  login: "corvidmantle",
  repository: "sedgewarren",
  question: "moorhenquay",
  line: "grebeworth",
  meetingTitle: "avocetmere",
  meetingLine: "shrikevale",
  failure: "dippermoss",
  refused: "ternwhistle"
} as const
// The word of the host of the address set in place of OpenAI's: a log on this Mac may name that host, the report never does.
const ENDPOINT = "stintharbour"
const ENDPOINT_HOST = `${ENDPOINT}.example`
const REFUSED_HOST = "unlisted.example.invalid"

/** What GitHub answers one check of the token: who it acts as, the one repository it reads, and a row of each of its lists. */
function githubCheck(): RecordedExchange[] {
  return [
    get("/user", json(200, { id: 4101, login: PLANTED.login })),
    get(
      "/user/repos?per_page=100&sort=full_name",
      json(200, [{ id: 7001, full_name: `${PLANTED.login}/${PLANTED.repository}`, private: true }])
    ),
    get("/repositories/7001/issues?state=all&per_page=1", json(200, [])),
    get("/repositories/7001/pulls/comments?per_page=1", json(200, []))
  ]
}

/**
 * What the model lists of the meeting's line, each statement quoting it: a decision on a question of its own, which passes the checks
 * and is stored on the topic it founds, and a status of an item nobody handed out, which the checks drop.
 */
function plantedReading(): string {
  const quote = `The ${PLANTED.meetingLine} numbers are in`
  const blank = { person: "", date_phrase: "", date_iso: "", since_phrase: "", since_iso: "", replaces: "" }
  return JSON.stringify({
    claims: [
      {
        line: 1,
        quote,
        basis: `The meeting settles the ${PLANTED.meetingLine} numbers.`,
        speech_act: "decides",
        subject: "new",
        new_topic: `Are the ${PLANTED.meetingLine} numbers in?`,
        predicate: "decision",
        value: quote,
        ...blank
      },
      {
        line: 1,
        quote,
        basis: `The ${PLANTED.meetingLine} numbers are done.`,
        speech_act: "states",
        subject: "S1",
        new_topic: "",
        predicate: "status",
        value: `${PLANTED.meetingLine} done`,
        ...blank
      }
    ]
  })
}

/** A workspace folder of the test's own whose issue, message and person carry the planted title, text, name, channel and path. */
function plantedWorkspace(): string {
  const folder = path.join(ownTempHome().home, "workspace")
  fs.mkdirSync(folder)
  const author = `Petra ${PLANTED.person}`
  const lines = (events: SourceEvent[]): string => events.map((event) => `${JSON.stringify(event)}\n`).join("")
  fs.writeFileSync(
    path.join(folder, "tracker.jsonl"),
    lines([issue("issue-1", { title: `The ${PLANTED.title} plan`, text: `The ${PLANTED.text} rollout starts soon.`, authorName: author })])
  )
  const said = `The rollout starts soon: the plan is in /Users/${PLANTED.path}/Documents/plan.md.`
  fs.writeFileSync(
    path.join(folder, "chat.jsonl"),
    lines([message("m1", { containerName: PLANTED.channel, text: said, authorName: author })])
  )
  fs.writeFileSync(path.join(folder, "people.jsonl"), lines([person("p1", { displayName: author })]))
  return folder
}

/** Lets the core's work go on, the clock moving `stepMs` at each look, until `done` says so. */
async function until(clock: FakeClock, done: () => boolean | Promise<boolean>, stepMs = 0): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (await done()) return
    clock.advance(stepMs)
    await eventLoopTurn()
  }
  throw new Error("what the test waits for did not come about")
}

/** Fails when a text holds a planted word, in any letter case, naming the kind of content and where it was found. */
function expectNothingPlantedIn(where: string, text: string, planted: Readonly<Record<string, string>>): void {
  const written = text.toLowerCase()
  for (const [kind, word] of Object.entries(planted)) expect(written, `${where} holds the ${kind}`).not.toContain(word)
}

describe("a core that has been handed every kind of content: a workspace, keys, notes, an account, a question, a meeting", () => {
  test("names none of it in its report, its health, its doctor's checks, its log file or what its network doubles logged", async () => {
    const { home } = ownTempHome()
    const platform = createTestPlatform({ clock: new FakeClock(START + HOUR), recordings: [...githubCheck(), ...githubCheck()] })
    const { clock } = platform
    const providers = { openai: new ScriptedLlm({ clock, name: "openai" }), anthropic: new ScriptedLlm({ clock, name: "anthropic" }) }
    // The core opens its own log file, as outside a test; the doubles of its network log to the test's memory still.
    const core = await stoppedAfterTest(
      startCore({
        home: temporary(home),
        platform: { ...platform, logger: undefined },
        devMethods: true,
        adapters: { openai: () => providers.openai, anthropic: () => providers.anthropic }
      })
    )
    const client = await connectCore({ socketPath: core.socketPath, client: "test" })
    onTestFinished(() => client.close())
    const ended: string[] = []
    client.on("answer.done", ({ answerId }) => void ended.push(answerId))
    await client.subscribe(["answer.done", "sources.changed"])

    await client.call("settings.set", {
      changes: { "answer.notes": `My team calls me ${PLANTED.notes}.`, "models.endpoints": { openai: `https://${ENDPOINT_HOST}/v1` } }
    })
    await client.call("secrets.set", { name: "openai.apiKey", value: PLANTED.openaiKey })
    await client.call("secrets.set", { name: "deepgram.apiKey", value: PLANTED.deepgramKey })
    const { accountId } = await client.call("sources.connect", { source: "github", label: `${PLANTED.label} work` })
    await client.call("sources.setSecret", { accountId, slot: "token", value: PLANTED.token })
    const checked = checkEnded(client, accountId)
    await client.call("sources.check", { accountId })
    await checked
    // The first embedding of the workspace throws what no provider throws: the job's run fails, and it waits for its next try.
    providers.openai.embedReply([{ fail: new Error(PLANTED.failure) }])
    await client.call("dev.seed", { path: plantedWorkspace() })
    await until(clock, async () => {
      const { modelCalls } = await client.call("diagnostics.report", {})
      return modelCalls.some(({ role, outcome }) => role === "embed" && outcome === "error")
    })
    // The answer's first try fails, and its second comes once the clock has passed the wait between them.
    providers.openai
      .reply([{ fail: new ProviderError("openai", "unavailable", 503) }])
      .reply([`${PLANTED.line} says the rollout starts soon [E1]\n`])
    const { answerId } = await client.call("answer.ask", { question: `When does the ${PLANTED.question} rollout start?` })
    await until(clock, () => ended.includes(answerId), 100)
    providers.openai.extractReply([plantedReading()])
    await client.call("session.start", { title: `${PLANTED.meetingTitle} review`, keep: true, source: "transcript" })
    await client.call("session.transcriptEvent", {
      kind: "final",
      channel: "system",
      text: `The ${PLANTED.meetingLine} numbers are in.`,
      startMs: 0,
      endMs: 900
    })
    const meeting = await client.call("session.finish", {})
    // No core reads a stretch by itself: the kept meeting's is read on request.
    const [stretch] = (await client.call("dev.listUnits", { accountId: MEETINGS_ACCOUNT })).units
    if (stretch === undefined) throw new Error("the kept meeting holds no stretch to read")
    await client.call("dev.extractUnit", { accountId: MEETINGS_ACCOUNT, ...stretch })
    await expect(platform.http.fetch(`https://${REFUSED_HOST}/${PLANTED.refused}`)).rejects.toThrow(HostNotAllowedError)

    const report = await client.call("diagnostics.report", {})
    const health = await client.call("health", {})
    const running = client.call("doctor.run", {})
    // The doctor opens its stream before the core answers a call made after it; Deepgram takes the stream as it opens.
    await client.call("health", {})
    const stream = platform.sockets.last()
    stream.open()
    const { checks } = await running
    stream.peerClose(1000)
    client.close()
    await core.stop()
    const written = fs.readFileSync(core.paths.coreLog, "utf8")

    // What says the sweep looked where the scenario wrote: each step left its trace where the words below are looked for.
    expect(logRecords(core.paths.coreLog)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scope: "models", event: "provider_built", provider: "openai", hosts: ENDPOINT_HOST }),
        expect.objectContaining({ scope: "jobs", event: "job_failed", kind: "embed", error: "Error" }),
        expect.objectContaining({ scope: "answer", event: "timing" }),
        expect.objectContaining({
          scope: "ingest",
          event: "extracted",
          unit: "meeting",
          proposed: 2,
          passed: 1,
          stored: 1,
          dropped: 1,
          decisions: 1,
          topics: 1,
          verdicts: 0,
          left: 0
        })
      ])
    )
    expect(platform.logger.records).toContainEqual({ level: "warn", scope: "http", event: "refused", fields: { host: REFUSED_HOST } })
    expect(report.modelCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "answer.fast", outcome: "error", errorCode: "unavailable" }),
        expect.objectContaining({ role: "answer.fast", outcome: "ok" }),
        expect.objectContaining({ role: "embed", outcome: "error", errorCode: "Error" }),
        expect.objectContaining({ role: "extract", outcome: "ok" })
      ])
    )
    expect({ endpoints: report.settings.endpoints.models, otherHosts: report.otherHosts }).toEqual({ endpoints: ["openai"], otherHosts: 1 })
    expect(meeting.lines).toBe(1)
    expect(checks).toEqual(
      expect.arrayContaining([
        { id: "key.deepgram", status: "ok", code: "key_ok", fields: { provider: "deepgram", customAddress: false } },
        { id: `source.${accountId}`, status: "ok", code: "source_ok", fields: { source: "github" } }
      ])
    )
    platform.http.assertAllUsed()

    expectNothingPlantedIn("the report", JSON.stringify(report), { ...PLANTED, endpoint: ENDPOINT })
    expectNothingPlantedIn("the health", JSON.stringify(health), { ...PLANTED, endpoint: ENDPOINT })
    expectNothingPlantedIn("the doctor's checks", JSON.stringify(checks), PLANTED)
    expectNothingPlantedIn("the log file", written, PLANTED)
    platform.logger.assertNoContent(Object.values(PLANTED))
  })
})
