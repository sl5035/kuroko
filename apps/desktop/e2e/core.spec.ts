import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connectCore, homePaths } from "@kuroko/core/client"
import type { Client } from "@kuroko/protocol"

const APP_FOLDER = path.resolve(__dirname, "..")
const CORE_SERVICE_NAME = "Kuroko Core"
/** Long enough for the second that passes before a first restart, and for a core to start after it. */
const CORE_READY_MS = 15_000

/** Connects as a client of its own, as soon as a core serves the socket. */
async function connectWhenServed(socketPath: string): Promise<Client> {
  let client: Client | undefined
  await expect(async () => {
    client = await connectCore({ socketPath, client: "kuroko-e2e" })
  }).toPass({ timeout: CORE_READY_MS, intervals: [50] })
  if (client === undefined) throw new Error(`no core served ${socketPath}`)
  return client
}

/** The id of the core's process: Electron lists it among the app's own, under the name the shell gave it. */
async function coreProcessId(app: ElectronApplication, former?: number): Promise<number> {
  let found: number | undefined
  // Electron lists a process a moment after it starts, and drops one a moment after it has gone.
  await expect(async () => {
    const listed = await app.evaluate(({ app: electronApp }) =>
      electronApp.getAppMetrics().map(({ pid, type, name }) => ({ pid, type, name }))
    )
    const cores = listed.filter(({ type, name }) => type === "Utility" && name === CORE_SERVICE_NAME).map(({ pid }) => pid)
    expect(cores, `the processes named ${CORE_SERVICE_NAME} among ${JSON.stringify(listed)}`).toHaveLength(1)
    expect(cores[0]).not.toBe(former)
    found = cores[0]
  }).toPass({ timeout: CORE_READY_MS, intervals: [50] })
  if (found === undefined) throw new Error(`Electron lists no process named ${CORE_SERVICE_NAME}`)
  return found
}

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

test("the app starts its core, lets a window reach it, starts it again when it is killed, and stops it before it quits", async () => {
  // A short path, resolved: the folder holds the core's Unix socket, whose path length is limited.
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kk-e2e-"))
  const paths = homePaths(home)
  const shellLog = path.join(paths.logsDir, "shell.log")
  const mode = (file: string): number => fs.statSync(file).mode & 0o777
  // A core takes a key like this one from its environment when it has it, so the app must not hand its own on.
  const env = { ...process.env, KUROKO_HOME: home, OPENAI_API_KEY: "sk-made-up-key-in-the-environment" }
  const app = await electron.launch({ args: [APP_FOLDER], env })
  let closed = false
  try {
    const first = await connectWhenServed(paths.socket)
    expect(await first.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
    await expect.poll(() => keysFoundByCore(paths.coreLog)).toEqual([0])

    expect(mode(paths.socket)).toBe(0o600)
    expect(mode(paths.runDir)).toBe(0o700)
    expect(mode(paths.dbFile)).toBe(0o600)

    const firstPid = await coreProcessId(app)
    expect(parentOf(firstPid)).toBe(app.process().pid)
    const started = ["starting start_requested", "ready connected"]
    await expect.poll(() => loggedStates(shellLog), { timeout: CORE_READY_MS }).toEqual(started)

    // A window reaches the core through the shell, which passes on what the protocol marks for windows and no more.
    const toolbar = await app.firstWindow()
    await expect(toolbar.getByRole("button", { name: "Ask" })).toBeVisible()
    const stopping: string[] = []
    first.on("core.status", ({ status }) => stopping.push(status))
    await first.subscribe(["core.status"])
    expect(await toolbar.evaluate(`window.api.invoke("core:state")`)).toBe("ready")
    const healthy = { ok: true, result: { status: "ok", vectorSearch: true } }
    expect(await toolbar.evaluate(`window.api.core.call("health", {})`)).toMatchObject(healthy)
    // The protocol has shutdown, but not for a window: the core is never asked, and goes on answering.
    expect(await toolbar.evaluate(`window.api.core.call("shutdown", {})`)).toEqual({ ok: false, error: { code: "method_not_found" } })
    expect(await first.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
    expect(stopping).toEqual([])
    first.close()
    await toolbar.evaluate(`void (window.coreStates = [], window.api.on("core:state", (state) => window.coreStates.push(state)))`)

    process.kill(firstPid, "SIGKILL")
    const second = await connectWhenServed(paths.socket)
    expect(await second.call("health", {})).toMatchObject({ status: "ok", vectorSearch: true })
    second.close()
    const secondPid = await coreProcessId(app, firstPid)
    expect(parentOf(secondPid)).toBe(app.process().pid)
    const restarted = [...started, "restarting process_exited", "starting restart_due", "ready connected"]
    await expect.poll(() => loggedStates(shellLog), { timeout: CORE_READY_MS }).toEqual(restarted)
    await expect.poll(() => keysFoundByCore(paths.coreLog)).toEqual([0, 0])
    // The window was told of each change, and its calls now go to the core that was started in the first one's place.
    await expect.poll(() => toolbar.evaluate(`window.coreStates`)).toEqual(["restarting", "starting", "ready"])
    expect(await toolbar.evaluate(`window.api.core.call("health", {})`)).toMatchObject(healthy)

    await app.close()
    closed = true
    expect(fs.existsSync(paths.socket)).toBe(false)
    await expect.poll(() => isRunning(secondPid)).toBe(false)
    // The shell saw the core end by itself, with the status of a clean stop, so the quit had waited for it.
    expect(loggedStates(shellLog)).toEqual([...restarted, "stopped stop_requested"])
    expect(fs.readFileSync(shellLog, "utf8")).toContain('[core] process exited {"code":0}')
  } finally {
    if (!closed) await app.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
