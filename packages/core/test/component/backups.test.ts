import fs from "node:fs"
import path from "node:path"
import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { memorySecrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { backupDatabase, markErased, markRewritten, MIGRATIONS, openStore, startBackupState } from "../../src/store/index"
import { FakeClock, MemoryLogger, ScriptedStt, type TempHome, type TestCore, type TestCoreOptions } from "../../src/testing/index"
import { filesHolding, ownTempHome } from "../platform/support"
import { eventLoopTurn, ownTestCore, STT_KEYS } from "../server/support"
import { tempDir } from "../store/support"

type BackupStanding = MethodResult<"health">["backups"]

// Every time below is in milliseconds since the epoch, from START, where each core's clock begins.
const START = Date.UTC(2026, 11, 8, 9)
// A word in no other text, so that a single copy of it in a file gives the meeting away.
const WORD = "quokka"
const SAID = `The ${WORD} ledger closes on Friday.`
const QUESTION = `When does the ${WORD} ledger close?`
const KEY = "made-up-openai-key-0123456789"
const NONE_YET: BackupStanding = { newestAt: null, owed: false, failed: false, secondFolder: "none" }

/** A whole core that keeps its backups, whose log is searched for the meeting's words when the test finishes. */
async function backingUpCore(options: TestCoreOptions = {}, temp?: TempHome): Promise<TestCore> {
  const testCore = await ownTestCore({ backups: true, clock: new FakeClock(START), ...options }, temp)
  onTestFinished(() => testCore.platform.logger.assertNoContent([WORD, SAID]))
  return testCore
}

/** A data folder whose store began with backups two days before START and holds none: one is due at the first look. */
function overdueFolder(): TempHome {
  const temp = ownTempHome()
  const db = openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null })
  startBackupState(db, new Date(START - 172_800_000).toISOString())
  db.close()
  return temp
}

async function backupsOf({ client }: TestCore): Promise<BackupStanding> {
  return (await client.call("health", {})).backups
}

/** How the backups stand once `holds` says so: health is asked again, with a turn of the loop between, at most 1,000 times. */
async function backupsOnce(testCore: TestCore, holds: (standing: BackupStanding) => boolean): Promise<BackupStanding> {
  for (let calls = 0; calls < 1_000; calls++) {
    const standing = await backupsOf(testCore)
    if (holds(standing)) return standing
    await testCore.platform.clock.turn()
  }
  throw new Error("the backups never came to stand as the test waits for")
}

/** Waits for the look under way to take a backup, newer than the one taken at `before`, and says when it was taken. */
async function newBackup(testCore: TestCore, before: string | null = null): Promise<string | null> {
  return (await backupsOnce(testCore, ({ newestAt }) => newestAt !== before)).newestAt
}

/** The backups the data folder holds, by name. */
function backupsIn({ core }: TestCore): string[] {
  return fs
    .readdirSync(core.paths.backupsDir)
    .filter((name) => name.endsWith(".db"))
    .sort()
}

/** The name of a backup taken at `ms`. */
function backupAt(ms: number): string {
  return `kuroko-${new Date(ms).toISOString().replace(/[:.]/g, "-")}.db`
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** Moves the clock on to `ms`, running each timer due on the way; the look a backups' timer starts runs once the test awaits. */
function advanceTo({ platform }: TestCore, ms: number): void {
  platform.clock.advance(ms - platform.clock.now())
}

/** The events the backups logged, in order. */
function backupEvents({ platform }: TestCore): string[] {
  return platform.logger.records.filter((record) => record.scope === "backups").map((record) => record.event)
}

/** Gives the loop its turns until `done` says so, at most 1,000 of them. */
async function until({ platform }: TestCore, done: () => boolean): Promise<void> {
  for (let turns = 0; turns < 1_000 && !done(); turns++) await platform.clock.turn()
  if (!done()) throw new Error("what the test waits for did not come about")
}

/** Lets the core's background work go on until nothing is queued, the clock moving `restMs` at each look. */
async function settled({ client, platform }: TestCore, restMs = 0): Promise<void> {
  for (;;) {
    const { pending, running } = (await client.call("health", {})).jobs
    if (pending + running === 0) return
    platform.clock.advance(restMs)
    await eventLoopTurn()
  }
}

/** Holds a meeting in which the other side says one sentence, keeps it, and lets it be cut into chunks; returns its id. */
async function keptMeeting(testCore: TestCore): Promise<string> {
  const { client } = testCore
  const { meetingId } = await client.call("session.start", { title: `The ${WORD} review`, source: "transcript", keep: true })
  await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: SAID, startMs: 1_000, endMs: 1_900 })
  await client.call("session.finish", {})
  await settled(testCore, MEETING_REST_MS)
  return meetingId
}

describe("the backups of a core that keeps them", () => {
  test("take a backup a day after the start, and five minutes after a meeting is deleted a fresh one, leaving no file that holds the meeting", async () => {
    const testCore = await backingUpCore()
    const { client, home, platform } = testCore
    const meetingId = await keptMeeting(testCore)

    advanceTo(testCore, START + 86_399_999)
    const beforeTheDay = await backupsOf(testCore)
    platform.clock.advance(1)
    const daily = await newBackup(testCore)
    const inTheDaily = filesHolding(home, WORD)
    // Two hours on: a backup younger than an hour puts the fresh one off to its hour.
    platform.clock.advance(7_200_000)
    const beforeTheDelete = await backupsOf(testCore)
    await client.call("meetings.delete", { meetingId })
    const deletedAt = platform.clock.now()
    const afterTheDelete = await backupsOf(testCore)
    platform.clock.advance(299_999)
    // The log is emptied two seconds after the erasure, which leaves the older backup to hold the meeting.
    await settled(testCore)
    const beforeTheRun = { standing: await backupsOf(testCore), files: filesHolding(home, WORD) }
    platform.clock.advance(1)
    const fresh = await newBackup(testCore, daily)

    expect(beforeTheDay).toEqual(NONE_YET)
    expect(daily).toBe(iso(START + 86_400_000))
    expect(inTheDaily).toContain(path.join("backups", backupAt(START + 86_400_000)))
    expect(beforeTheDelete).toEqual({ ...NONE_YET, newestAt: daily })
    expect(afterTheDelete).toEqual({ ...NONE_YET, newestAt: daily, owed: true })
    expect(beforeTheRun.standing).toEqual({ ...NONE_YET, newestAt: daily, owed: true })
    expect(beforeTheRun.files).toContain(path.join("backups", backupAt(START + 86_400_000)))
    expect(fresh).toBe(iso(deletedAt + 300_000))
    expect(backupsIn(testCore)).toEqual([backupAt(deletedAt + 300_000)])
    expect(filesHolding(home, WORD)).toEqual([])
    expect(await backupsOf(testCore)).toEqual({ ...NONE_YET, newestAt: fresh })
    expect(backupEvents(testCore)).toEqual(["backup_taken", "rewritten", "backup_taken"])
  })

  test("leave the copy taken before an erasing migration until the fresh backup an hour after it exists, and then keep that one alone", async () => {
    const temp = ownTempHome()
    const before = MIGRATIONS.findIndex((migration) => migration.name === "backup_state")
    const migrations = MIGRATIONS.slice(0, before)
    openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null, migrations }).close()

    const testCore = await backingUpCore({}, temp)
    const copied = backupsIn(testCore)
    testCore.platform.clock.advance(3_599_999)
    const beforeTheHour = { standing: await backupsOf(testCore), backups: backupsIn(testCore) }
    testCore.platform.clock.advance(1)
    const fresh = await newBackup(testCore, iso(START))

    expect(copied).toEqual([backupAt(START)])
    expect(beforeTheHour).toEqual({ standing: { ...NONE_YET, newestAt: iso(START), owed: true }, backups: [backupAt(START)] })
    expect(fresh).toBe(iso(START + 3_600_000))
    expect(backupsIn(testCore)).toEqual([backupAt(START + 3_600_000)])
    expect(await backupsOf(testCore)).toEqual({ ...NONE_YET, newestAt: fresh })
    expect(backupEvents(testCore)).toEqual(["rewritten", "backup_taken"])
  })

  test("keep owing, at a start that restores nothing, the fresh backup an erasure rewritten before the stop waits for, and take it alone at the first look", async () => {
    const temp = ownTempHome()
    const db = openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null })
    // As a core that stopped after the rewrite and before the fresh copy leaves its store, with a backup from before the erasure.
    const older = backupDatabase(db, { dir: temp.paths.backupsDir, clock: new FakeClock(START - 7_200_000), logger: new MemoryLogger() })
    markErased(db, iso(START - 3_600_000))
    markRewritten(db, 1)
    db.close()

    const testCore = await backingUpCore({}, temp)
    expect(await backupsOf(testCore)).toEqual({ ...NONE_YET, newestAt: iso(START - 7_200_000), owed: true })
    testCore.platform.clock.advance(60_000)
    const fresh = await newBackup(testCore, iso(START - 7_200_000))

    expect(path.basename(older)).toBe(backupAt(START - 7_200_000))
    expect(fresh).toBe(iso(START + 60_000))
    expect(backupsIn(testCore)).toEqual([backupAt(START + 60_000)])
    expect(await backupsOf(testCore)).toEqual({ ...NONE_YET, newestAt: fresh })
    expect(backupEvents(testCore)).toEqual(["backup_taken"])
  })

  test("wait while a meeting is in session or paused, and take the backup that is due at the next look once it has finished", async () => {
    const testCore = await backingUpCore({}, overdueFolder())
    const { client, platform } = testCore

    await client.call("session.start", { source: "transcript" })
    platform.clock.advance(60_000)
    const live = await backupsOf(testCore)
    await client.call("session.pause", {})
    platform.clock.advance(300_000)
    const paused = await backupsOf(testCore)
    await client.call("session.finish", {})
    platform.clock.advance(299_999)
    const beforeTheNextLook = await backupsOf(testCore)
    platform.clock.advance(1)

    expect([live, paused, beforeTheNextLook]).toEqual([NONE_YET, NONE_YET, NONE_YET])
    expect(await newBackup(testCore)).toBe(iso(START + 660_000))
  })

  test("wait while a meeting is finishing, and take the backup that is due at the next look once it has ended", async () => {
    // A stream asked to finish stays open until the test closes it, so the session stays finishing until then.
    const stt = new ScriptedStt({ holdFinish: true })
    const testCore = await backingUpCore({ stt, secrets: memorySecrets(STT_KEYS) }, overdueFolder())
    const { client, platform } = testCore
    await client.call("session.start", { source: "audio" })
    client.sendAudio({ channel: 1, firstSample: 0, samples: new Int16Array(320) })
    // A second before the first look: the session waits 2.5 s at most for its streams, and finishes by itself after that.
    advanceTo(testCore, START + 59_000)

    const finished = client.call("session.finish", {})
    const finishing = await client.call("session.get", {})
    platform.clock.advance(1_000)
    const atTheLook = { session: await client.call("session.get", {}), backups: await backupsOf(testCore) }
    stt.last().close()
    await finished
    platform.clock.advance(299_999)
    const beforeTheNextLook = await backupsOf(testCore)
    platform.clock.advance(1)

    expect(finishing.state).toBe("finishing")
    expect(atTheLook).toEqual({ session: finishing, backups: NONE_YET })
    expect(beforeTheNextLook).toEqual(NONE_YET)
    expect(await newBackup(testCore)).toBe(iso(START + 360_000))
  })

  test("wait while an answer is being worked out, and take the backup that is due at the next look once it has ended", async () => {
    const testCore = await backingUpCore({ secrets: memorySecrets({ "openai.apiKey": KEY }) }, overdueFolder())
    const { client, platform, providers } = testCore
    // On a model whose key the core lacks, so that no reading of the kept meeting is queued: it would wait a minute, past the look.
    await client.call("settings.set", {
      changes: {
        "models.roles": {
          "answer.fast": null,
          "answer.deep": null,
          classify: null,
          extract: { provider: "anthropic", model: "claude-haiku-5-5", effort: "none" }
        }
      }
    })
    await keptMeeting(testCore)
    // Asked five seconds before the first look and held back for seven, less than the model has to begin its reply: the
    // answer is still under way at the look.
    providers.openai.reply([{ pauseMs: 7_000 }])
    advanceTo(testCore, START + 55_000)

    const asked = providers.openai.requests.length
    const { answerId } = await client.call("answer.ask", { question: QUESTION })
    await until(testCore, () => providers.openai.requests.length > asked)
    platform.clock.advance(5_000)
    const answering = await backupsOf(testCore)
    await client.call("answer.cancel", { answerId })
    platform.clock.advance(299_999)
    const beforeTheNextLook = await backupsOf(testCore)
    platform.clock.advance(1)

    expect([answering, beforeTheNextLook]).toEqual([NONE_YET, NONE_YET])
    expect(await newBackup(testCore)).toBe(iso(START + 360_000))
  })

  test("copy each backup into a folder of Kuroko's own inside the second folder the settings name", async () => {
    const named = path.join(tempDir(), "second #2")
    fs.mkdirSync(named)
    const testCore = await backingUpCore({}, overdueFolder())
    const { client, core, platform } = testCore

    await client.call("settings.set", { changes: { "backups.secondFolder": named } })
    const before = await backupsOf(testCore)
    platform.clock.advance(60_000)
    // The second copy is made once the first has been taken.
    const current = await backupsOnce(testCore, ({ secondFolder }) => secondFolder === "current")

    expect(before).toEqual({ ...NONE_YET, secondFolder: "behind" })
    expect(current).toEqual({ ...NONE_YET, newestAt: iso(START + 60_000), secondFolder: "current" })
    expect(fs.readdirSync(path.join(named, "Kuroko backups"))).toEqual([backupAt(START + 60_000)])
    expect(platform.timeMachine.calls).toEqual([[core.paths.dbDir, core.paths.backupsDir], [path.join(named, "Kuroko backups")]])
  })

  test("make the core's health degraded while the latest copy has failed, and ok again once one has passed", async () => {
    const testCore = await backingUpCore({}, overdueFolder())
    const { client, core, platform } = testCore
    // The copy is written under this name until it has passed its check.
    const inTheWay = path.join(core.paths.backupsDir, `${backupAt(START + 60_000)}.partial`)
    fs.mkdirSync(inTheWay)

    platform.clock.advance(60_000)
    await backupsOnce(testCore, ({ failed }) => failed)
    const failing = await client.call("health", {})
    fs.rmdirSync(inTheWay)
    platform.clock.advance(3_600_000)
    const taken = await newBackup(testCore)

    expect(failing).toMatchObject({ status: "degraded", backups: { ...NONE_YET, failed: true } })
    expect(platform.logger.records).toContainEqual({
      level: "warn",
      scope: "backups",
      event: "backup_failed",
      fields: { stage: "copy", error: "Error", code: "EEXIST" }
    })
    expect(taken).toBe(iso(START + 3_660_000))
    expect(await client.call("health", {})).toMatchObject({ status: "ok", backups: { ...NONE_YET, newestAt: taken } })
  })
})

describe("the backups of a core that keeps them, once it has stopped", () => {
  test("look no more, though one falls due", async () => {
    const testCore = await backingUpCore({}, overdueFolder())

    await testCore.core.stop()
    testCore.platform.clock.advance(86_400_000)
    await testCore.platform.clock.turn()

    expect(backupsIn(testCore)).toEqual([])
    expect(backupEvents(testCore)).toEqual([])
  })
})

describe("the backups of a core that does not keep them", () => {
  test("take nothing, though one is due, and say how they stand all the same", async () => {
    const testCore = await ownTestCore({ clock: new FakeClock(START) }, overdueFolder())

    testCore.platform.clock.advance(86_400_000)
    await testCore.platform.clock.turn()

    expect(await backupsOf(testCore)).toEqual(NONE_YET)
    expect(backupsIn(testCore)).toEqual([])
    expect(backupEvents(testCore)).toEqual([])
  })
})
