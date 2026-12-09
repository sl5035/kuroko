import { RateLimitedError, SchemaDriftError } from "../connectors/errors"
import { isoTime } from "../ingest/encoding"
import { readHead } from "../store/index"
import type { ConnectorSubject, RecordedFailure, RegisterTest } from "./connectorSuite"
import { SHORTEST_SAMPLE } from "./memoryLogger"
import {
  askById,
  BETWEEN_SYNCS_MS,
  check,
  checked,
  checkHolds,
  checkRemoved,
  checkSame,
  endedAs,
  everyRun,
  fresh,
  hasCursor,
  listedPages,
  liveOf,
  onBench,
  refName,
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
  const { at, credential, refused, underPermitted, rateLimited, wrongItem, wrongPage, planted = [], listing, fetched } = subject.recorded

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
        check(thrown instanceof RateLimitedError, `the read the source limited ended as ${endedAs(thrown)}, not as rate_limited`)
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
        check(failed === undefined, `a read that met one wrong item ended as ${endedAs(failed?.thrown)}: one wrong item is one failure`)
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
        check(failed.thrown instanceof SchemaDriftError, `the read of a wrong page ended as ${endedAs(failed.thrown)}, not as schema_drift`)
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
      // A text the log double does not look for would pass this test whatever a connector logged of it.
      const short = planted.filter((text) => text.length < SHORTEST_SAMPLE)
      const among = `fewer than ${SHORTEST_SAMPLE} characters, among them ${JSON.stringify(short[0])}`
      check(
        short.length === 0,
        `${short.length} of the ${planted.length} planted texts have ${among}: no log is searched for one that short`
      )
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

  if (listing !== undefined) {
    test("lists exactly the live objects of the kinds it says it lists, also when the listing stops after any page and resumes", () =>
      onBench(at, async (bench) => {
        await syncAll(bench, subject)
        // The listing shows the source once the removals that only asking by id shows are made: the log is taken there first.
        if (fetched !== undefined) await askById(bench, subject, fetched)
        const { connector } = fresh(subject, { clock: bench.clock })
        const { listed } = connector.capabilities
        check(listed.length > 0, "the recorded source declares a listing, and the connector says it lists no kind")
        let resumable = false
        for (const stream of await connector.streams()) {
          const pages = await listedPages(bench, subject, listing, stream, null)
          const whole = pages.flatMap(({ ids }) => ids.map(refName)).sort()
          const live = liveOf(bench, stream, listed).map(refName).sort()
          const unlisted = live.filter((ref) => !whole.includes(ref))
          const gone = whole.filter((ref) => !live.includes(ref))
          const which = `the listing of stream ${JSON.stringify(stream)}`
          check(
            unlisted.length === 0,
            `${which} leaves out ${unlisted.length} of the ${live.length} live objects, among them ${unlisted[0]}`
          )
          check(gone.length === 0, `${which} names ${gone.length} objects that are not live in the log, among them ${gone[0]}`)
          // Asked before any stop is tried: resumed, such a listing would fail as one whose connector goes on wrongly from a cursor.
          const repeated = [...new Set(whole.filter((ref, index) => whole.indexOf(ref) !== index))]
          check(
            repeated.length === 0,
            `${which} names ${repeated.length} objects more than once, among them ${repeated[0]}: a listing names each object once`
          )
          for (let stopAfter = 1; stopAfter < pages.length; stopAfter++) {
            resumable = true
            const before = pages.slice(0, stopAfter)
            const after = await listedPages(bench, subject, listing, stream, before.at(-1)?.cursor ?? null)
            const stopped = `${which}, stopped after page ${stopAfter} of ${pages.length} and resumed,`
            // The comparison below takes each object once, so a listing that begins again from its start would pass it.
            const named = before.flatMap(({ ids }) => ids.map(refName))
            const again = after.flatMap(({ ids }) => ids.map(refName)).filter((ref) => named.includes(ref))
            const repeats = `names again ${again.length} objects that the pages before it named, among them ${again[0]}`
            check(again.length === 0, `${stopped} ${repeats}: a listing goes on from the cursor it is handed`)
            const resumed = [...new Set([...before, ...after].flatMap(({ ids }) => ids.map(refName)))].sort()
            checkSame(resumed, whole, stopped, "one whole listing")
          }
          const last = pages.at(-1)
          if (last === undefined) continue
          // A page that names nothing counts as one: whoever goes on from the cursor of each page it is handed would never be done.
          const beyond = await listedPages(bench, subject, listing, stream, last.cursor)
          const rule = "a listing goes on after the page whose cursor it is handed, and after the last there is none"
          check(beyond.length === 0, `${which}, handed the cursor of its last page, yields ${beyond.length} pages: ${rule}`)
        }
        check(resumable, "no listing of the recorded source spans two pages, so stopping between pages cannot be tried")
      }))
  }

  if (fetched !== undefined) {
    test("asked by id, answers with the version the log holds, a deletion or a disappearance, and adds nothing", () =>
      onBench(at, async (bench) => {
        // A section that names no object would pass whatever the connector answers, one that always rejects included.
        const named = fetched.live.length + fetched.deleted.length + fetched.hidden.length
        check(named > 0, "the recorded source names no object to ask for by id")
        await syncAll(bench, subject)
        const { added, failures, versions } = await askById(bench, subject, fetched)
        check(failures === 0, `asking for the recorded objects by id reported ${failures} of them as failed`)
        for (const { source, objectId, sourceVersion } of fetched.live) {
          const head = readHead(bench.db, { accountId: bench.accountId, source, objectId })
          const found = head?.op === "upsert" ? head.sourceVersion : (head?.op ?? "nothing")
          check(
            found === sourceVersion,
            `asked for by id, the newest version of ${source} object ${objectId} is ${found}, not ${sourceVersion}`
          )
        }
        const removals = checkRemoved(bench, fetched.deleted, "tombstone") + checkRemoved(bench, fetched.hidden, "absent")
        const rule = "an object that is still there comes back as the version the sync stored"
        check(added === removals, `asking by id added ${added} events for ${removals} removals: ${rule}`)
        // The log held each of these as its newest version before anything was asked, so only the reading shows that it was answered.
        for (const { source, objectId, sourceVersion } of fetched.live) {
          const answered = versions.get(objectId)
          const said = `the connector answered for ${source} object ${objectId} with ${answered ?? "nothing"}`
          check(answered === sourceVersion, `asked for by id, ${said}, not with version ${sourceVersion}`)
        }
      }))
  }
}
