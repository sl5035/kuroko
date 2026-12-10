import { expect, onTestFinished, test } from "vitest"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { insertAnswer, insertMeeting, openDatabase, openStore, showAnswer } from "../../src/store/index"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { ownTestCore } from "../server/support"

const START = Date.UTC(2026, 11, 4, 15)
const AT_START = new Date(START).toISOString()
const MEETING = "meeting-billing"

test("erases at a start what a core that died prepared and never showed, keeps what it showed, and asks for the log file to be emptied", async () => {
  const temp = ownTempHome()
  const db = openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null })
  insertMeeting(db, { id: MEETING, title: "Billing sync", startedAt: AT_START, keep: true })
  for (const id of ["answer-never-shown", "answer-shown"]) {
    insertAnswer(db, {
      id,
      meetingId: MEETING,
      askedAt: AT_START,
      trigger: "suggested",
      question: "Who owns the billing migration now?",
      promptVersion: "fast-1"
    })
  }
  showAnswer(db, "answer-shown", AT_START)
  db.close()

  const { core, platform } = await ownTestCore({ clock: new FakeClock(START + 600_000) }, temp)
  const own = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => own.close())

  expect(own.all("SELECT id FROM answer")).toEqual([{ id: "answer-shown" }])
  expect(platform.logger.records.filter(({ event }) => event === "unshown_erased")).toEqual([
    { level: "info", scope: "answer", event: "unshown_erased", fields: { answers: 1 } }
  ])
  expect(own.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
})
