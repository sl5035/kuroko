import { describe, expect, test } from "vitest"
import { MemoryLogger } from "../../src/testing/index"

describe("MemoryLogger", () => {
  test("keeps every record in order, at every level, as it was given", () => {
    const logger = new MemoryLogger()
    logger.debug("ingest", "queued", { count: 2 })
    logger.info("ingest", "appended", { id: "evt_1", ok: true, none: null })
    logger.warn("http", "refused")
    logger.error("store", "failed", { error: "KurokoError" })

    expect(logger.records).toEqual([
      { level: "debug", scope: "ingest", event: "queued", fields: { count: 2 } },
      { level: "info", scope: "ingest", event: "appended", fields: { id: "evt_1", ok: true, none: null } },
      { level: "warn", scope: "http", event: "refused", fields: {} },
      { level: "error", scope: "store", event: "failed", fields: { error: "KurokoError" } }
    ])
  })

  test("starts empty, and separate loggers keep separate records", () => {
    const first = new MemoryLogger()
    const second = new MemoryLogger()
    first.info("a", "b")

    expect(first.records).toHaveLength(1)
    expect(second.records).toEqual([])
  })

  test("throws from the next record a test names, once, in place of keeping it, and keeps the records before and after it", () => {
    const logger = new MemoryLogger()
    const failure = new Error("the log could not be written")
    logger.failNext(({ scope, fields }) => scope === "live" && fields.chip === "opened", failure)
    logger.info("live", "suggestion", { chip: "dismissed" })

    expect(() => logger.info("live", "suggestion", { chip: "opened" })).toThrow(failure)
    logger.info("live", "suggestion", { chip: "opened" })

    expect(logger.records.map(({ fields }) => fields.chip)).toEqual(["dismissed", "opened"])
  })

  test("does not redact, so a test can see exactly what the code tried to log", () => {
    const logger = new MemoryLogger()
    const header = `Bearer ${"Fixture0".repeat(5)}`
    logger.info("http", "sent", { header })

    expect(logger.records[0]?.fields.header).toBe(header)
  })
})

describe("MemoryLogger.assertNoContent", () => {
  const SAID = "The launch moves to Friday"

  test("passes when no record holds any sample", () => {
    const logger = new MemoryLogger()
    logger.info("live", "segment_final", { meetingId: "m_1", words: 5, durationMs: 1_840 })

    expect(() => logger.assertNoContent([SAID, "Priya Raman", "launch"])).not.toThrow()
    expect(() => new MemoryLogger().assertNoContent([SAID])).not.toThrow()
  })

  test("throws when a field holds a sample, naming the record and the sample", () => {
    const logger = new MemoryLogger()
    logger.info("live", "segment_final", { words: 5 })
    logger.warn("answer", "check_failed", { excerpt: `heard: ${SAID}.` })

    expect(() => logger.assertNoContent(["unrelated sample", SAID])).toThrow(
      'the log record answer/check_failed contains the sample "The launch moves to Friday"'
    )
  })

  test("ignores case", () => {
    const logger = new MemoryLogger()
    logger.info("live", "segment_final", { text: "THE LAUNCH MOVES TO FRIDAY" })

    expect(() => logger.assertNoContent(["the launch moves"])).toThrow(/contains the sample/)
    expect(() => logger.assertNoContent(["LAUNCH"])).toThrow(/contains the sample/)
  })

  test.each([
    ["the scope", (logger: MemoryLogger) => logger.info(`scope ${SAID}`, "event")],
    ["the event", (logger: MemoryLogger) => logger.info("scope", `event ${SAID}`)],
    ["a field's name", (logger: MemoryLogger) => logger.info("scope", "event", { [SAID]: 1 })],
    ["a record at the debug level", (logger: MemoryLogger) => logger.debug("scope", "event", { text: SAID })]
  ])("finds a sample in %s", (_label, log) => {
    const logger = new MemoryLogger()
    log(logger)

    expect(() => logger.assertNoContent([SAID])).toThrow(/contains the sample/)
  })

  test("finds a sample that holds quotes, a line break or a backslash", () => {
    const sample = 'She said "ship it"\nthen left C:\\builds'
    const logger = new MemoryLogger()
    logger.info("live", "segment_final", { text: `Before. ${sample} After.` })

    expect(() => logger.assertNoContent([sample])).toThrow(/contains the sample/)
  })

  test("finds a number written out in a sample", () => {
    const logger = new MemoryLogger()
    logger.info("live", "segment_final", { amount: 48_250 })

    expect(() => logger.assertNoContent(["48250"])).toThrow(/contains the sample/)
  })

  test("skips samples of three characters or fewer, which would match by accident", () => {
    const logger = new MemoryLogger()
    logger.info("live", "segment_final", { text: "yes, ok" })

    expect(() => logger.assertNoContent(["yes", "ok", ""])).not.toThrow()
    expect(() => logger.assertNoContent(["yes,"])).toThrow(/contains the sample/)
  })

  test("does not take the level, or the words a record is built from, for content", () => {
    const logger = new MemoryLogger()
    logger.error("live", "segment_final", { words: 5 })

    expect(() => logger.assertNoContent(["error", "level", "scope", "event", "fields"])).not.toThrow()
  })
})
