import path from "node:path"
import type { SourceName } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import type { CodeCommit, CodeEntry, CodeReader, Connector } from "../../src/connectors/contract"
import {
  AuthFailedError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import { CONNECTORS } from "../../src/connectors/registry"
import {
  BATCH_BYTES,
  BATCH_FILES,
  CODE_BLOCKED_MS,
  CODE_EVERY_MS,
  codeHandlers,
  isReadCode,
  MOST_BYTES,
  MOST_FILE_BYTES,
  MOST_FILES,
  queueCode,
  settleCode,
  type CodeSeams
} from "../../src/ingest/code"
import { drain, runDue } from "../../src/ingest/jobs"
import { createAccountStops, RUN_LIMIT_MS } from "../../src/ingest/syncJob"
import { setAccountStatus } from "../../src/store/accounts"
import { openCodeStore } from "../../src/store/code"
import { createTestPlatform } from "../../src/testing/index"
import { insertManagedAccount, saveAccountConfig, saveCheckAnswer } from "../../src/store"
import { tempDir } from "../store/support"
import { afterMs, at, openBench, SCRIPTED_PERSON } from "./support"

const OWN = "01JE0ACCT0000000000000000A"
const LEDGER = { accountId: OWN, repositoryId: "7001" }

/** A file of the scripted repository, whose content is told by one letter. */
function entry(name: string, letter: string, bytes = 10): CodeEntry {
  return { path: name, blob: letter.repeat(40), bytes }
}

/** What the scripted repository holds, which a test changes as it goes. */
interface Repository {
  commit: string
  files: CodeEntry[] | null
  /** A failure thrown by the next request of a kind. */
  fails: Partial<Record<"newest" | "files" | "texts", Error>>
  /** Until when the source asks the reads to hold back. */
  hold: string | null
  /** Called as the texts of a batch are on their way. */
  onTexts(): void
}

/** A bench with an account of GitHub's that chose one repository, and the job that copies its code from a scripted reader. */
function desk({ on = true, containers = ["7001"] }: { on?: boolean; containers?: string[] } = {}) {
  const bench = openBench()
  const code = openCodeStore({ file: path.join(tempDir(), "code.db"), logger: bench.logger })
  onTestFinished(() => code.close())
  const repository: Repository = {
    commit: "1",
    files: [entry("src/a.ts", "a"), entry("src/b.ts", "b")],
    fails: {},
    hold: null,
    onTexts: () => {}
  }
  const asked: string[] = []
  const failing = (kind: keyof Repository["fails"]): void => {
    const failure = repository.fails[kind]
    repository.fails[kind] = undefined
    if (failure !== undefined) throw failure
  }
  const reader: CodeReader = {
    async newest(container) {
      asked.push(`newest ${container}`)
      failing("newest")
      if (repository.commit === "") return null
      return {
        name: `tallybrook/repo-${container}`,
        url: "https://github.example/x",
        visibility: "private",
        branch: "main",
        commit: repository.commit.repeat(40),
        committedAt: at(0),
        containerRef: "R",
        filesRef: "T"
      } satisfies CodeCommit
    },
    async files() {
      asked.push("files")
      failing("files")
      return repository.files
    },
    async texts(_commit, blobs) {
      asked.push(`texts ${blobs.map((blob) => blob[0]).join("")}`)
      failing("texts")
      repository.onTexts()
      return blobs.map((blob) => ({ blob, text: `text of ${blob[0]}` }))
    },
    holdUntil: () => repository.hold
  }
  const connector: Connector = {
    source: "github",
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 },
    check: () => Promise.reject(new Error("no check is made here")),
    streams: () => Promise.resolve([]),
    async *sync() {},
    code: reader
  }
  const settings = { "sources.endpoints": {}, "sources.code": on }
  const told: string[] = []
  const seams: CodeSeams = {
    ...createTestPlatform({ clock: bench.clock, random: bench.random, logger: bench.logger }),
    db: bench.db,
    connectors: { ...CONNECTORS, github: { ...CONNECTORS.github, build: () => connector } },
    settings: () => settings,
    stops: createAccountStops(),
    code,
    onChanged: (accountId) => void told.push(accountId)
  }
  const handlers = codeHandlers(seams)
  connected("github", OWN, containers)

  function connected(source: SourceName, id: string, chosen: string[]): void {
    const config = { containers: chosen, since: null, options: {} }
    insertManagedAccount(bench.db, { id, source, label: source, config, status: "connected", createdAt: at(0) })
    saveCheckAnswer(bench.db, id, {
      at: at(0),
      identity: SCRIPTED_PERSON,
      answer: { problem: null, missing: [], containers: [], expiresAt: null }
    })
    saveAccountConfig(bench.db, id, config, [])
  }
  return {
    bench,
    seams,
    code,
    repository,
    settings,
    told,
    connected,
    /** What the source was asked since this was last asked. */
    asked: () => asked.splice(0),
    queue: () => queueCode(seams, OWN),
    /** Runs what is due to its end, as the background work does. */
    run: () => drain(bench, handlers),
    runOne: () => runDue(bench, handlers, { limit: 1 }),
    jobs: () => bench.db.all<{ key: string; runAt: string }>("SELECT key, run_at AS runAt FROM job WHERE kind = 'code' ORDER BY key"),
    standing: () => code.standings(OWN)[0]
  }
}

describe("which files are read", () => {
  test.each([
    "src/main.ts",
    "README.md",
    "Makefile",
    "config/app.yaml",
    ".github/workflows/ci.yml",
    ".env.example",
    "src/environment.ts",
    "src/monkey.ts",
    "docs/keyboard.md"
  ])("%s is", (name) => {
    expect(isReadCode({ path: name, bytes: 100 })).toBe(true)
  })

  // A picture or an archive holds no text, a lock file says nothing a person wrote, and a file of keys must reach no model.
  test.each([
    "docs/logo.PNG",
    "assets/font.woff2",
    "build/app.wasm",
    "data/app.sqlite",
    "dist/app.min.js",
    "dist/app.js.map",
    "pnpm-lock.yaml",
    "web/package-lock.json",
    "Cargo.lock",
    "vendor/node_modules/zod/index.js",
    ".env",
    "deploy/.env.production",
    "certs/server.pem",
    "certs/server.key",
    ".npmrc",
    "home/.netrc",
    ".aws/credentials",
    "keys/id_ed25519"
  ])("%s is not", (name) => {
    expect(isReadCode({ path: name, bytes: 100 })).toBe(false)
  })

  test("a file of 200,000 bytes is, and one of a byte more or of none is not", () => {
    expect(MOST_FILE_BYTES).toBe(200_000)
    expect([200_000, 200_001, 0].map((bytes) => isReadCode({ path: "a.ts", bytes }))).toEqual([true, false, false])
  })
})

describe("asking for the code", () => {
  test("queues one job for each repository the account chose", () => {
    const { queue, jobs } = desk({ containers: ["7001", "7002"] })

    queue()

    expect(jobs()).toEqual([
      { key: `${OWN}:7001`, runAt: afterMs(0) },
      { key: `${OWN}:7002`, runAt: afterMs(0) }
    ])
  })

  test("queues none while the setting is off, while the account is paused, and for an account of another source", () => {
    const off = desk({ on: false })
    off.queue()
    const paused = desk()
    setAccountStatus(paused.bench.db, OWN, "paused")
    paused.queue()
    const other = desk()
    other.connected("linear", "01JE0ACCT0000000000000000B", ["7001"])
    queueCode(other.seams, "01JE0ACCT0000000000000000B")

    expect([off.jobs(), paused.jobs(), other.jobs()]).toEqual([[], [], []])
  })
})

describe("copying a repository's code", () => {
  test("reads the newest commit, its files and their texts, and makes that the copy that is searched", async () => {
    const { queue, run, asked, code, standing, told, repository } = desk()
    repository.files = [entry("src/a.ts", "a"), entry("logo.png", "b"), entry("src/c.ts", "c"), entry("src/copy.ts", "a")]
    queue()

    expect(await run()).toEqual({ done: 1, failed: 0 })

    // The picture is never asked for, and one content two files share is asked for once.
    expect(asked()).toEqual(["newest 7001", "files", "texts ac"])
    expect(code.copies()).toMatchObject([{ ...LEDGER, name: "tallybrook/repo-7001", commit: "1".repeat(40), committedAt: at(0) }])
    expect(standing()).toEqual({ ...LEDGER, committedAt: at(0), files: 3, checkedAt: afterMs(0), reading: null, error: null })
    expect(told).toEqual([OWN])
  })

  test("looks for a newer commit every five minutes, and reads nothing while there is none", async () => {
    const { bench, queue, run, asked, jobs, standing } = desk()
    queue()
    await run()
    asked()
    expect([CODE_EVERY_MS, jobs()]).toEqual([300_000, [{ key: `${OWN}:7001`, runAt: afterMs(300_000) }]])

    bench.clock.advance(299_999)
    await run()
    expect(asked()).toEqual([])
    bench.clock.advance(1)
    await run()

    expect(asked()).toEqual(["newest 7001"])
    expect(standing()?.checkedAt).toBe(afterMs(300_000))
  })

  test("reads of a newer commit only the contents it does not hold, and drops those the commit has no more", async () => {
    const { bench, queue, run, asked, code, repository } = desk()
    queue()
    await run()
    asked()

    repository.commit = "2"
    repository.files = [entry("src/a.ts", "a"), entry("src/new.ts", "c")]
    bench.clock.advance(CODE_EVERY_MS)
    await run()

    expect(asked()).toEqual(["newest 7001", "files", "texts c"])
    expect(code.copies()).toMatchObject([{ commit: "2".repeat(40) }])
    expect(
      code.missing(
        LEDGER,
        ["a", "b", "c"].map((letter) => letter.repeat(40))
      )
    ).toEqual(["b".repeat(40)])
  })

  test("holds no copy of a repository nothing was committed to, and says that it was asked", async () => {
    const { queue, run, code, standing, repository, jobs } = desk()
    repository.commit = ""
    queue()

    await run()

    expect([code.copies(), standing()?.checkedAt]).toEqual([[], afterMs(0)])
    expect(jobs()).toEqual([{ key: `${OWN}:7001`, runAt: afterMs(300_000) }])
  })

  test("asks for 100 contents at a time, and for fewer where they pass a megabyte", async () => {
    const { queue, run, repository, asked } = desk()
    const files = (count: number, bytes: number): CodeEntry[] =>
      Array.from({ length: count }, (_, index) => ({
        path: `src/${index}.ts`,
        blob: `${bytes}`[0] + String(index).padStart(39, "0"),
        bytes
      }))
    const batches = (): number[] => asked().flatMap((request) => (request.startsWith("texts ") ? [request.length - "texts ".length] : []))

    repository.files = files(101, 10)
    queue()
    await run()
    expect([BATCH_FILES, batches()]).toEqual([100, [100, 1]])

    repository.commit = "2"
    repository.files = files(12, 200_000)
    queue()
    await run()
    expect([BATCH_BYTES, batches()]).toEqual([1_000_000, [5, 5, 2]])
  })

  test("is no content of any log", async () => {
    const { bench, queue, run } = desk()
    queue()

    await run()

    expect(bench.logger.records).toMatchObject([
      { scope: "ingest", event: "code_run", fields: { accountId: OWN, outcome: "current", files: 2, left: 0, durationMs: 0 } }
    ])
    bench.logger.assertNoContent(["src/a.ts", "text of", "tallybrook"])
  })
})

describe("a reading that takes more than one run", () => {
  /** A repository of 101 files, whose reading takes two requests. */
  function large() {
    const own = desk()
    own.repository.files = Array.from({ length: 101 }, (_, index) => ({
      path: `${index}.ts`,
      blob: index.toString(16).padStart(40, "0"),
      bytes: 1
    }))
    own.queue()
    return own
  }

  test("ends its run after 20 seconds and goes on at once, with the commit it began with", async () => {
    const { bench, runOne, asked, repository, standing, code } = large()
    repository.onTexts = () => bench.clock.advance(RUN_LIMIT_MS)

    await runOne()
    expect(asked().slice(0, 2)).toEqual(["newest 7001", "files"])
    expect([code.copies(), standing()]).toMatchObject([[], { committedAt: null, reading: { done: 100, total: 101 } }])

    // The next run asks for nothing twice: a commit made meanwhile is read once this one is whole.
    repository.commit = "2"
    await runOne()
    expect(asked()).toHaveLength(1)
    expect(code.copies()).toMatchObject([{ commit: "1".repeat(40) }])
  })

  test("goes on within its run at 19,999 ms", async () => {
    const { bench, runOne, repository, code } = large()
    repository.onTexts = () => bench.clock.advance(RUN_LIMIT_MS - 1)

    await runOne()

    expect(code.copies()).toHaveLength(1)
  })

  test("holds back for as long as the source's own pace asks, and then goes on", async () => {
    const { bench, run, asked, repository, code, jobs } = large()
    repository.hold = afterMs(90_000)

    await run()
    expect(jobs()).toEqual([{ key: `${OWN}:7001`, runAt: afterMs(90_000) }])
    asked()
    repository.hold = null
    bench.clock.advance(90_000)
    await run()

    expect(asked()).toHaveLength(1)
    expect(code.copies()).toHaveLength(1)
  })

  test("asks for the commit again in a core that started since, and only for the contents still missing", async () => {
    const { bench, seams, runOne, asked, repository, code } = large()
    repository.onTexts = () => bench.clock.advance(RUN_LIMIT_MS)
    await runOne()
    asked()

    await runDue(bench, codeHandlers(seams), { limit: 1 })

    expect(asked().map((request) => request.split(" ")[0])).toEqual(["newest", "files", "texts"])
    expect(code.copies()).toHaveLength(1)
  })
})

describe("a repository too large to read", () => {
  test.each<[string, (count: number) => CodeEntry[] | null, number, string | null]>([
    [
      "60,000 files",
      (count) => Array.from({ length: count }, (_, index) => ({ path: `${index}.ts`, blob: "a".repeat(40), bytes: 1 })),
      60_000,
      null
    ],
    [
      "60,001 files",
      (count) => Array.from({ length: count }, (_, index) => ({ path: `${index}.ts`, blob: "a".repeat(40), bytes: 1 })),
      60_001,
      "too_large"
    ],
    [
      "300 MB",
      (count) => Array.from({ length: count }, (_, index) => ({ path: `${index}.ts`, blob: "a".repeat(40), bytes: 200_000 })),
      1_500,
      null
    ],
    [
      "more than 300 MB",
      (count) => Array.from({ length: count }, (_, index) => ({ path: `${index}.ts`, blob: "a".repeat(40), bytes: 200_000 })),
      1_501,
      "too_large"
    ],
    ["more files than the source lists", () => null, 0, "too_large"]
  ])("is one of %s: %s", async (_label, files, count, error) => {
    const { queue, run, repository, standing } = desk()
    repository.files = files(count)
    queue()

    await run()

    expect([MOST_FILES, MOST_BYTES, standing()?.error ?? null]).toEqual([60_000, 300_000_000, error])
  })
})

describe("a reading that fails", () => {
  test.each<[string, Error, string]>([
    ["the token may not read the code", new ForbiddenError(), "forbidden"],
    ["the repository is gone", new StreamGoneError(), "stream_gone"],
    ["a reply does not fit", new SchemaDriftError("tree"), "schema_drift"]
  ])("because %s says why and is tried again after an hour, or at once when the user asks", async (_label, failure, error) => {
    const { bench, queue, run, asked, repository, standing, jobs, code } = desk()
    repository.fails.newest = failure
    queue()
    await run()

    expect(standing()).toMatchObject({ committedAt: null, error })
    expect([CODE_BLOCKED_MS, jobs()]).toEqual([3_600_000, [{ key: `${OWN}:7001`, runAt: afterMs(3_600_000) }]])
    asked()
    bench.clock.advance(1_000)
    queue()
    await run()

    expect(code.copies()).toHaveLength(1)
    expect(standing()?.error).toBeNull()
  })

  test("because the source does not answer is tried again after five minutes, and says nothing meanwhile", async () => {
    const { queue, run, repository, standing, jobs } = desk()
    repository.fails.files = new UnavailableError()
    queue()

    await run()

    expect([standing()?.error ?? null, jobs()]).toEqual([null, [{ key: `${OWN}:7001`, runAt: afterMs(300_000) }]])
  })

  test("because the source limits requests waits until it said, and so does every other read of the account's code", async () => {
    const { bench, queue, run, asked, repository, jobs } = desk({ containers: ["7001", "7002"] })
    repository.fails.newest = new RateLimitedError(Date.parse(afterMs(120_000)))
    queue()

    await run()

    expect(asked()).toEqual(["newest 7001"])
    expect(jobs().map(({ runAt }) => runAt)).toEqual([afterMs(120_000), afterMs(120_000)])
    bench.clock.advance(120_000)
    await run()
    expect(asked().filter((request) => request.startsWith("newest"))).toEqual(["newest 7001", "newest 7002"])
  })

  test.each<[string, Error]>([
    ["is refused", new AuthFailedError()],
    ["is not held", new SecretNotHeldError("token")]
  ])("because the credential %s waits for another credential: nothing asks by itself", async (_label, failure) => {
    const { queue, run, repository, jobs } = desk()
    repository.fails.newest = failure
    queue()

    await run()

    expect(jobs()).toEqual([])
  })

  test("asks nothing with a credential the last check found refused", async () => {
    const { bench, queue, run, asked } = desk()
    const answer = { problem: "auth_failed" as const, missing: [], containers: [], expiresAt: null }
    saveCheckAnswer(bench.db, OWN, { at: at(0), identity: SCRIPTED_PERSON, answer })
    queue()

    await run()

    expect(asked()).toEqual([])
  })
})

describe("code that is no longer to be read", () => {
  test.each<[string, (own: ReturnType<typeof desk>) => void]>([
    ["the setting is turned off", ({ settings }) => void (settings["sources.code"] = false)],
    ["the account is paused", ({ bench }) => setAccountStatus(bench.db, OWN, "paused")],
    [
      "the repository is chosen no more",
      ({ bench }) => saveAccountConfig(bench.db, OWN, { containers: ["7002"], since: null, options: {} }, [])
    ],
    ["the account's reads are called off", ({ seams }) => seams.stops.stop(OWN)]
  ])("because %s while a batch was on its way is not kept, and no run follows", async (_label, change) => {
    const own = desk()
    own.repository.onTexts = () => change(own)
    own.queue()

    await own.run()

    expect(own.code.missing(LEDGER, ["a".repeat(40)])).toEqual(["a".repeat(40)])
    expect([own.code.copies(), own.jobs()]).toEqual([[], []])
  })

  test("is not installed where the copy was erased while a batch was on its way: it is read again", async () => {
    const { queue, run, code, repository, asked } = desk()
    repository.files = Array.from({ length: 101 }, (_, index) => ({
      path: `${index}.ts`,
      blob: index.toString(16).padStart(40, "0"),
      bytes: 1
    }))
    let batches = 0
    repository.onTexts = () => {
      batches += 1
      if (batches === 2) code.keepOnly([])
    }
    queue()

    await run()

    // The first hundred went with the copy, and were asked for once more.
    expect(asked().filter((request) => request.startsWith("texts"))).toHaveLength(3)
    expect(code.standings(OWN)).toMatchObject([{ files: 101, reading: null }])
  })
})

describe("settling the copies", () => {
  /** A desk whose one repository is copied. */
  async function copied() {
    const own = desk()
    own.queue()
    await own.run()
    own.bench.db.run("DELETE FROM job")
    return own
  }

  test("keeps those of the repositories an account reads, asks for their newest commit and logs nothing", async () => {
    const { bench, seams, code, jobs } = await copied()
    const logged = bench.logger.records.length

    settleCode(seams)

    expect([code.copies().length, jobs().length, bench.logger.records.length]).toEqual([1, 1, logged])
  })

  test("keeps that of a paused account, and asks for nothing", async () => {
    const { bench, seams, code, jobs } = await copied()
    setAccountStatus(bench.db, OWN, "paused")

    settleCode(seams)

    expect([code.copies().length, jobs()]).toEqual([1, []])
  })

  test.each<[string, (own: ReturnType<typeof desk>) => void]>([
    ["the setting is off", ({ settings }) => void (settings["sources.code"] = false)],
    ["its account is on its way out", ({ bench }) => setAccountStatus(bench.db, OWN, "disconnected")],
    ["its account is gone", ({ bench }) => void bench.db.run("DELETE FROM source_account WHERE id = ?", OWN)],
    ["it is chosen no more", ({ bench }) => saveAccountConfig(bench.db, OWN, { containers: [], since: null, options: {} }, [])]
  ])("erases a copy once %s, and logs how many", async (_label, change) => {
    const own = await copied()
    change(own)

    settleCode(own.seams)

    expect(own.code.copies()).toEqual([])
    expect(own.bench.logger.records.at(-1)).toMatchObject({ scope: "ingest", event: "code_erased", fields: { repositories: 1 } })
  })
})
