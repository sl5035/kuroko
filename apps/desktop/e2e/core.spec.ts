import { expect } from "@playwright/test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { homePaths } from "@kuroko/core/client"
import { connectWhenServed, CORE_READY_MS, coreProcessId, quitApp, test } from "./support"

function parentOf(pid: number): number {
  return Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim())
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // No such process: signal 0 only asks whether one is there.
    return false
  }
}

/** How many keys the core found in its own environment, each time it logged that it was ready. */
function keysFoundByCore(coreLog: string): unknown[] {
  const records = fs.readFileSync(coreLog, "utf8").split("\n").filter(Boolean)
  return records
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .flatMap((record) => (record.event === "ready" ? [record.secrets] : []))
}

/** Each change of the core's state the shell has logged, as "state reason", oldest first. */
function loggedStates(shellLog: string): string[] {
  const lines = fs.readFileSync(shellLog, "utf8").matchAll(/\[core\] state (\w+) \{"reason":"(\w+)"/g)
  return [...lines].map(([, state, reason]) => `${state} ${reason}`)
}

/**
 * The states without a connection lost just before the core's process was seen to go. A killed core's socket can
 * close before Electron reports the exit, and the shell then says both, which is as right as the exit alone.
 */
function withKillSaidOnce(states: string[]): string[] {
  return states.filter((state, index) => !(state === "starting connection_lost" && states[index + 1] === "restarting process_exited"))
}

test("the app starts its core, lets a window reach it, starts it again when it is killed, and stops it before it quits", async ({
  home,
  launchApp
}) => {
  const paths = homePaths(home)
  const shellLog = path.join(paths.logsDir, "shell.log")
  const mode = (file: string): number => fs.statSync(file).mode & 0o777
  // A core takes a key like this one from its environment when it has it, so the app must not hand its own on.
  const app = await launchApp({ ...process.env, OPENAI_API_KEY: "sk-made-up-key-in-the-environment" })

  const first = await connectWhenServed(paths.socket)
  expect(await first.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
  await expect.poll(() => keysFoundByCore(paths.coreLog)).toEqual([0])

  expect(mode(paths.socket)).toBe(0o600)
  expect(mode(paths.runDir)).toBe(0o700)
  expect(mode(paths.dbFile)).toBe(0o600)

  const firstPid = await coreProcessId(app)
  expect(parentOf(firstPid)).toBe(app.process().pid)
  // The core says which process it is, which is how the shell knows the core it reached for the one it started.
  expect(first.hello.pid).toBe(firstPid)
  const started = ["starting start_requested", "ready connected"]
  await expect.poll(() => loggedStates(shellLog), { timeout: CORE_READY_MS }).toEqual(started)

  // A window reaches the core through the shell, which passes on what the protocol marks for windows and no more.
  const toolbar = await app.firstWindow()
  await expect(toolbar.getByRole("button", { name: "Ask" })).toBeVisible()
  const stopping: string[] = []
  first.on("core.status", ({ status }) => stopping.push(status))
  await first.subscribe(["core.status"])
  expect(await toolbar.evaluate(`window.api.invoke("core:state")`)).toEqual({ state: "ready", reason: "connected" })
  const healthy = { ok: true, result: { status: "ok", vectorSearch: true } }
  expect(await toolbar.evaluate(`window.api.core.call("health", {})`)).toMatchObject(healthy)
  // The protocol has shutdown, but not for a window: the core is never asked, and goes on answering.
  expect(await toolbar.evaluate(`window.api.core.call("shutdown", {})`)).toEqual({ ok: false, error: { code: "method_not_found" } })
  expect(await first.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
  expect(stopping).toEqual([])
  first.close()
  await toolbar.evaluate(
    `void (window.coreStates = [], window.api.on("core:state", ({ state, reason }) => window.coreStates.push(state + " " + reason)))`
  )

  process.kill(firstPid, "SIGKILL")
  const second = await connectWhenServed(paths.socket)
  expect(await second.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
  second.close()
  const secondPid = await coreProcessId(app, firstPid)
  expect(parentOf(secondPid)).toBe(app.process().pid)
  expect(second.hello.pid).toBe(secondPid)
  const restarted = ["restarting process_exited", "starting restart_due", "ready connected"]
  await expect.poll(() => withKillSaidOnce(loggedStates(shellLog)), { timeout: CORE_READY_MS }).toEqual([...started, ...restarted])
  await expect.poll(() => keysFoundByCore(paths.coreLog)).toEqual([0, 0])
  // The window was told of each change and why, and its calls now go to the core that was started in the first one's place.
  await expect.poll(async () => withKillSaidOnce(await toolbar.evaluate<string[]>(`window.coreStates`))).toEqual(restarted)
  expect(await toolbar.evaluate(`window.api.core.call("health", {})`)).toMatchObject(healthy)

  await quitApp(app)
  expect(fs.existsSync(paths.socket)).toBe(false)
  await expect.poll(() => isRunning(secondPid)).toBe(false)
  // The shell saw the core end with the status of a clean stop: it was asked and not killed, and the quit waited for it.
  expect(withKillSaidOnce(loggedStates(shellLog))).toEqual([...started, ...restarted, "stopped stop_requested"])
  expect(fs.readFileSync(shellLog, "utf8")).toContain('[core] process exited {"code":0}')
})

// Electron takes an environment with nothing in it for none at all, and hands such a process the app's whole one.
test("the core gets none of the app's environment, even when the app was started without HOME and TMPDIR", async ({ home, launchApp }) => {
  const paths = homePaths(home)
  const bare = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "HOME" && name !== "TMPDIR"))
  await launchApp({ ...bare, ANTHROPIC_API_KEY: "sk-ant-made-up-key-in-the-environment" })

  const client = await connectWhenServed(paths.socket)
  expect(await client.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
  client.close()

  await expect.poll(() => keysFoundByCore(paths.coreLog)).toEqual([0])
})
