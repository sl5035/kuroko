import { expect, type ElectronApplication } from "@playwright/test"
import path from "node:path"
import { connectCore } from "@kuroko/core/client"
import type { Client } from "@kuroko/protocol"

export const APP_FOLDER = path.resolve(__dirname, "..")
const CORE_SERVICE_NAME = "Kuroko Core"
/** Long enough for the second that passes before a first restart, and for a core to start after it. */
export const CORE_READY_MS = 15_000

/** Connects as a client of its own, as soon as a core serves the socket. */
export async function connectWhenServed(socketPath: string): Promise<Client> {
  let client: Client | undefined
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
