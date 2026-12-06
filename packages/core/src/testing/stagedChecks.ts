import { RateLimitedError, SchemaDriftError } from "../connectors/errors"
import { failureCode, isoTime } from "../ingest/encoding"
import type { ConnectorSubject, RecordedFailure, RegisterTest } from "./connectorSuite"
import {
  BETWEEN_SYNCS_MS,
  check,
  checked,
  checkHolds,
  checkSame,
  everyRun,
  hasCursor,
  onBench,
  sections,
  snapshot,
  storedEvents,
  syncAll,
  syncUntilFailure,
  versionName
} from "./suiteBench"

/**
 * Registers the tests that a section of the recorded source switches on, each played on the responses staged in its section,
 * that of planted texts on them all. A test runs only where its section is declared: not every source can be brought to give what it needs.
 */
export function stagedChecks(test: RegisterTest, subject: ConnectorSubject): void {
  const { at, credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, planted = [] } = subject.recorded

  if (credential !== undefined) {
    test("says of a credential the source takes who it acts as and what it offers to read", async () => {
      const result = await checked(subject, credential)
      check(result.problem === null, `the source takes the recorded credential, and the check says ${result.problem}`)
      check(result.missing.length === 0, `the check of a credential that passed names ${result.missing.length} missing permissions`)
      const actsAs = result.identity?.ref ?? "nobody"
      check(
        (result.identity?.ref ?? null) === (credential.identity?.ref ?? null),
        `the check says the credential acts as ${actsAs}, and the recorded source ${credential.identity?.ref ?? "nobody"}`
      )
      check(result.identity?.name === credential.identity?.name, `the check gives ${actsAs} another name than the recorded source does`)
      const offered = result.containers.map(({ id }) => id).sort()
      checkSame(offered, [...credential.containers].sort(), "the containers the check offers", "those of the recorded source")
    })
  }

  if (refused !== undefined) {
    test("answers that a credential the source refuses has failed, and does not throw", async () => {
      const result = await checked(subject, refused)
      check(result.problem === "auth_failed", `the source refuses the credential, and the check says ${result.problem ?? "it passed"}`)
      check(
        result.identity === null && result.missing.length === 0 && result.containers.length === 0,
        "the check of a refused credential names an identity, a permission or a container: the source said none"
      )
    })
  }

  if (underPermitted !== undefined) {
    test("names the permissions a credential lacks, as the source names them", async () => {
      const result = await checked(subject, underPermitted)
      check(result.problem === "forbidden", `the credential lacks a permission, and the check says ${result.problem ?? "it passed"}`)
      checkSame(
        [...result.missing].sort(),
        [...underPermitted.missing].sort(),
        "the permissions the check says are missing",
        "those of the recorded source"
      )
    })
  }

  if (rateLimited !== undefined) {
    test("ends a limited read as rate_limited with the source's own time, and loses nothing when it reads again", async () => {
      const whole = await onBench(at, async (bench) => {
        await syncAll(bench, subject)
        return snapshot(bench)
      })
      await onBench(at, async (bench) => {
        const { failed } = await syncUntilFailure(bench, subject, rateLimited)
        check(failed !== undefined, "no read of the staged responses failed: a read the source limits has to end there")
        const { thrown, stream } = failed
        check(thrown instanceof RateLimitedError, `the read the source limited ended as ${failureCode(thrown)}, not as rate_limited`)
        const retryAt = rateLimited.retryAt === null ? null : Date.parse(rateLimited.retryAt)
        const said = thrown.retryAt === null ? "no known time" : isoTime(thrown.retryAt)
        const recorded = rateLimited.retryAt ?? "no known time"
        check(
          thrown.retryAt === retryAt,
          `the limited read says the source may be asked again at ${said}, and the recorded source at ${recorded}`
        )
        check(
          hasCursor(bench, stream),
          "the staged limit met a stream before its first batch was stored: it has to come in the middle of one"
        )
        // To the moment the source named when that is later than the next sync would be anyway: never before it.
        bench.clock.advance(Math.max(BETWEEN_SYNCS_MS, (retryAt ?? 0) - bench.clock.now()))
        await syncAll(bench, subject)
        const where = "after a read the source limited and one that followed when it could be asked again"
        checkHolds(bench, subject, where)
        checkSame(snapshot(bench).events, whole.events, `the log ${where}`, "the log of one whole sync")
      })
    })
  }

  if (wrongItem !== undefined) {
    test("turns one item it cannot read into one failure that names the item, and stores the rest", () =>
      onBench(at, async (bench) => {
        const { failed } = await syncUntilFailure(bench, subject, wrongItem)
        check(failed === undefined, `a read that met one wrong item ended as ${failureCode(failed?.thrown)}: one wrong item is one failure`)
        const name = ({ source, kind, objectId }: RecordedFailure): string => `${source} ${kind} ${objectId}`
        const recorded = bench.db.all<RecordedFailure>("SELECT source, kind, object_id AS objectId FROM sync_failure").map(name)
        checkSame(
          recorded.sort(),
          wrongItem.failures.map(name).sort(),
          "the items the read recorded as failed",
          "those of the recorded source"
        )
        checkHolds(bench, subject, "after a read that met one wrong item", wrongItem.unstored)
      }))
  }

  if (wrongPage !== undefined) {
    test("ends a read at a page it cannot read as schema_drift, stores nothing of the page and moves no cursor past it", () =>
      onBench(at, async (bench) => {
        const { failed } = await syncUntilFailure(bench, subject, wrongPage)
        check(failed !== undefined, "no read of the staged responses failed: a page of the wrong shape has to end the read")
        check(
          failed.thrown instanceof SchemaDriftError,
          `the read of a wrong page ended as ${failureCode(failed.thrown)}, not as schema_drift`
        )
        const stored = storedEvents(bench).map(versionName)
        const unstored = new Set(wrongPage.unstored.map(versionName))
        const held = new Set(subject.recorded.holds.map(versionName))
        const kept = stored.filter((version) => unstored.has(version))
        check(kept.length === 0, `the read stored ${kept.length} events of the page it could not read, among them ${kept[0]}`)
        const madeUp = stored.filter((version) => !held.has(version))
        check(
          madeUp.length === 0,
          `the read of a wrong page stored ${madeUp.length} events the recorded source does not hold, among them ${madeUp[0]}`
        )
        bench.clock.advance(BETWEEN_SYNCS_MS)
        await syncAll(bench, subject)
        checkHolds(bench, subject, "after a read that ended at a wrong page and one of the source as it should be")
      }))
  }

  if (planted.length > 0) {
    test("keeps what the source said out of every log record, error message and stored reason", async () => {
      const bodies = sections(subject.recorded).flatMap(({ exchanges = [] }) => exchanges.map(({ response }) => response.body ?? ""))
      // A source that is read without a request, such as a folder, has no response to hold a text: there each is taken as planted.
      const absent = bodies.length === 0 ? [] : planted.filter((text) => !bodies.some((body) => body.includes(text)))
      check(
        absent.length === 0,
        `${absent.length} of the ${planted.length} planted texts are in no recorded response, so nothing could leak them`
      )
      const { platforms, thrown, reasons } = await everyRun(subject)
      for (const { logger } of platforms) logger.assertNoContent(planted)
      const said = [...thrown.map((err) => (err instanceof Error ? `${err.name} ${err.message}` : String(err))), ...reasons]
      const leak = planted.find((text) => said.some((words) => words.toLowerCase().includes(text.toLowerCase())))
      check(leak === undefined, `an error's message or a stored reason holds the planted text ${JSON.stringify(leak)}`)
    })
  }
}
