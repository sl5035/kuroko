import { type ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import { builtinModules } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { connectCore, type CoreConnection } from "@kuroko/core/client"
import { getLoadablePath } from "sqlite-vec"
import { parseAst } from "vite"
import { beforeAll, describe, expect, it, onTestFinished } from "vitest"
import { bundleCoreProcess, coreProcessPlugin, type CoreBundle } from "../coreBundle"
import { CORE_PROCESS_FILE } from "../src/main/supervisor/coreProcess"
import { ownTempHome } from "./ownTestCore"
import { type Account, listed } from "./vaultAndCore"

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const REPO_ROOT = path.resolve(APP_ROOT, "../..")
/** What the core's worker seam hands each thread it starts: only a thread that holds it serves tasks. */
const WORKER_MARKER = "kuroko-worker-tasks"
/** The text of the one-page PDF: enough of it that the page is not taken for a scanned image, whose text Kuroko cannot read. */
const TEXT = "The weekly plan waits on QRT-5010 until the review."

/** The bundle written as the app's build writes it, as core.js in a folder of the test's own, removed when the test finishes. */
function written(bundle: CoreBundle): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-built-"))
  onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }))
  const file = path.join(folder, CORE_PROCESS_FILE)
  fs.writeFileSync(file, bundle.code)
  return file
}

/** A PDF of one page in Helvetica whose text is TEXT, with the cross-reference table a writer would count out. */
function onePagePdf(): Uint8Array {
  const content = `BT /F1 12 Tf 72 712 Td (${TEXT}) Tj ET`
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`
  ].map((body, at) => `${at + 1} 0 obj\n${body}\nendobj\n`)
  const head = "%PDF-1.4\n"
  // Offsets count bytes, and every character here is one.
  const offsets = objects.map((_, at) => head.length + objects.slice(0, at).join("").length)
  const table = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}`
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${head.length + objects.join("").length}\n%%EOF\n`
  return new TextEncoder().encode(`${head}${objects.join("")}${xref}${trailer}`)
}

/**
 * Connects to the core a process serves once its socket answers, trying again at each turn of the event loop: no try waits on
 * a clock. A watch of the folder is no help here: macOS starts one a moment late, and the core serves within that moment.
 */
async function connectOnceServed(core: ChildProcess, socketPath: string): Promise<CoreConnection> {
  for (;;) {
    try {
      return await connectCore({ socketPath, client: "core-bundle-test" })
    } catch (err) {
      // No socket yet, or one that nothing listens on yet.
      const code = err instanceof Error && "code" in err ? err.code : undefined
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err
    }
    if (core.exitCode !== null || core.signalCode !== null) throw new Error(`the core's process ended before it served: ${core.exitCode}`)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/**
 * The account as the core lists it once its stream has been read to an end, well or not, asked again at each turn of the event
 * loop: the end of a read is told to no client.
 */
async function readToAnEnd(client: CoreConnection, accountId: string): Promise<Account> {
  for (;;) {
    const account = (await client.call("sources.list", {})).accounts.find((one) => one.accountId === accountId)
    if (account !== undefined && account.streams.some(({ lastOkAt, lastError }) => lastOkAt !== null || lastError !== null)) return account
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** What the walk below reads of a node of parsed code. */
interface ParsedNode {
  type?: unknown
  value?: unknown
  name?: unknown
  callee?: ParsedNode
  source?: ParsedNode
  arguments?: ParsedNode[]
  expressions?: unknown[]
  quasis?: Array<{ value?: { cooked?: unknown } }>
}

/**
 * Every module the code loads by a name written out, as require() or import() is handed it. The code is parsed, not searched:
 * pdf.js writes such a call into a string for a window's worker, and unpdf shows one in a comment.
 */
function modulesLoaded(code: string): string[] {
  const loaded: string[] = []
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null) return
    const node = value as ParsedNode
    const required = node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "require"
    const name = writtenOut(node.type === "ImportExpression" ? node.source : required ? node.arguments?.[0] : undefined)
    if (name !== undefined) loaded.push(name)
    for (const child of Object.values(node)) visit(child)
  }
  visit(parseAst(code))
  return loaded
}

/** What a string written out in the code says, with nothing in it worked out as the code runs; undefined for anything else. */
function writtenOut(node: ParsedNode | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value
  const cooked = node?.quasis?.[0]?.value?.cooked
  return node?.type === "TemplateLiteral" && node.expressions?.length === 0 && typeof cooked === "string" ? cooked : undefined
}

/** Every line of a log file, parsed. */
function logRecords(file: string): unknown[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
}

// The build writes this bundle as out/main/core.js, and that file is what the packaged app starts its core from.
describe("the core's process as the app's build bundles it", () => {
  let bundle: CoreBundle
  /** The files the bundler says it made the bundle from, as paths inside the repository. */
  let files: string[]

  beforeAll(async () => {
    bundle = await bundleCoreProcess(APP_ROOT, "node24")
    files = bundle.modules.map((file) => path.relative(REPO_ROOT, file))
  })

  // The bundler also lists what it made up in place of a file, such as a stand-in for a library that is not installed.
  it("lists the files it was made from, and nothing that is not a file", () => {
    expect(bundle.modules.filter((file) => !path.isAbsolute(file) || !fs.existsSync(file))).toEqual([])
  })

  it("is made from the core's process file, the core behind it and the protocol", () => {
    expect(files).toContain("packages/core/src/bin/core.ts")
    expect(files).toContain("packages/core/src/main.ts")
    expect(files).toContain("packages/protocol/src/methods.ts")
  })

  // The files listed above show the list is a real one, so a list without the doubles is a bundle without them.
  it("holds none of the core's test doubles, and nothing else written for tests", () => {
    expect(files.filter((file) => file.startsWith("packages/core/src/testing/"))).toEqual([])
    expect(files.filter((file) => /(^|\/)(tests?|testing)\/|\.test\.|(^|\/)vitest(\/|$)/.test(file))).toEqual([])
  })

  it("holds nothing of the shell, the interface or Electron", () => {
    expect(files.filter((file) => file.startsWith("apps/") || /(^|\/)node_modules\/electron(\/|$)/.test(file))).toEqual([])
  })

  it("is one script that loads nothing but Node's own modules", () => {
    const loaded = modulesLoaded(bundle.code)
    expect(loaded).toContain("node:sqlite")
    expect([...new Set(loaded)].filter((name) => !name.startsWith("node:") && !builtinModules.includes(name))).toEqual([])
  })

  it("started as a worker thread with the seam's marker, the core's script serves the PDF task and starts no core", async () => {
    const untouched = path.join(ownTempHome().home, "untouched")
    // Handed a data folder as the app hands one to the core, a thread that started a core would make it, its log and its socket.
    const worker = new Worker(written(bundle), { workerData: WORKER_MARKER, argv: ["--home", untouched], stdout: true, stderr: true })
    onTestFinished(() => void worker.terminate())
    const printed: string[] = []
    worker.stdout.on("data", (chunk: Buffer) => void printed.push(chunk.toString()))
    worker.stderr.on("data", (chunk: Buffer) => void printed.push(chunk.toString()))
    const replied = once(worker, "message")

    worker.postMessage({ task: "pdf", input: onePagePdf() })

    expect(await replied).toEqual([{ ok: true, value: { pages: [TEXT] } }])
    // What a thread prints is all handed over by its exit.
    await worker.terminate()
    expect(printed).toEqual([])
    expect(fs.existsSync(untouched)).toBe(false)
  })

  // Starting a process takes a moment, and on a busy machine longer than a test usually gets.
  it("started as the app starts it, the bundled core reads a PDF in a thread run from its own script", { timeout: 60_000 }, async () => {
    const { home, paths } = ownTempHome()
    const folder = path.join(home, "notes")
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, "plan.pdf"), onePagePdf())
    const core = spawn(process.execPath, [written(bundle), "--home", home, "--vec-extension", getLoadablePath()], {
      env: { TMPDIR: os.tmpdir(), ...(process.versions.electron === undefined ? {} : { ELECTRON_RUN_AS_NODE: "1" }) },
      stdio: ["ignore", "ignore", "pipe"]
    })
    onTestFinished(() => void core.kill("SIGKILL"))
    const printed: string[] = []
    core.stderr.on("data", (chunk: Buffer) => void printed.push(chunk.toString()))
    const exited = once(core, "exit")

    const client = await connectOnceServed(core, paths.socket)
    onTestFinished(() => client.close())
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "localfs", label: "Notes", options: { path: folder } })
    await client.call("sources.check", { accountId })
    await listed(client, (accounts) =>
      accounts.some((account) => account.accountId === accountId && account.check !== null && !account.checking)
    )
    await client.call("sources.configure", { accountId, containers: ["."], since: null })
    const read = await readToAnEnd(client, accountId)
    await client.call("shutdown", {})

    expect(client.hello.pid).toBe(core.pid)
    expect(await exited).toEqual([0, null])
    expect(printed).toEqual([])
    expect(logRecords(paths.coreLog)).toContainEqual(expect.objectContaining({ scope: "core", event: "ready", workerScript: true }))
    // A thread started from any other file serves no task, and the PDF would wait as no_worker.
    expect(read).toMatchObject({ streams: [{ stream: ".", lastError: null }], events: 1, failures: 0 })
  })

  it("goes into the shell's build under the name the shell starts the core from, with its files watched for changes", async () => {
    const emitted: unknown[] = []
    const watched: string[] = []
    const context = { emitFile: (file: unknown) => emitted.push(file), addWatchFile: (file: string) => watched.push(file) }
    const plugin = coreProcessPlugin()
    /** Calls a hook of the plugin as the build would. */
    const call = (hook: unknown, ...args: unknown[]): unknown => (hook as (...args: unknown[]) => unknown).call(context, ...args)

    call(plugin.configResolved, { root: APP_ROOT, build: { target: "node24" } })
    await call(plugin.buildStart)

    expect(CORE_PROCESS_FILE).toBe("core.js")
    // A chunk, which every build writes; a build for Node writes its assets only when it is told to.
    expect(emitted).toEqual([{ type: "prebuilt-chunk", fileName: CORE_PROCESS_FILE, code: bundle.code }])
    expect(watched).toEqual(bundle.modules)
  })
})
