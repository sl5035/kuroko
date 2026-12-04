import fs from "node:fs"
import path from "node:path"
import { buildErrorResponse, buildSuccessResponse, METHODS, PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import packageJson from "../../package.json"
import { UsageError } from "../../src/cli/flags"
import { parseCommand, run } from "../../src/cli/main"
import { connectCore } from "../../src/client/index"
import { MIGRATIONS } from "../../src/store/index"
import { createTestPlatform, fakeLoopDelay, type TestPlatform } from "../../src/testing/index"
import { standInCore } from "../client/support"
import { leaveStaleSocket, logRecords, ownTempHome, runProcess, temporary } from "../platform/support"
import { ownTestCore } from "../server/support"
import { type FakeProcess, fakeProcess } from "./support"

const USAGE = `usage: kuroko <command> [options]

  status [--home <dir>] [--json]   print the health of the core
  serve [--home <dir>]             run the core in the foreground until interrupted

--home defaults to KUROKO_HOME, or else to the development data folder.
`

const HEALTHY = {
  status: "ok",
  coreVersion: packageJson.version,
  uptimeMs: 0,
  schemaVersion: MIGRATIONS.length,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 0, p99: 0 }
}
const EVENTS_OF_ONE_STATUS = [
  "random_seeded",
  ...MIGRATIONS.map(() => "migration_applied"),
  "ready",
  "connection_opened",
  "connection_closed",
  "stopped"
]

/** A stand-in process whose user's home directory is a temporary folder, so a mistaken default cannot reach real data. */
function ownHost(env?: Record<string, string | undefined>) {
  return fakeProcess({ homedir: ownTempHome().home, env })
}

/** `--home` and a folder for it, which must lie in the temporary directory: no command in a test may be pointed at real data. */
function homeFlag(folder: string): string[] {
  return ["--home", temporary(folder)]
}

/** Runs a command so that any core it starts gets the test's doubles for seams: nothing here reads the clock or opens a real log. */
function runCommand(argv: string[], host: FakeProcess, platform: TestPlatform = createTestPlatform()): Promise<number> {
  return run(argv, host.io, platform)
}

describe("parseCommand", () => {
  const io = { env: {}, homedir: "/Users/made-up" }

  test("reads status with the folder it names and whether JSON was asked for", () => {
    expect(parseCommand(["status", "--home", "/data/kuroko"], io)).toEqual({ name: "status", home: "/data/kuroko", json: false })
    expect(parseCommand(["status", "--json", "--home=/data/kuroko"], io)).toEqual({ name: "status", home: "/data/kuroko", json: true })
  })

  test("reads serve with the folder it names", () => {
    expect(parseCommand(["serve", "--home", "relative/folder"], io)).toEqual({ name: "serve", home: "relative/folder" })
  })

  test("a command without --home gets the development data folder, never the installed app's", () => {
    const development = "/Users/made-up/Library/Application Support/Kuroko-dev"

    expect(parseCommand(["status"], io)).toEqual({ name: "status", home: development, json: false })
    expect(parseCommand(["serve"], io)).toEqual({ name: "serve", home: development })
  })

  test("a command without --home gets KUROKO_HOME when it is set", () => {
    const withOverride = { env: { KUROKO_HOME: "/data/elsewhere" }, homedir: "/Users/made-up" }

    expect(parseCommand(["serve"], withOverride)).toEqual({ name: "serve", home: "/data/elsewhere" })
    expect(parseCommand(["serve", "--home", "/data/kuroko"], withOverride)).toEqual({ name: "serve", home: "/data/kuroko" })
  })

  test.each([
    [[], "no command given"],
    [["wombat-value"], "unknown command"],
    [["--home", "/data/kuroko", "status"], "unknown command"],
    [["status", "--wombat-value"], "unknown option"],
    [["status", "-h"], "unknown option"],
    [["serve", "--json"], "unknown option"],
    [["status", "--home"], "an option is missing its value, or was given one it does not take"],
    [["status", "--json=wombat-value"], "an option is missing its value, or was given one it does not take"],
    [["status", "wombat-value"], "unexpected argument"],
    [["status", "--home="], "--home needs a folder"],
    [["serve", "--home", ""], "--home needs a folder"]
  ])("%j is a usage error that says what is wrong without repeating what was typed", (argv, reason) => {
    expect(() => parseCommand(argv, io)).toThrow(UsageError)
    expect(() => parseCommand(argv, io)).toThrow(new RegExp(`^${reason}$`))
  })
})

describe("kuroko status", () => {
  test("prints the health of the core that is running on the data folder, and leaves it running", async () => {
    const loopDelay = fakeLoopDelay()
    const { home, client, platform } = await ownTestCore({ loopDelay })
    platform.clock.advance(90_061)
    loopDelay.set({ p50: 1.26, p99: 37.449 })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home)], host)).toBe(0)

    expect(host.stdout()).toBe(
      [
        "status: ok",
        `core version: ${packageJson.version}`,
        "uptime: 90061 ms",
        `schema version: ${MIGRATIONS.length}`,
        "vector search: available",
        "event-loop delay: p50 1.3 ms, p99 37.4 ms",
        ""
      ].join("\n")
    )
    expect(host.stderr()).toBe("")
    expect(await client.call("health", {})).toMatchObject({ status: "ok" })
    // The harness's own client and the command's: the command talked to this core instead of starting another.
    expect(platform.logger.records.filter((record) => record.event === "connection_opened")).toHaveLength(2)
  })

  test("closes its connection to the core it found running, so the command can end", async () => {
    const greeting = { protocolVersion: PROTOCOL_VERSION, coreVersion: "9.8.7", capabilities: [] }
    const health = { ...HEALTHY, coreVersion: "9.8.7", uptimeMs: 5 }
    const standIn = await standInCore((request, connection) => {
      connection.send(JSON.stringify(buildSuccessResponse(request.id, request.method === "hello" ? greeting : health)))
    })
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(path.dirname(path.dirname(standIn.socketPath))), "--json"], host)).toBe(0)

    // The stand-in never closes a connection itself, so this resolves only because the command closed its own.
    await expect(standIn.connectionClosed).resolves.toBeUndefined()
    expect(JSON.parse(host.stdout())).toEqual(health)
    expect(standIn.requests.map((request) => request.method)).toEqual(["hello", "health"])
  })

  test("--json prints the health as one line of JSON that fits the health schema", async () => {
    const { home, platform } = await ownTestCore()
    platform.clock.advance(12)
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home), "--json"], host)).toBe(0)

    expect(host.stdout()).toMatch(/^\{.*\}\n$/)
    expect(METHODS.health.result.parse(JSON.parse(host.stdout()))).toEqual({ ...HEALTHY, uptimeMs: 12 })
  })

  test("starts a core of its own when none is running, prints its health, and leaves no socket behind", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()
    const platform = createTestPlatform()

    expect(await runCommand(["status", ...homeFlag(home), "--json"], host, platform)).toBe(0)

    expect(JSON.parse(host.stdout())).toEqual(HEALTHY)
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
    expect(fs.existsSync(`${paths.dbFile}-wal`)).toBe(false)
    expect(platform.logger.records.map((record) => record.event)).toEqual(EVENTS_OF_ONE_STATUS)
  })

  test("starts a core of its own on a folder whose socket file a dead core left behind, and leaves no socket behind", async () => {
    const { home, paths } = ownTempHome()
    await leaveStaleSocket(paths.socket)
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(home), "--json"], host)).toBe(0)

    expect(JSON.parse(host.stdout())).toEqual(HEALTHY)
    expect(host.stderr()).toBe("")
    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("can be run again on the folder it left, and the folder can then be served", async () => {
    const { home, paths } = ownTempHome()

    expect(await runCommand(["status", ...homeFlag(home)], ownHost())).toBe(0)
    expect(await runCommand(["status", ...homeFlag(home)], ownHost())).toBe(0)

    expect(fs.existsSync(paths.socket)).toBe(false)
  })

  test("without --home it uses KUROKO_HOME", async () => {
    const { home } = await ownTestCore()
    const host = ownHost({ KUROKO_HOME: temporary(home) })

    expect(await runCommand(["status"], host)).toBe(0)

    expect(host.stdout()).toContain("status: ok\n")
  })

  test("prints one line to stderr and exits with 1 when the core speaks another protocol version", async () => {
    const refusal = new RpcError("version_mismatch", `the client speaks protocol version ${PROTOCOL_VERSION}, the core 99`)
    const standIn = await standInCore((request, connection) => connection.send(JSON.stringify(buildErrorResponse(request.id, refusal))))
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(path.dirname(path.dirname(standIn.socketPath)))], host)).toBe(1)

    expect(host.stderr()).toBe(`kuroko: RpcError: the client speaks protocol version ${PROTOCOL_VERSION}, the core 99\n`)
    expect(host.stdout()).toBe("")
  })

  test("prints one line to stderr and exits with 1 when the data folder's path leaves no room for a socket", async () => {
    const deep = path.join(ownTempHome().home, "d".repeat(90))
    const host = ownHost()

    expect(await runCommand(["status", ...homeFlag(deep)], host)).toBe(1)

    expect(host.stderr()).toMatch(/^kuroko: SocketPathTooLongError: the socket path .*core\.sock is \d+ bytes long; the limit is 103\n$/)
    expect(fs.existsSync(deep)).toBe(false)
  })

  test("prints one line to stderr and exits with 1 when KUROKO_HOME is not an absolute path", async () => {
    const host = ownHost({ KUROKO_HOME: "relative/folder" })

    expect(await runCommand(["status"], host)).toBe(1)

    expect(host.stderr()).toBe('kuroko: KurokoError: KUROKO_HOME = "relative/folder" is not an absolute path\n')
  })
})

describe("kuroko serve", () => {
  test("runs a core on the data folder in the foreground until it is interrupted", async () => {
    const { home, paths } = ownTempHome()
    const host = ownHost()

    const exit = runCommand(["serve", ...homeFlag(home)], host)
    await Promise.race([host.listening, exit])
    const client = await connectCore({ socketPath: paths.socket, client: "zebra-client" })
    onTestFinished(() => client.close())
    const health = await client.call("health", {})
    host.signal("SIGINT")

    expect(await exit).toBe(0)
    expect(health).toEqual(HEALTHY)
    expect(fs.existsSync(paths.socket)).toBe(false)
    expect(host.stdout()).toBe("")
    expect(host.stderr()).toBe("")
  })

  test("prints one line to stderr and exits with 1 when a core already serves the data folder", async () => {
    const { home } = await ownTestCore()
    const host = ownHost()

    expect(await runCommand(["serve", ...homeFlag(home)], host)).toBe(1)

    expect(host.stderr()).toBe(`kuroko core: start failed: HomeInUseError: a running core already owns the data folder ${home}\n`)
  })
})

describe("the command run as a process of its own", () => {
  // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
  test(
    "starts a real core on the folder it is given, prints that core's health and leaves the folder as a core leaves it",
    { timeout: 60_000 },
    async () => {
      const { home, paths } = ownTempHome()

      const ended = await runProcess("src/bin/kuroko.ts", ["status", ...homeFlag(home), "--json"])

      expect({ status: ended.status, stderr: ended.stderr }).toEqual({ status: 0, stderr: "" })
      expect(METHODS.health.result.parse(JSON.parse(ended.stdout))).toMatchObject({
        status: "ok",
        coreVersion: packageJson.version,
        schemaVersion: MIGRATIONS.length,
        vectorSearch: true
      })
      expect(fs.existsSync(paths.socket)).toBe(false)
      expect(
        logRecords(paths.coreLog).map((record) =>
          typeof record === "object" && record !== null && "event" in record ? record.event : null
        )
      ).toEqual(EVENTS_OF_ONE_STATUS)
    }
  )
})

describe("a command line that is not understood", () => {
  test.each([
    [[], "no command given"],
    [["wombat-value"], "unknown command"],
    [["status", "--wombat-value"], "unknown option"],
    [["status", "--home"], "an option is missing its value, or was given one it does not take"],
    [["status", "wombat-value"], "unexpected argument"],
    [["serve", "--json"], "unknown option"],
    [["--help"], "unknown command"]
  ])("%j prints what is wrong and the usage to stderr, and exits with 2", async (argv, reason) => {
    const host = ownHost()

    expect(await runCommand(argv, host)).toBe(2)

    expect(host.stderr()).toBe(`kuroko: ${reason}\n${USAGE}`)
    expect(host.stdout()).toBe("")
  })

  test("starts nothing and creates nothing", async () => {
    const { home } = ownTempHome()
    const untouched = path.join(home, "untouched")

    expect(await runCommand(["status", ...homeFlag(untouched), "--wombat-value"], ownHost())).toBe(2)

    expect(fs.existsSync(untouched)).toBe(false)
  })
})
