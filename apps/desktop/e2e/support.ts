import { _electron as electron, expect, test as base, type ElectronApplication } from "@playwright/test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connectCore, type CoreConnection } from "@kuroko/core/client"

const APP_FOLDER = path.resolve(__dirname, "..")
const CORE_SERVICE_NAME = "Kuroko Core"
/** Long enough for the second that passes before a first restart, and for a core to start after it. */
export const CORE_READY_MS = 15_000
/** Longer than a quit takes that waits its five seconds for the core and then kills it. */
const QUIT_MS = 15_000

interface AppFixtures {
  /** A data folder of the test's own. It is removed when the test is over, however the test ended. */
  home: string
  /**
   * Starts the app on that folder, with the test's own variables unless others are given and with any switches for
   * Chromium, and quits it when the test is over.
   */
  launchApp(env?: NodeJS.ProcessEnv, switches?: string[]): Promise<ElectronApplication>
}

/** A test that gets its data folder and its app from here, so that neither outlives it. */
export const test = base.extend<AppFixtures>({
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  home: async ({}, use) => {
    // A short path, resolved: the folder holds the core's Unix socket, whose path length is limited.
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "kk-e2e-"))
    try {
      await use(home)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
  launchApp: async ({ home }, use) => {
    const started: ElectronApplication[] = []
    try {
      await use(async (env = process.env, switches = []) => {
        const app = await electron.launch({ args: [APP_FOLDER, ...switches], env: { ...env, KUROKO_HOME: home } })
        started.push(app)
        return app
      })
    } finally {
      for (const app of started) await quitApp(app)
    }
  }
})

/**
 * Quits the app and waits for it to go. An app still there after `QUIT_MS` is killed and reported: closing alone
 * waits without end, and a test that never returns from it leaves its data folder behind.
 */
export async function quitApp(app: ElectronApplication): Promise<void> {
  let killed = false
  const overdue = setTimeout(() => {
    killed = true
    app.process().kill("SIGKILL")
  }, QUIT_MS)
  try {
    await app.close()
  } finally {
    clearTimeout(overdue)
  }
  if (killed) throw new Error(`the app had not quit ${QUIT_MS} ms after it was asked to, and was killed`)
}

/** Connects as a client of its own, as soon as a core serves the socket; the connection has what that core said in its hello. */
export async function connectWhenServed(socketPath: string): Promise<CoreConnection> {
  let client: CoreConnection | undefined
  await expect(async () => {
    client = await connectCore({ socketPath, client: "kuroko-e2e" })
  }).toPass({ timeout: CORE_READY_MS, intervals: [50] })
  if (client === undefined) throw new Error(`no core served ${socketPath}`)
  return client
}

/** The id of the core's process: Electron lists it among the app's own, under the name the shell gave it. */
export async function coreProcessId(app: ElectronApplication, former?: number): Promise<number> {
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
