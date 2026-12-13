import fs from "node:fs"
import path from "node:path"
import { RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import packageJson from "../../package.json"
import { UsageError } from "../../src/cli/flags"
import { connectCore } from "../../src/client/index"
import { describeFailure, parseEntryArgs, runEntry } from "../../src/entry"
import { KurokoError } from "../../src/platform/errors"
import { memorySecrets } from "../../src/platform/secrets"
import { MIGRATIONS } from "../../src/store/index"
import { createTestPlatform, fakeLoopDelay } from "../../src/testing/index"
import { fakeProcess, runCommand } from "../cli/support"
import { ownTempHome, runProcess, temporary } from "../platform/support"
import { ownTestCore } from "../server/support"

const HEALTHY = {
  status: "ok",
  coreVersion: packageJson.version,
  uptimeMs: 0,
  schemaVersion: MIGRATIONS.length,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0, p99: 0 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: null,
  session: "idle",
  models: { answer: false, embedding: false },
  vectors: { embedded: 0, waiting: 0 },
  notes: { read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}

function ownHost(env?: Record<string, string | undefined>) {
  return fakeProcess({ homedir: ownTempHome().home, env })
}

/** The entry's arguments for a data folder, which must lie in the temporary directory: no test may point a core at real data. */
function homeFlag(folder: string): string[] {
  return ["--home", temporary(folder)]
}

describe("parseEntryArgs", () => {
  test("reads the data folder, and the vector extension when one is named", () => {
    expect(parseEntryArgs(["--home", "/data/kuroko"])).toEqual({ home: "/data/kuroko", devMethods: false, tmutil: true })
    expect(parseEntryArgs(["--vec-extension=/app/vec0.dylib", "--home=/data/kuroko"])).toEqual({
      home: "/data/kuroko",
      devMethods: false,
      tmutil: true,
      vecExtensionPath: "/app/vec0.dylib"
    })
  })

  test("reads --dev as the wish to serve the development methods, which are off without it", () => {
    expect(parseEntryArgs(["--home", "/data/kuroko", "--dev"])).toEqual({ home: "/data/kuroko", devMethods: true, tmutil: true })
    expect(parseEntryArgs(["--dev", "--home", "/data/kuroko"]).devMethods).toBe(true)
    expect(parseEntryArgs(["--home", "/data/kuroko"]).devMethods).toBe(false)
  })

  test("reads --no-tmutil as the wish that the core run no tmutil, which it runs without it", () => {
    expect(parseEntryArgs(["--home", "/data/kuroko", "--no-tmutil"])).toEqual({ home: "/data/kuroko", devMethods: false, tmutil: false })
    expect(parseEntryArgs(["--no-tmutil", "--dev", "--home", "/data/kuroko"]).tmutil).toBe(false)
  })

  test.each([
    [[], "--home is required"],
    [["--vec-extension", "/app/vec0.dylib"], "--home is required"],
    [["--home="], "--home needs a folder"],
    [["--home", "/data/kuroko", "--vec-extension="], "--vec-extension needs a path"],
    [["--home"], "an option is missing its value, or was given one it does not take"],
    [["--home", "/data/kuroko", "--dev=yes"], "an option is missing its value, or was given one it does not take"],
    [["--home", "/data/kuroko", "--no-tmutil=yes"], "an option is missing its value, or was given one it does not take"],
    [["--home", "/data/kuroko", "--wombat-value"], "unknown option"],
    [["--home", "/data/kuroko", "wombat-value"], "unexpected argument"]
  ])("%j is a usage error that says what is wrong without repeating what was given", (args, reason) => {
    expect(() => parseEntryArgs(args)).toThrow(UsageError)
    expect(() => parseEntryArgs(args)).toThrow(new RegExp(`^${reason}$`))
  })
})

describe("describeFailure", () => {
  test("gives the message of an error Kuroko raised itself", () => {
    expect(describeFailure(new KurokoError("setting language does not match its schema"))).toBe(
      "KurokoError: setting language does not match its schema"
    )
    expect(describeFailure(new RpcError("unavailable", "the connection is closed"))).toBe("RpcError: the connection is closed")
  })

  test("gives only the name and the code of any other error, whose message may quote anything", () => {
    const foreign = Object.assign(new Error("ENOENT: no such file, open '/Users/made-up/wombat-value'"), { code: "ENOENT" })

    expect(describeFailure(foreign)).toBe("Error (ENOENT)")
    expect(describeFailure(new TypeError("wombat-value is not a function"))).toBe("TypeError")
    expect(describeFailure("wombat-value")).toBe("string")
  })
})

// Every core these tests start runs on the test's doubles for seams: nothing here reads the clock or opens a real log.
describe("runEntry", () => {
  test.each(["SIGINT", "SIGTERM"] as const)(
    "serves a core on the folder it is given until %s arrives, then exits with 0",
    async (signal) => {
      const { home, paths } = ownTempHome()
      const host = ownHost()

      const exit = runEntry(homeFlag(home), host.io, createTestPlatform())
      await Promise.race([host.listening, exit])
      const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
      onTestFinished(() => client.close())
      const health = await client.call("health", {})
      host.signal(signal)

      expect(await exit).toBe(0)
      expect(health).toEqual(HEALTHY)
      expect(fs.existsSync(paths.socket)).toBe(false)
      expect(host.stderr()).toBe("")
    }
  )

  test("exits with 0 when the shutdown method stops its core", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()
    const exit = runEntry(homeFlag(home), host.io, createTestPlatform())
    await Promise.race([host.listening, exit])
    const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })

    await client.call("shutdown", {})

    expect(await exit).toBe(0)
    expect(host.stderr()).toBe("")
  })

  test("starts its core with the keys found in the environment, whatever secrets it was handed, and logs their number only", async () => {
    const { home } = ownTempHome()
    const host = ownHost({ OPENAI_API_KEY: "made-up-openai-key", DEEPGRAM_API_KEY: "made-up-deepgram-key", UNRELATED: "made-up-other" })
    const platform = createTestPlatform({ secrets: memorySecrets({ "slack.token": "made-up-token-handed-in" }) })
    const exit = runEntry(homeFlag(home), host.io, platform)
    await Promise.race([host.listening, exit])
    host.signal("SIGTERM")
    await exit

    expect(platform.logger.records.filter((record) => record.scope === "core")).toEqual([
      {
        level: "info",
        scope: "core",
        event: "ready",
        fields: {
          coreVersion: packageJson.version,
          schemaVersion: MIGRATIONS.length,
          vectorSearch: true,
          workerScript: false,
          secrets: 2,
          startMs: 0
        }
      },
      { level: "info", scope: "core", event: "stopped", fields: { uptimeMs: 0 } }
    ])
    platform.logger.assertNoContent(["made-up"])
  })

  test("hands its core the script its worker threads start from, and the core says in its ready line that it has one", async () => {
    const { home } = ownTempHome()
    const host = ownHost()
    const platform = createTestPlatform()
    const exit = runEntry(homeFlag(home), host.io, platform, path.join(home, "core.js"))
    await Promise.race([host.listening, exit])
    host.signal("SIGTERM")

    expect(await exit).toBe(0)
    expect(platform.logger.records.find((record) => record.event === "ready")?.fields).toMatchObject({ workerScript: true })
  })

  test("hands the vector extension it is given to the store", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()
    const platform = createTestPlatform()
    const exit = runEntry([...homeFlag(home), "--vec-extension", path.join(home, "missing-vec0.dylib")], host.io, platform)
    await Promise.race([host.listening, exit])
    const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
    onTestFinished(() => client.close())

    const health = await client.call("health", {})
    host.signal("SIGTERM")

    expect(await exit).toBe(0)
    expect(health).toEqual({ ...HEALTHY, status: "degraded", vectorSearch: false })
    expect(platform.logger.records).toContainEqual({
      level: "warn",
      scope: "store",
      event: "vector_search_unavailable",
      fields: { file: "missing-vec0.dylib" }
    })
  })

  test("serves the development methods when it is given --dev, and does not know them without it", async () => {
    const answers: unknown[] = []
    for (const flags of [[], ["--dev"]]) {
      const { home, paths } = ownTempHome()
      const host = ownHost()
      const exit = runEntry([...homeFlag(home), ...flags], host.io, createTestPlatform())
      await Promise.race([host.listening, exit])
      const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
      onTestFinished(() => client.close())

      // No folder is there, which only a core that serves the method gets as far as finding out.
      answers.push(await client.call("dev.seed", { path: path.join(home, "no-workspace") }).catch((err: unknown) => err))
      host.signal("SIGTERM")
      await exit
    }

    expect(answers).toMatchObject([
      { name: "RpcError", code: "method_not_found" },
      { name: "RpcError", code: "not_found" }
    ])
  })

  test("prints one line to stderr and exits with 1 when its core cannot start", async () => {
    const { home } = await ownTestCore()
    const host = ownHost()

    expect(await runEntry(homeFlag(home), host.io, createTestPlatform())).toBe(1)

    expect(host.stderr()).toBe(`kuroko core: start failed: HomeInUseError: a running core already owns the data folder ${home}\n`)
  })

  test("prints one line to stderr and exits with 1 when its core could not close what it held", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()
    const stop = (): never => {
      throw new KurokoError("the monitor would not stop")
    }
    const exit = runEntry(homeFlag(home), host.io, createTestPlatform({ loopDelay: { ...fakeLoopDelay(), stop } }))
    await Promise.race([host.listening, exit])

    host.signal("SIGTERM")

    expect(await exit).toBe(1)
    expect(host.stderr()).toBe("kuroko core: stop failed: KurokoError: the monitor would not stop\n")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("prints what is wrong and its usage on one line and exits with 2 when its arguments are not understood", async () => {
    const { home } = ownTempHome()
    const untouched = path.join(home, "untouched")
    const host = ownHost()

    expect(await runEntry([...homeFlag(untouched), "--wombat-value"], host.io, createTestPlatform())).toBe(2)

    expect(host.stderr()).toBe("kuroko core: unknown option; usage: --home <dir> [--vec-extension <path>] [--dev] [--no-tmutil]\n")
    expect(fs.existsSync(untouched)).toBe(false)
  })
})

describe("the backups of a core", () => {
  test("are kept by a core the entry runs, which keeps the database's folder and the backups' out of Time Machine as it starts", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()
    const platform = createTestPlatform()
    const exit = runEntry(homeFlag(home), host.io, platform)
    await Promise.race([host.listening, exit])
    await platform.clock.turn()
    const asked = [...platform.timeMachine.calls]
    host.signal("SIGTERM")

    expect(await exit).toBe(0)
    expect(asked).toEqual([[paths.dbDir, paths.backupsDir]])
  })

  // The tests of the whole app start their app's core so: no test of any kind runs tmutil.
  test("are kept by a core the entry runs with --no-tmutil, which asks no Time Machine, whichever it was handed", async () => {
    const { home } = ownTempHome()
    const host = ownHost()
    const platform = createTestPlatform()
    const exit = runEntry([...homeFlag(home), "--no-tmutil"], host.io, platform)
    await Promise.race([host.listening, exit])
    await platform.clock.turn()
    const asked = [...platform.timeMachine.calls]
    host.signal("SIGTERM")

    expect(await exit).toBe(0)
    expect(asked).toEqual([])
  })

  test("are not kept by a core started for a command, nor by one a test starts without asking for them", async () => {
    const { home } = ownTempHome()
    const forTheCommand = createTestPlatform()

    expect(await runCommand(["status", ...homeFlag(home)], ownHost(), forTheCommand)).toBe(0)
    const { platform } = await ownTestCore()
    await platform.clock.turn()

    expect(forTheCommand.timeMachine.calls).toEqual([])
    expect(platform.timeMachine.calls).toEqual([])
  })
})

describe("the entry run as a process of its own", () => {
  // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
  test(
    "reads its arguments and ends with the exit status, here 2 and the usage for an option it does not know",
    { timeout: 60_000 },
    async () => {
      const untouched = path.join(ownTempHome().home, "untouched")

      const ended = await runProcess("src/bin/core.ts", [...homeFlag(untouched), "--wombat-value"])

      expect(ended).toEqual({
        status: 2,
        stdout: "",
        stderr: "kuroko core: unknown option; usage: --home <dir> [--vec-extension <path>] [--dev] [--no-tmutil]\n"
      })
      expect(fs.existsSync(untouched)).toBe(false)
    }
  )
})
