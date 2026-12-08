import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { onTestFinished } from "vitest"
import { assertTemporaryHome, FakeClock, tempHome, type TempHome } from "../../src/testing/index"

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "../..")
const HDIUTIL = "/usr/bin/hdiutil"
const DF = "/bin/df"
const CHFLAGS = "/usr/bin/chflags"
const UPGRADE_REQUEST = [
  "GET / HTTP/1.1",
  "Host: localhost",
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "",
  ""
].join("\r\n")

/** A clock that counts the timers that are set and have neither fired nor been cancelled. */
export class CountingClock extends FakeClock {
  pendingTimers = 0

  override setTimeout(fn: () => void, ms: number): () => void {
    let counted = true
    const settle = (): void => {
      if (counted) this.pendingTimers -= 1
      counted = false
    }
    this.pendingTimers += 1
    const cancel = super.setTimeout(() => {
      settle()
      fn()
    }, ms)
    return () => {
      settle()
      cancel()
    }
  }
}

/** A data folder of the current test's own, removed when the test finishes. */
export function ownTempHome(): TempHome {
  const temp = tempHome()
  onTestFinished(() => temp.remove())
  return temp
}

/**
 * A folder that is a disk of the current test's own in exFAT, which keeps no hard links, on macOS: an image made, then mounted
 * where Finder does not show it, and put away when the test finishes.
 */
export function exfatDisk(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-exfat-"))
  const disk = path.join(dir, "disk")
  fs.mkdirSync(disk)
  onTestFinished(() => {
    // Mounted, the folder lies on a disk of its own, which is put away before the folder goes.
    if (fs.statSync(disk).dev !== fs.statSync(dir).dev) execFileSync(HDIUTIL, ["detach", "-quiet", "-force", disk])
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const image = path.join(dir, "disk.dmg")
  execFileSync(HDIUTIL, ["create", "-quiet", "-size", "4m", "-fs", "ExFAT", "-volname", "KUROKOTEST", image])
  execFileSync(HDIUTIL, ["attach", "-quiet", "-nobrowse", "-noautoopen", "-mountpoint", disk, image])
  return disk
}

/**
 * Locks a file as the Finder does, on macOS, so that nobody can delete it until it is unlocked: by what this returns, or as the test
 * finishes, so that its folder can go.
 */
export function lockFile(file: string): () => void {
  const unlock = (): void => {
    if (fs.existsSync(file)) execFileSync(CHFLAGS, ["nouchg", file])
  }
  onTestFinished(unlock)
  execFileSync(CHFLAGS, ["uchg", file])
  return unlock
}

/** The bytes the disk that holds a folder has free for this user, as `df` reports them, in whole kibibytes. */
export function availableBytes(folder: string): number {
  // The portable form's second line: the disk's name, its kibibytes in all, used and available, then the share used.
  const available = /\s\d+\s+\d+\s+(\d+)\s+\d+%\s/.exec(execFileSync(DF, ["-Pk", folder], { encoding: "utf8" }))?.[1]
  if (available === undefined) throw new Error(`df -Pk ${folder} printed no kibibytes available`)
  return Number(available) * 1024
}

/**
 * Has what a test starts stopped when the test finishes, also when it is still starting then: a test whose time runs out
 * during the start would otherwise leave it running.
 */
export function stoppedAfterTest<Started extends { stop(): Promise<void> }>(starting: Promise<Started>): Promise<Started> {
  onTestFinished(() =>
    starting.then(
      (started) => started.stop(),
      // A start that failed left nothing to stop, and whoever awaits it hears of the failure.
      () => {}
    )
  )
  return starting
}

/**
 * A folder a test chose for a core, handed back once it is known to lie inside the temporary directory.
 * Every folder a test passes to a core, a command or the core's entry goes through here, so none can be real data.
 */
export function temporary(folder: string): string {
  assertTemporaryHome(folder)
  return folder
}

/** The files of a folder that hold a text or a run of bytes, by their paths from it: each is read whole, in every folder below it too. */
export function filesHolding(folder: string, held: string | Buffer): string[] {
  return fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => fs.readFileSync(file).includes(held))
    .map((file) => path.relative(folder, file))
    .sort()
}

/** The permission bits as octal digits, such as "600". */
export function fileMode(file: string): string {
  return (fs.statSync(file).mode & 0o777).toString(8)
}

/** The port a listening server was given by the system. */
export function portOf(server: { address(): unknown }): number {
  const address = server.address()
  if (typeof address !== "object" || address === null || !("port" in address) || typeof address.port !== "number") {
    throw new Error("the server is not listening on a port")
  }
  return address.port
}

/** A loopback host and port on which nothing listens: a port that was just given back to the system. */
export async function unusedLoopbackHost(): Promise<string> {
  const server = http.createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const host = `127.0.0.1:${portOf(server)}`
  server.close()
  await once(server, "close")
  return host
}

/** Every line of a log file, parsed. */
export function logRecords(file: string): unknown[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
}

/** Leaves a socket file nobody listens on, by moving a listening socket's file aside before its listener closes. */
export async function leaveStaleSocket(socketPath: string): Promise<void> {
  const listener = net.createServer()
  listener.listen(`${socketPath}.old`)
  await once(listener, "listening")
  fs.renameSync(`${socketPath}.old`, socketPath)
  listener.close()
  await once(listener, "close")
}

/**
 * Listens on a socket path and cuts every connection off the moment it is made, as a core that stops does to a client that
 * arrives just then; closed when the test finishes. `connections` counts the clients that tried.
 */
export async function cutOffAtTheDoor(socketPath: string): Promise<{ connections(): number }> {
  let made = 0
  const listener = net.createServer((socket) => {
    made += 1
    socket.destroy()
  })
  listener.listen(socketPath)
  await once(listener, "listening")
  onTestFinished(() => void listener.close())
  return { connections: () => made }
}

/** A raw client that has completed the WebSocket handshake by hand and does nothing more; closed when the test finishes. */
export async function upgradedSocket(socketPath: string): Promise<net.Socket> {
  const raw = net.connect(socketPath)
  onTestFinished(() => void raw.destroy())
  raw.write(UPGRADE_REQUEST)
  await once(raw, "data")
  return raw
}

/**
 * Resolves with the next exception that nothing caught. The test runner leaves an uncaught exception alone while
 * another listener is registered for it, so the exception does not fail the run.
 */
export function nextUncaughtException(): Promise<unknown> {
  return new Promise((resolve) => {
    process.once("uncaughtException", resolve)
    onTestFinished(() => void process.off("uncaughtException", resolve))
  })
}

/**
 * Starts one of this package's TypeScript files as a process of its own, the way the command line and the core are run. Its environment is
 * the temporary directory, the time zone if one is given and, under Electron as Node, the variable that makes it Node: nothing of the user's.
 */
export function startProcess(file: string, args: string[], timeZone?: string): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, ["--import", "tsx", path.resolve(PACKAGE_ROOT, file), ...args], {
    cwd: PACKAGE_ROOT,
    env: {
      TMPDIR: os.tmpdir(),
      ...(timeZone === undefined ? {} : { TZ: timeZone }),
      ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" })
    }
  })
  onTestFinished(() => void child.kill("SIGKILL"))
  return child
}

/** What a process left behind once it had ended. */
export interface ProcessResult {
  /** The exit status, or null when a signal ended the process. */
  status: number | null
  stdout: string
  stderr: string
}

/** Runs one of this package's TypeScript files as a process of its own, in a time zone if one is given, and resolves once it has exited. */
export async function runProcess(file: string, args: string[], timeZone?: string): Promise<ProcessResult> {
  const child = startProcess(file, args, timeZone)
  const output = { stdout: "", stderr: "" }
  child.stdout.setEncoding("utf8").on("data", (text: string) => (output.stdout += text))
  child.stderr.setEncoding("utf8").on("data", (text: string) => (output.stderr += text))
  const [status] = (await once(child, "close")) as [number | null]
  return { status, ...output }
}
