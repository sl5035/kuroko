import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  coreArguments,
  coreEnvironment,
  socketFromBefore,
  startCoreProcess,
  vecExtensionPath,
  type CoreProcessDeps
} from "../src/main/supervisor/coreProcess"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** Everything a person's shell might hand the app: settings for Node and its libraries, a proxy, and keys. */
const USER_ENVIRONMENT = {
  HOME: "/Users/someone",
  TMPDIR: "/var/folders/xy/T/",
  PATH: "/usr/bin:/bin",
  LANG: "de_DE.UTF-8",
  TZ: "Asia/Seoul",
  KUROKO_HOME: "/tmp/kuroko-elsewhere",
  KUROKO_LOG_LEVEL: "debug",
  NODE_OPTIONS: "--require /tmp/planted.js",
  NODE_EXTRA_CA_CERTS: "/tmp/planted.pem",
  NODE_TLS_REJECT_UNAUTHORIZED: "0",
  NODE_USE_ENV_PROXY: "1",
  NODE_COMPILE_CACHE: "/tmp/planted",
  NODE_DISABLE_COMPILE_CACHE: "1",
  HTTPS_PROXY: "http://proxy.invalid:3128",
  SSL_CERT_FILE: "/tmp/planted.pem",
  WS_NO_BUFFER_UTIL: "1",
  ELECTRON_RUN_AS_NODE: "1",
  OPENAI_API_KEY: "sk-made-up-openai-key",
  ANTHROPIC_API_KEY: "sk-ant-made-up-key",
  DEEPGRAM_API_KEY: "made-up-deepgram-key",
  GITHUB_TOKEN: "ghp_madeupmadeupmadeupmadeup"
}

/** Where the system says the user's folder and temporary files are, whatever the app's environment holds. */
const SYSTEM = { homedir: () => "/Users/as-the-system-says", tmpdir: () => "/tmp/as-the-system-says" }
const STARTED_ON = {
  file: "/app/out/main/core.js",
  home: "/data/kuroko",
  vecExtension: "/app/Resources/vec0.dylib",
  packaged: true,
  tmutil: true
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Starts the core's process on a stand-in for Electron's, and records what was asked of everything around it. */
function start(env: NodeJS.ProcessEnv = USER_ENVIRONMENT, packaged = STARTED_ON.packaged) {
  const child = Object.assign(new EventEmitter(), { pid: undefined as number | undefined, stderr: new PassThrough() })
  const forked: unknown[][] = []
  /** What was done to start the process, in order. */
  const steps: string[] = []
  const signals: string[] = []
  const logged: string[] = []
  const passedOn: string[] = []
  const refusal = { code: null as string | null }
  const deps: CoreProcessDeps = {
    fork: ((...args: unknown[]) => {
      steps.push(`fork ${String(args[0])}`)
      forked.push(args)
      return child
    }) as never,
    readFile: (file) => void steps.push(`read ${file}`),
    system: SYSTEM,
    kill: (pid, signal) => {
      signals.push(`${signal} ${pid}`)
      if (refusal.code !== null) throw Object.assign(new Error("kill failed"), { code: refusal.code })
    },
    stderr: { write: (text) => passedOn.push(text) },
    logger: { error: (scope, message) => void logged.push(`[${scope}] ${message}`) }
  }
  const core = startCoreProcess({ ...STARTED_ON, packaged, env }, deps)
  /** The process comes up, as Electron reports it. */
  const spawn = (pid: number): void => {
    child.pid = pid
    child.emit("spawn")
  }
  return { core, child, forked, steps, signals, logged, passedOn, refusal, spawn }
}

describe("where the sqlite-vec library is", () => {
  it("is among the resources of a packaged app", () => {
    const app = { packaged: true, resourcesPath: "/Applications/Kuroko.app/Contents/Resources", appPath: "/elsewhere" }
    expect(vecExtensionPath(app)).toBe("/Applications/Kuroko.app/Contents/Resources/vec0.dylib")
  })

  it("is where the workspace's packages are installed, in a run from the source tree", () => {
    const app = { packaged: false, resourcesPath: "/elsewhere", appPath: "/work/kuroko/apps/desktop" }
    expect(vecExtensionPath(app)).toBe("/work/kuroko/node_modules/sqlite-vec-darwin-arm64/vec0.dylib")
  })

  // The package is installed on the one kind of Mac the app is built for, and nowhere else.
  it.runIf(process.platform === "darwin" && process.arch === "arm64")("is a file this source tree has", () => {
    const library = vecExtensionPath({ packaged: false, resourcesPath: "/elsewhere", appPath: APP_ROOT })
    expect(fs.statSync(library).isFile()).toBe(true)
  })
})

describe("the arguments of the core's process", () => {
  const ON = { home: "/data/kuroko", vecExtension: "/app/Resources/vec0.dylib", tmutil: true }

  // A development method loads made-up data into the core, which nothing in an installed app may do.
  it("never ask a packaged app's core for its development methods", () => {
    expect(coreArguments({ ...ON, packaged: true })).toEqual(["--home", "/data/kuroko", "--vec-extension", "/app/Resources/vec0.dylib"])
  })

  it("ask the core of a run from the source tree for them, with the flag the core's own entry reads", () => {
    expect(coreArguments({ ...ON, packaged: false })).toEqual([
      "--home",
      "/data/kuroko",
      "--vec-extension",
      "/app/Resources/vec0.dylib",
      "--dev"
    ])
  })

  // The tests of the whole app run no tmutil: a run from the source tree may say so, and a packaged app's core always runs it.
  it("ask the core of a run from the source tree to run no tmutil when it was told so, and never a packaged app's", () => {
    expect(coreArguments({ ...ON, packaged: false, tmutil: false })).toEqual([
      "--home",
      "/data/kuroko",
      "--vec-extension",
      "/app/Resources/vec0.dylib",
      "--dev",
      "--no-tmutil"
    ])
    expect(coreArguments({ ...ON, packaged: true, tmutil: false })).toEqual(coreArguments({ ...ON, packaged: true }))
  })

  it("are what the process is started with, in a packaged app and in a run from the source tree", () => {
    expect(start(USER_ENVIRONMENT, true).forked[0][1]).toEqual(coreArguments({ ...ON, packaged: true }))
    expect(start(USER_ENVIRONMENT, false).forked[0][1]).toEqual(coreArguments({ ...ON, packaged: false }))
  })
})

describe("the environment of the core's process", () => {
  it("is where the user's folder and temporary files are, and nothing else of the app's own environment", () => {
    expect(coreEnvironment(USER_ENVIRONMENT, SYSTEM)).toEqual({ HOME: "/Users/someone", TMPDIR: "/var/folders/xy/T/" })
  })

  it("holds no setting of Node's, no proxy, no data folder and no key, whatever the app was started with", () => {
    const env = coreEnvironment(USER_ENVIRONMENT, SYSTEM)
    const told = [...Object.keys(env), ...Object.values(env)].join("\n")
    expect(told).not.toMatch(/NODE_|PROXY|KUROKO_|ELECTRON_|_KEY|TOKEN|planted|made-?up/i)
  })

  // Electron takes an environment with nothing in it for none at all, and hands such a process the app's whole one.
  it("is never empty: what the app's environment lacks, or has with nothing in it, is as the system says", () => {
    const asTheSystemSays = { HOME: "/Users/as-the-system-says", TMPDIR: "/tmp/as-the-system-says" }
    expect(coreEnvironment({}, SYSTEM)).toEqual(asTheSystemSays)
    expect(coreEnvironment({ HOME: "", TMPDIR: "" }, SYSTEM)).toEqual(asTheSystemSays)
    expect(coreEnvironment({ HOME: "/Users/someone" }, SYSTEM)).toEqual({ ...asTheSystemSays, HOME: "/Users/someone" })
    expect(coreEnvironment({ TMPDIR: "/var/folders/xy/T/" }, SYSTEM)).toEqual({ ...asTheSystemSays, TMPDIR: "/var/folders/xy/T/" })
  })
})

describe("a socket file that was there before the core's process started", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  /** A folder of the test's own, and the path a socket has in it. */
  function socketPath(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-socket-"))
    dirs.push(dir)
    return path.join(dir, "core.sock")
  }

  it("is known for as long as it stays: a core that still serves the folder keeps it", () => {
    const socket = socketPath()
    fs.writeFileSync(socket, "")
    const isFromBefore = socketFromBefore(socket)

    expect(isFromBefore()).toBe(true)
    expect(isFromBefore()).toBe(true)
  })

  it("is not taken for the file the new process puts in its place", () => {
    const socket = socketPath()
    fs.writeFileSync(socket, "")
    const isFromBefore = socketFromBefore(socket)

    // Moved aside rather than deleted, so that no file system hands its place on disk to the new file.
    fs.renameSync(socket, `${socket}.old`)
    expect(isFromBefore()).toBe(false)
    fs.writeFileSync(socket, "")

    expect(isFromBefore()).toBe(false)
  })

  it("is none when there was no file: whatever appears is the new process's", () => {
    const socket = socketPath()
    const isFromBefore = socketFromBefore(socket)

    expect(isFromBefore()).toBe(false)
    fs.writeFileSync(socket, "")

    expect(isFromBefore()).toBe(false)
  })
})

describe("starting the core's process", () => {
  it("runs the core's file as a utility process named Kuroko Core, on the data folder, with the library to load", () => {
    const { forked } = start()
    expect(forked).toEqual([
      [
        "/app/out/main/core.js",
        ["--home", "/data/kuroko", "--vec-extension", "/app/Resources/vec0.dylib"],
        { serviceName: "Kuroko Core", env: { HOME: "/Users/someone", TMPDIR: "/var/folders/xy/T/" }, stdio: ["ignore", "inherit", "pipe"] }
      ]
    ])
  })

  // An argument can be read by every process of every user, and so can a variable by the user's own.
  it("puts no key in the arguments or the environment", () => {
    const { forked } = start()
    expect(JSON.stringify(forked)).not.toMatch(/made-?up|planted|_KEY|TOKEN/i)
  })

  // With neither variable the process would otherwise be given no environment, which Electron reads as the app's own.
  it("gives the process an environment of its own even when the app has neither HOME nor TMPDIR", () => {
    const { HOME: _home, TMPDIR: _tmpdir, ...withoutEither } = USER_ENVIRONMENT
    const { forked } = start(withoutEither)

    expect((forked[0][2] as { env: unknown }).env).toEqual({ HOME: "/Users/as-the-system-says", TMPDIR: "/tmp/as-the-system-says" })
  })

  // Electron checks a file of the packaged app against the app's own record of it only where the shell reads it.
  it("reads the core's file itself before it starts the process from it", () => {
    const { steps } = start()
    expect(steps).toEqual(["read /app/out/main/core.js", "fork /app/out/main/core.js"])
  })

  it("starts no process from a file it could not read", () => {
    const unreadable = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })
    const fork = vi.fn()
    const readFile = (): never => {
      throw unreadable
    }
    const deps = { fork, readFile, system: SYSTEM, kill: () => {}, stderr: { write: () => {} }, logger: { error: () => {} } }

    expect(() => startCoreProcess({ ...STARTED_ON, env: USER_ENVIRONMENT }, deps as never)).toThrow(unreadable)
    expect(fork).not.toHaveBeenCalled()
  })

  // The shell tells its own core from any other by this id, which the core gives in its hello.
  it("goes by the id Electron gives the process: none until it has spawned, and none once Electron has taken it away again", () => {
    const { core, child, spawn } = start()
    const before = core.pid()

    spawn(4242)
    const running = core.pid()
    child.pid = undefined

    expect([before, running, core.pid()]).toEqual([undefined, 4242, undefined])
  })

  it("reports the exit status once the process has ended", () => {
    const { core, child } = start()
    const ended: number[] = []
    core.onExit((code) => ended.push(code))

    child.emit("exit", 1)

    expect(ended).toEqual([1])
  })
})

describe("what the core's process writes to stderr", () => {
  it("is logged when it is the core's own line about a failure, which holds no content", async () => {
    const { child, logged, passedOn } = start()

    child.stderr.write("kuroko core: start failed: HomeInUseError: a running core already owns the data folder /data/kuroko\n")
    await settle()

    expect(logged).toEqual(["[core] start failed: HomeInUseError: a running core already owns the data folder /data/kuroko"])
    expect(passedOn).toEqual([])
  })

  // Node writes an uncaught error there with its message, and a message can quote what the core was working on.
  it("is passed on to the shell's own stderr and kept out of the log when it is anything else", async () => {
    const { child, logged, passedOn } = start()

    child.stderr.write("SyntaxError: Unexpected token 'w', \"what did we decide\" is not valid JSON\n    at JSON.parse (<anonymous>)\n")
    await settle()

    expect(logged).toEqual([])
    expect(passedOn).toEqual([
      "SyntaxError: Unexpected token 'w', \"what did we decide\" is not valid JSON\n",
      "    at JSON.parse (<anonymous>)\n"
    ])
  })

  it("is read line by line, however the lines arrive", async () => {
    const { child, logged, passedOn } = start()

    child.stderr.write("(node:4242) ExperimentalWarning: SQLite is an experimental feature\nkuroko core: stop fai")
    child.stderr.write("led: KurokoError: the monitor would not stop\n")
    await settle()

    expect(passedOn).toEqual(["(node:4242) ExperimentalWarning: SQLite is an experimental feature\n"])
    expect(logged).toEqual(["[core] stop failed: KurokoError: the monitor would not stop"])
  })
})

describe("ending the core's process", () => {
  it("asks it to end with SIGTERM and kills it with SIGKILL, by the id Electron gave it", () => {
    const { core, signals, spawn } = start()
    spawn(4242)

    core.stop()
    core.kill()

    expect(signals).toEqual(["SIGTERM 4242", "SIGKILL 4242"])
  })

  it("waits for a process that has not spawned yet, which has no id to be signalled by", () => {
    const { core, signals, spawn } = start()

    core.stop()
    core.kill()
    expect(signals).toEqual([])
    spawn(4242)

    expect(signals).toEqual(["SIGTERM 4242", "SIGKILL 4242"])
  })

  it("is nothing to report when the process has just gone by itself", () => {
    const { core, signals, refusal, spawn } = start()
    spawn(4242)
    refusal.code = "ESRCH"

    expect(() => core.kill()).not.toThrow()
    expect(signals).toEqual(["SIGKILL 4242"])
  })

  it("fails when the signal cannot be sent for any other reason", () => {
    const { core, refusal, spawn } = start()
    spawn(4242)
    refusal.code = "EPERM"

    expect(() => core.kill()).toThrow(/kill failed/)
  })
})
