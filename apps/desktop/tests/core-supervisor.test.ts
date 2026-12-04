import { EventEmitter } from "node:events"
import { startTestCore, tempHome } from "@kuroko/core/testing"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"

// Electron's utilityProcess, reduced to a record of what was started. The core itself is a real one that the
// test starts on a temporary folder, so the supervisor has a socket to find and a protocol to speak.
const fake = vi.hoisted(() => ({
  forks: [] as Array<{ file: string; args: string[]; options: Record<string, unknown>; child: EventEmitter }>
}))
vi.mock("electron", () => ({
  utilityProcess: {
    fork: (file: string, args: string[], options: Record<string, unknown>) => {
      const child = Object.assign(new EventEmitter(), { pid: undefined, stderr: null })
      fake.forks.push({ file, args, options, child })
      return child
    }
  }
}))

import { coreSupervisor } from "../src/main/supervisor"
import type { CoreState } from "../src/main/supervisor/supervisor"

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

/** The supervisor as the app makes it, on a data folder of the test's, with every change of state it reports. */
function supervise(home: string) {
  fake.forks.length = 0
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const supervisor = coreSupervisor({
    home,
    mainFolder: "/app/out/main",
    packaged: true,
    resourcesPath: "/app/Resources",
    appPath: "/app",
    env: { HOME: "/Users/someone", OPENAI_API_KEY: "sk-made-up-openai-key" },
    logger: logger as never
  })
  const heard: CoreState[] = []
  supervisor.onChange((state) => heard.push(state))
  return { supervisor, logger, heard }
}

describe("the supervisor of the app's own core", () => {
  it("starts the core's file on the data folder, reaches the core over that folder's socket, and stops it by asking", async () => {
    const temp = tempHome()
    const { supervisor, logger, heard } = supervise(temp.home)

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
        file: "/app/out/main/core.js",
        args: ["--home", temp.home, "--vec-extension", "/app/Resources/vec0.dylib"],
        options: { serviceName: "Kuroko Core", env: { HOME: "/Users/someone" }, stdio: ["ignore", "inherit", "pipe"] }
      }
    ])
    expect(await supervisor.client?.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })

    const stopping = supervisor.stop()
    await core.core.stopped
    fake.forks[0].child.emit("exit", 0)
    await stopping

    expect(supervisor.state).toBe("stopped")
    expect(logger.warn).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalled()
  })

  // The process the shell starts then ends by itself, since the folder is taken, and the shell must neither use
  // nor shut down a core that is not its own.
  it("does not take a core that already served the data folder for its own", async () => {
    const other = await startTestCore()
    onTestFinished(() => other.stop())
    const connections = (): number => other.platform.logger.records.filter((record) => record.event === "connection_opened").length
    const before = connections()
    const { supervisor, heard } = supervise(other.home)

    supervisor.start()
    // Ample for a connection to be opened and greeted, were one tried at the start or at the tries that follow.
    for (let turns = 0; turns < 20; turns++) {
      await vi.advanceTimersByTimeAsync(50)
      await turn()
    }

    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    expect(connections()).toBe(before)

    fake.forks[0].child.emit("exit", 1)
    await supervisor.stop()
    expect(heard).toEqual(["starting", "restarting", "stopped"])
    expect(await other.client.call("health", {})).toMatchObject({ status: "ok" })
  })
})
