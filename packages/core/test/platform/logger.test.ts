import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { errorFields, fileLogger, LogWriteError, redact, type FileLogger, type FileLoggerOptions } from "../../src/platform/logger"
import { memorySecrets } from "../../src/platform/secrets"
import { FakeClock } from "../../src/testing/index"
import { fileMode, logRecords, ownTempHome } from "./support"

// Key-shaped fixtures are assembled here, so that no file in the repository holds anything a secret scanner would flag.
const TAIL = "Fixture0".repeat(5)
// Keys with no shape of their own: two providers issue bare hexadecimal, as a commit or a content hash also is.
const HEX_32 = "0123456789abcdef".repeat(2)
const HEX_40 = "fedcba9876543210".repeat(2) + "01234567"
const VOYAGE_KEY = `pa-${TAIL}`

function logFile(): string {
  return ownTempHome().paths.coreLog
}

function open(file: string, options: Partial<FileLoggerOptions> = {}): FileLogger {
  return fileLogger({ path: file, clock: new FakeClock(), secrets: memorySecrets(), ...options })
}

/** The `n` field of each line in a file: which of the numbered lines ended up there. */
function numbers(file: string): unknown[] {
  return logRecords(file).map((record) => (typeof record === "object" && record !== null && "n" in record ? record.n : undefined))
}

/** The line a logger at the default start time writes for `info("s", "e", { n })`, which is the same length for every digit. */
function numberedLine(n: number): string {
  return `{"t":"2025-01-01T00:00:00.000Z","level":"info","scope":"s","event":"e","n":${n}}\n`
}

const LINE_BYTES = Buffer.byteLength(numberedLine(0))

async function logNumbered(file: string, count: number, options: Partial<FileLoggerOptions>): Promise<void> {
  const logger = open(file, options)
  for (let n = 0; n < count; n++) logger.info("s", "e", { n })
  await logger.close()
}

describe("fileLogger", () => {
  test("writes one JSON object per line: time, level, scope, event, then the fields", async () => {
    const file = logFile()
    const clock = new FakeClock()
    const logger = open(file, { clock })
    logger.info("ingest", "appended", { count: 3, id: "evt_1", ok: true, none: null, absent: undefined })
    clock.advance(1_500)
    logger.warn("http", "refused")
    await logger.close()

    expect(fs.readFileSync(file, "utf8").split("\n")).toEqual([
      '{"t":"2025-01-01T00:00:00.000Z","level":"info","scope":"ingest","event":"appended","count":3,"id":"evt_1","ok":true,"none":null}',
      '{"t":"2025-01-01T00:00:01.500Z","level":"warn","scope":"http","event":"refused"}',
      ""
    ])
  })

  test("keeps lines in the order they were logged", async () => {
    const file = logFile()
    const logger = open(file)
    for (let n = 0; n < 300; n++) logger.info("s", "e", { n })
    await Promise.resolve()
    for (let n = 300; n < 600; n++) logger.info("s", "e", { n })
    await logger.close()

    expect(numbers(file)).toEqual(Array.from({ length: 600 }, (_, n) => n))
  })

  test("writes a text field with a line break on one line", async () => {
    const file = logFile()
    const logger = open(file)
    logger.info("s", "e", { label: "first\nsecond" })
    await logger.close()

    expect(logRecords(file)).toEqual([expect.objectContaining({ label: "first\nsecond" })])
  })

  test("writes info and above unless told otherwise", async () => {
    const levelsWritten = async (level?: "debug" | "error"): Promise<unknown[]> => {
      const file = logFile()
      const logger = open(file, { level })
      logger.debug("s", "e")
      logger.info("s", "e")
      logger.warn("s", "e")
      logger.error("s", "e")
      await logger.close()
      return logRecords(file).map((record) =>
        typeof record === "object" && record !== null && "level" in record ? record.level : undefined
      )
    }

    expect(await levelsWritten()).toEqual(["info", "warn", "error"])
    expect(await levelsWritten("debug")).toEqual(["debug", "info", "warn", "error"])
    expect(await levelsWritten("error")).toEqual(["error"])
  })

  test("creates the file for its owner only, before anything is logged", async () => {
    const file = logFile()
    const logger = open(file)

    expect(fileMode(file)).toBe("600")
    await logger.close()
  })

  test("tightens an existing file that others could read, and adds to it", async () => {
    const file = logFile()
    fs.writeFileSync(file, numberedLine(0))
    fs.chmodSync(file, 0o644)
    const logger = open(file)
    logger.info("s", "e", { n: 1 })
    await logger.close()

    expect(fileMode(file)).toBe("600")
    expect(numbers(file)).toEqual([0, 1])
  })

  test("creates a missing folder for its owner only", async () => {
    const folder = path.join(ownTempHome().home, "fresh", "logs")
    const logger = open(path.join(folder, "core.log"))
    await logger.close()

    expect(fileMode(folder)).toBe("700")
  })

  test("refuses to start on a path it cannot open", () => {
    const home = ownTempHome()
    const notAFolder = path.join(home.home, "blocker")
    fs.writeFileSync(notAFolder, "")

    expect(() => open(path.join(notAFolder, "core.log"))).toThrow(/ENOTDIR|EEXIST/)
  })

  test("starts a new file before a line would take the file past the limit, and moves the older files up", async () => {
    const file = logFile()
    await logNumbered(file, 8, { maxBytes: 3 * LINE_BYTES })

    expect(numbers(file)).toEqual([6, 7])
    expect(numbers(`${file}.1`)).toEqual([3, 4, 5])
    expect(numbers(`${file}.2`)).toEqual([0, 1, 2])
    expect([file, `${file}.1`, `${file}.2`].map(fileMode)).toEqual(["600", "600", "600"])
    expect(fs.statSync(`${file}.1`).size).toBe(3 * LINE_BYTES)
  })

  test("keeps only as many rotated files as asked, dropping the oldest", async () => {
    const file = logFile()
    await logNumbered(file, 8, { maxBytes: 2 * LINE_BYTES, keep: 2 })

    expect(numbers(file)).toEqual([6, 7])
    expect(numbers(`${file}.1`)).toEqual([4, 5])
    expect(numbers(`${file}.2`)).toEqual([2, 3])
    expect(fs.existsSync(`${file}.3`)).toBe(false)
  })

  test("keeps three rotated files unless told otherwise", async () => {
    const file = logFile()
    await logNumbered(file, 6, { maxBytes: LINE_BYTES })

    expect(numbers(file)).toEqual([5])
    expect([1, 2, 3].map((index) => numbers(`${file}.${index}`))).toEqual([[4], [3], [2]])
    expect(fs.existsSync(`${file}.4`)).toBe(false)
  })

  test("counts what an earlier run left in the file towards the limit", async () => {
    const file = logFile()
    await logNumbered(file, 2, { maxBytes: 3 * LINE_BYTES })
    const logger = open(file, { maxBytes: 3 * LINE_BYTES })
    logger.info("s", "e", { n: 2 })
    logger.info("s", "e", { n: 3 })
    await logger.close()

    expect(numbers(`${file}.1`)).toEqual([0, 1, 2])
    expect(numbers(file)).toEqual([3])
  })

  test("a line longer than the limit gets a file to itself", async () => {
    const file = logFile()
    await logNumbered(file, 3, { maxBytes: 10 })

    expect([file, `${file}.1`, `${file}.2`].map(numbers)).toEqual([[2], [1], [0]])
  })

  test("cuts keys out of every string it writes, and leaves other values alone", async () => {
    const file = logFile()
    const logger = open(file)
    logger.info(`scope sk-${TAIL}`, `event ghp_${TAIL}`, { header: `Bearer ${TAIL}`, count: 12, ok: false })
    await logger.close()

    expect(fs.readFileSync(file, "utf8")).not.toContain(TAIL)
    expect(logRecords(file)).toEqual([
      {
        t: "2025-01-01T00:00:00.000Z",
        level: "info",
        scope: "scope sk-Fixture0…",
        event: "event ghp_Fixt…",
        header: "Bearer Fixtur…",
        count: 12,
        ok: false
      }
    ])
  })

  test("replaces every secret it was given by the secret's name, wherever the value turns up and whatever its shape", async () => {
    const file = logFile()
    const secrets = memorySecrets({ "voyage.apiKey": VOYAGE_KEY, "assemblyai.apiKey": HEX_32, "deepgram.apiKey": HEX_40 })
    const logger = open(file, { secrets })
    logger.warn(`scope ${HEX_32}`, `event ${HEX_40}`, {
      bare: VOYAGE_KEY,
      json: `{"key":"${HEX_32}"}`,
      pair: `DEEPGRAM_API_KEY=${HEX_40}`,
      url: `wss://stream.example.invalid/v1/listen?token=${HEX_40}&model=fast`,
      header: `Authorization: ${HEX_32}`,
      twice: `${VOYAGE_KEY} and ${VOYAGE_KEY}`
    })
    await logger.close()

    const written = fs.readFileSync(file, "utf8")
    expect([VOYAGE_KEY, HEX_32, HEX_40].filter((key) => written.includes(key))).toEqual([])
    expect(logRecords(file)).toEqual([
      {
        t: "2025-01-01T00:00:00.000Z",
        level: "warn",
        scope: "scope [assemblyai.apiKey]",
        event: "event [deepgram.apiKey]",
        bare: "[voyage.apiKey]",
        json: '{"key":"[assemblyai.apiKey]"}',
        pair: "DEEPGRAM_API_KEY=[deepgram.apiKey]",
        url: "wss://stream.example.invalid/v1/listen?token=[deepgram.apiKey]&model=fast",
        header: "Authorization: [assemblyai.apiKey]",
        twice: "[voyage.apiKey] and [voyage.apiKey]"
      }
    ])
  })

  test("reads the secrets afresh for each line, so one set or replaced after the log was opened is cut too", async () => {
    const file = logFile()
    const secrets = memorySecrets()
    const logger = open(file, { secrets })
    logger.info("s", "e", { before: HEX_40 })
    secrets.set("deepgram.apiKey", HEX_40)
    logger.info("s", "e", { after: HEX_40 })
    secrets.set("deepgram.apiKey", HEX_32)
    logger.info("s", "e", { replaced: `${HEX_32} ${HEX_40}` })
    await logger.close()

    expect(logRecords(file)).toEqual([
      expect.objectContaining({ before: HEX_40 }),
      expect.objectContaining({ after: "[deepgram.apiKey]" }),
      expect.objectContaining({ replaced: `[deepgram.apiKey] ${HEX_40}` })
    ])
  })

  test("leaves a secret shorter than eight characters alone, since ordinary text would match it by accident", async () => {
    const file = logFile()
    const logger = open(file, { secrets: memorySecrets({ "short.one": "e", "short.seven": "segment", "long.eight": "segments" }) })
    logger.info("live", "segment_final", { label: "these segments ended" })
    await logger.close()

    expect(logRecords(file)).toEqual([
      { t: "2025-01-01T00:00:00.000Z", level: "info", scope: "live", event: "segment_final", label: "these [long.eight] ended" }
    ])
  })

  test("a field cannot replace the time, level, scope or event", async () => {
    const file = logFile()
    const logger = open(file)
    logger.info("live", "segment", { t: 12, level: "high", scope: "other", event: "other", kept: 1 })
    await logger.close()

    expect(logRecords(file)).toEqual([{ t: "2025-01-01T00:00:00.000Z", level: "info", scope: "live", event: "segment", kept: 1 }])
  })

  test("close writes out what was logged before it and drops what is logged after", async () => {
    const file = logFile()
    const logger = open(file)
    logger.info("s", "e", { n: 0 })
    const closing = logger.close()
    logger.info("s", "e", { n: 1 })
    await closing
    logger.info("s", "e", { n: 2 })

    expect(logger.close()).toBe(closing)
    await logger.close()
    expect(numbers(file)).toEqual([0])
  })

  test("counts the lines it could not write and says so when closed", async () => {
    const home = ownTempHome()
    const logger = open(home.paths.coreLog)
    fs.rmSync(home.paths.logsDir, { recursive: true })
    logger.info("s", "e", { n: 0 })
    logger.info("s", "e", { n: 1 })

    const failure: unknown = await logger.close().then(
      () => undefined,
      (err: unknown) => err
    )
    expect(failure).toBeInstanceOf(LogWriteError)
    expect(failure).toMatchObject({ message: `2 log lines could not be written to ${home.paths.coreLog}`, cause: { code: "ENOENT" } })
  })
})

describe("redact", () => {
  test.each([
    ["an OpenAI key", `sk-${TAIL}`, "sk-Fixture0…"],
    ["an OpenAI project key", `sk-proj-${TAIL}_${TAIL}`, "sk-proj-Fix…"],
    ["an Anthropic key", `sk-ant-api03-${TAIL}-${TAIL}`, "sk-ant-api0…"],
    ["a key of the desktop app's first service", `igpt_v1_${TAIL}`, "igpt_v1_Fixt…"],
    ["a bearer token", `Authorization: Bearer ${TAIL}.${TAIL}`, "Authorization: Bearer Fixtur…"],
    ["a bearer token in base64", `Bearer abcdefgh+${TAIL}/${TAIL}==`, "Bearer abcdef…"],
    ["a bearer token that starts with base64's own signs", `Bearer a+/b~c${TAIL}=`, "Bearer a+/b~c…"],
    ["a lower-case bearer token", `bearer ${TAIL}`, "bearer Fixtur…"],
    ["a token header", `Authorization: Token ${TAIL}`, "Authorization: Token Fixtur…"],
    ["a Google API key", `AIza${TAIL}`, "AIzaFixt…"],
    ["a Google access token", `ya29.${TAIL}.${TAIL}`, "ya29.Fixt…"],
    ["a Google refresh token", `1//${TAIL}`, "1//Fixt…"],
    ["a Google client secret", `GOCSPX-${TAIL}`, "GOCSPX-Fixt…"],
    ["a Slack bot token", `xoxb-1234-5678-${TAIL}`, "xoxb-1234…"],
    ["a Slack user token", `xoxp-${TAIL}`, "xoxp-Fixt…"],
    ["a Slack rotating token", `xoxe.xoxp-1-${TAIL}`, "xoxe.xoxp-1-Fi…"],
    ["a Slack app token", `xapp-1-${TAIL}`, "xapp-1-Fi…"],
    ["a GitHub token", `ghp_${TAIL}`, "ghp_Fixt…"],
    ["a GitHub app token", `ghs_${TAIL}`, "ghs_Fixt…"],
    ["a GitHub fine-grained token", `github_pat_${TAIL}_${TAIL}`, "github_pat_Fixt…"],
    ["a Linear API key", `lin_api_${TAIL}`, "lin_api_Fixt…"],
    ["a Linear OAuth token", `lin_oauth_${TAIL}`, "lin_oauth_Fixt…"],
    ["a Notion token", `secret_${TAIL}`, "secret_Fixt…"],
    ["a newer Notion token", `ntn_${TAIL}`, "ntn_Fixt…"]
  ])("cuts %s down to a stub", (_label, text, expected) => {
    expect(redact(text)).toBe(expected)
    expect(redact(`{"value":"${text}"}`)).toBe(`{"value":"${expected}"}`)
  })

  test("keeps the cases the desktop app's logger was tested with", () => {
    expect(redact("Authorization: Bearer igpt_v1_FixtureFixtureFixtureFixtTail0")).not.toContain("Tail0")
    expect(redact("key=sk-or-v1-0123456789abcdef01234567")).toBe("key=sk-or-v1-01…")
    expect(redact("nothing secret here")).toBe("nothing secret here")
  })

  test("replaces a secret it is given by the secret's name before it looks for shapes", () => {
    const secrets = memorySecrets({ "openai.apiKey": `sk-${TAIL}`, "deepgram.apiKey": HEX_40 })

    expect(redact(`first sk-${TAIL} then ${HEX_40} and ghp_${TAIL}`, secrets)).toBe(
      "first [openai.apiKey] then [deepgram.apiKey] and ghp_Fixt…"
    )
    expect(redact(HEX_40)).toBe(HEX_40)
  })

  test("cuts every key in a text that holds several", () => {
    expect(redact(`first ghp_${TAIL} then xoxb-${TAIL} and ghp_${TAIL}`)).toBe("first ghp_Fixt… then xoxb-Fixt… and ghp_Fixt…")
  })

  test.each(["secret_set", "secret_rotation_finished", "ntn_enabled", "lin_api_key_missing", "ghp_", "task-1234567890123", "xoxb-short"])(
    "leaves the ordinary text %s alone",
    (text) => {
      expect(redact(text)).toBe(text)
    }
  )
})

describe("errorFields", () => {
  class OutOfRangeError extends KurokoError {}

  test("gives the name and message of an error Kuroko raised", () => {
    expect(errorFields(new KurokoError("seed = -1 is not an integer"))).toEqual({
      error: "KurokoError",
      message: "seed = -1 is not an integer"
    })
    expect(errorFields(new OutOfRangeError("limit = 9 is outside [1, 5]"))).toEqual({
      error: "OutOfRangeError",
      message: "limit = 9 is outside [1, 5]"
    })
  })

  test("gives the name and message of any error named RpcError", () => {
    const err = Object.assign(new Error("method session.start needs a configured provider"), { name: "RpcError", code: "not_configured" })

    expect(errorFields(err)).toEqual({ error: "RpcError", message: "method session.start needs a configured provider" })
  })

  test("never gives the message of a foreign error, which can quote what it was given", () => {
    const said = "the launch moves to Friday"
    let caught: unknown
    try {
      JSON.parse(said)
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(SyntaxError)
    expect(caught).toMatchObject({ message: expect.stringContaining("the launch") })
    expect(errorFields(caught)).toStrictEqual({ error: "SyntaxError", code: undefined })
  })

  test("gives the code of a foreign error that has one", () => {
    const missing = path.join(ownTempHome().home, "absent.txt")
    let caught: unknown
    try {
      fs.readFileSync(missing)
    } catch (err) {
      caught = err
    }

    expect(errorFields(caught)).toStrictEqual({ error: "Error", code: "ENOENT" })
    expect(errorFields(Object.assign(new TypeError("boom"), { code: 1006 }))).toStrictEqual({ error: "TypeError", code: 1006 })
  })

  test("says only the type of a thrown value that is not an error", () => {
    expect(errorFields("the launch moves to Friday")).toStrictEqual({ error: "string", code: undefined })
    expect(errorFields(undefined)).toStrictEqual({ error: "undefined", code: undefined })
    expect(errorFields({ code: "E_CUSTOM", message: "the launch moves to Friday" })).toStrictEqual({ error: "object", code: "E_CUSTOM" })
    expect(errorFields({ code: { nested: true } })).toStrictEqual({ error: "object", code: undefined })
  })
})
