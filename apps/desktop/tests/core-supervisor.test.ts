import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startTestCore, tempHome, type TestCore } from "@kuroko/core/testing"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

// Electron's utilityProcess, reduced to a record of what was started. The core itself is a real one that the
// test starts on a temporary folder, so the supervisor has a socket to find and a protocol to speak.
const fake = vi.hoisted(() => ({
  forks: [] as Array<{ file: string; args: string[]; options: Record<string, unknown>; child: EventEmitter }>,
  /** The id the next process to be started goes by. */
  pid: 0
}))
vi.mock("electron", () => ({
  utilityProcess: {
    fork: (file: string, args: string[], options: Record<string, unknown>) => {
      const child = Object.assign(new EventEmitter(), { pid: fake.pid, stderr: null })
      fake.forks.push({ file, args, options, child })
      return child
    }
  }
}))

import { coreSupervisor } from "../src/main/supervisor"
import type { CoreState } from "../src/shared/types"

/** One turn of the event loop, in which a socket gets on with what it was doing. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

// The supervisor's timers are the test's to move, so that nothing here waits for time to pass.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
})
afterEach(() => {
  vi.useRealTimers()
})

/** A folder as the app's build leaves it, with the core's process file in it unless the test wants it missing. */
function builtFolder(withCoreFile: boolean): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-built-"))
  onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }))
  if (withCoreFile) fs.writeFileSync(path.join(folder, "core.js"), "")
  return folder
}

/** The id of a process that is not the one these tests run in, where every core they start runs. */
const ANOTHER_PID = process.pid + 1

/**
 * The supervisor as the app makes it, on a data folder of the test's, with every change of state it reports. The
 * process it starts goes by `pid`: the test's own unless told otherwise, since a core the test starts runs there.
 * No signal is sent: `signals` keeps each one the supervisor asked for.
 */
function supervise(home: string, { withCoreFile = true, pid = process.pid } = {}) {
  fake.forks.length = 0
  fake.pid = pid
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const signals: string[] = []
  const mainFolder = builtFolder(withCoreFile)
  const supervisor = coreSupervisor({
    home,
    mainFolder,
    packaged: true,
    resourcesPath: "/app/Resources",
    appPath: "/app",
    env: { HOME: "/Users/someone", TMPDIR: "/var/folders/xy/T/", OPENAI_API_KEY: "sk-made-up-openai-key" },
    kill: (to, signal) => void signals.push(`${signal} ${to}`),
    logger: logger as never
  })
  const heard: CoreState[] = []
  supervisor.onChange((state) => heard.push(state))
  return { supervisor, logger, heard, signals, coreFile: path.join(mainFolder, "core.js") }
}

/** Lets the supervisor try the socket at once and at the tries that follow: ample for a connection to be opened and greeted. */
async function tries(): Promise<void> {
  for (let turns = 0; turns < 20; turns++) {
    await vi.advanceTimersByTimeAsync(50)
    await turn()
  }
}

/** How many connections a core has had opened on its socket, the test's own among them. */
function connections(core: TestCore): number {
  return core.platform.logger.records.filter((record) => record.event === "connection_opened").length
}

/** How many of a core's connections have been closed again. */
function closedConnections(core: TestCore): number {
  return core.platform.logger.records.filter((record) => record.event === "connection_closed").length
}

describe("the supervisor of the app's own core", () => {
  it("starts the core's file on the data folder, reaches the core over that folder's socket, and stops it for good", async () => {
    const temp = tempHome()
    const { supervisor, logger, heard, signals, coreFile } = supervise(temp.home)

    supervisor.start()
    // What the process just started would do: serve the folder's socket.
    const core = await startTestCore({}, temp)
    onTestFinished(() => core.stop())
    // The socket was not there at the first try, so the supervisor tries again when its timer says so.
    while (supervisor.state !== "ready") {
      await vi.advanceTimersByTimeAsync(50)
      await turn()
    }

    expect(heard).toEqual(["starting", "ready"])
    expect(fake.forks.map(({ file, args, options }) => ({ file, args, options }))).toEqual([
      {
        file: coreFile,
        args: ["--home", temp.home, "--vec-extension", "/app/Resources/vec0.dylib"],
        options: {
          serviceName: "Kuroko Core",
          env: { HOME: "/Users/someone", TMPDIR: "/var/folders/xy/T/" },
          stdio: ["ignore", "inherit", "pipe"]
        }
      }
    ])
    expect(await supervisor.client?.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })

    const stopping = supervisor.stop()
    // What the process would do when signalled: stop its core, and end.
    await core.core.stop()
    fake.forks[0].child.emit("exit", 0)
    await stopping

    expect(signals).toEqual([`SIGTERM ${process.pid}`])
    expect(supervisor.state).toBe("stopped")
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  // Electron checks the file against the packaged app's own record of it where the shell reads it, and nowhere else.
  it("starts no process from a core's file that it cannot read", () => {
    const temp = tempHome()
    onTestFinished(() => temp.remove())
    const { supervisor, logger, heard } = supervise(temp.home, { withCoreFile: false })

    supervisor.start()

    expect(fake.forks).toEqual([])
    expect(heard).toEqual(["restarting"])
    expect(logger.error).toHaveBeenCalledWith("core", "the process could not be started", { error: "ENOENT" })
  })

  // The process the shell starts then ends by itself, since the folder is taken, and the shell must neither use
  // nor shut down a core that is not its own. It does not so much as connect: the socket was there before its process.
  it("does not take a core that already served the data folder for its own", async () => {
    const other = await startTestCore()
    onTestFinished(() => other.stop())
    const before = connections(other)
    const { supervisor, heard } = supervise(other.home)

    supervisor.start()
    await tries()

    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    expect(connections(other)).toBe(before)

    fake.forks[0].child.emit("exit", 1)
    await supervisor.stop()
    expect(heard).toEqual(["starting", "restarting", "stopped"])
    expect(await other.client.call("health", {})).toMatchObject({ status: "ok" })
  })

  // The socket is noted again at each start: one that was not there at the first start can be another core's by the next.
  it("does not take a core for its own that took the data folder while the shell waited to start its own again", async () => {
    const temp = tempHome()
    const { supervisor, heard } = supervise(temp.home)
    supervisor.start()
    const own = await startTestCore({}, temp)
    while (supervisor.state !== "ready") {
      await vi.advanceTimersByTimeAsync(50)
      await turn()
    }

    // The app's core dies, and another core is on the folder before the shell starts its own again.
    own.client.close()
    await own.core.stop()
    fake.forks[0].child.emit("exit", 1)
    const other = await startTestCore({}, temp)
    onTestFinished(() => other.stop())
    const before = connections(other)
    await vi.advanceTimersByTimeAsync(1_000)
    await tries()

    expect(fake.forks).toHaveLength(2)
    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    expect(connections(other)).toBe(before)

    fake.forks[1].child.emit("exit", 1)
    await supervisor.stop()
    expect(heard).toEqual(["starting", "ready", "restarting", "starting", "restarting", "stopped"])
    expect(await other.client.call("health", {})).toMatchObject({ status: "ok" })
  })

  // A core that takes the folder as the shell's own process starts serves a socket that was not there before, so the
  // shell reaches it. Its hello names another process than the one the shell started, and that tells it apart.
  it("neither uses nor stops a core that took the data folder just after its own process was started", async () => {
    const temp = tempHome()
    const { supervisor, heard, signals } = supervise(temp.home, { pid: ANOTHER_PID })
    supervisor.start()
    const other = await startTestCore({}, temp)
    onTestFinished(() => other.stop())
    // The shell reaches that core, hears which process it runs in, and closes the connection: until it has done so once.
    while (closedConnections(other) === 0) {
      await vi.advanceTimersByTimeAsync(50)
      await turn()
    }
    await tries()

    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()

    const stopping = supervisor.stop()
    // Each answer takes a turn of the core's own, in which it would have acted on a request to shut down.
    for (let asked = 0; asked < 3; asked++) expect(await other.client.call("health", {})).toMatchObject({ status: "ok" })
    expect(other.platform.logger.records.map((record) => record.event)).not.toContain("stopped")
    expect(signals).toEqual([`SIGTERM ${ANOTHER_PID}`])

    fake.forks[0].child.emit("exit", 1)
    await stopping
    expect(heard).toEqual(["starting", "stopped"])
  })
})
