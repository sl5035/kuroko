import { _electron as electron, expect, test as base, type ElectronApplication } from "@playwright/test"
import { once } from "node:events"
import fs from "node:fs"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { connectCore, homePaths, type CoreConnection } from "@kuroko/core/client"
import { WebSocketServer } from "ws"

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
  /** A speech-to-text provider of the test's own, on this Mac. It is closed when the test is over. */
  stt: ScriptedSttServer
}

/** What the scripted provider says of the audio it hears, once it has heard a second of it: one finished line. */
export const SCRIPTED_LINE = "the quokka ships on friday"
/** A second of 16-bit mono audio at 16 kHz, in bytes. */
const SECOND_OF_AUDIO_BYTES = 32_000

export interface ScriptedSttServer {
  /** The address a core is given in place of the provider's own. */
  url: string
  /** How many streams were opened, and how much audio they were sent in all. */
  heard(): { streams: number; audioBytes: number }
}

/** The one line as Deepgram says a finished one, with each word timed inside the first second of the stream. */
function scriptedResults(): unknown {
  const words = SCRIPTED_LINE.split(" ").map((word, index) => ({ word, start: 0.1 + index * 0.15, end: 0.2 + index * 0.15 }))
  return { type: "Results", is_final: true, speech_final: true, channel: { alternatives: [{ transcript: SCRIPTED_LINE, words }] } }
}

/**
 * Plays Deepgram's part on a socket of this Mac: it takes a stream's audio, says its one line once it has heard a
 * second of it, and ends a stream that asks to be ended. No test reaches a real provider or uses a real key.
 */
async function scriptedSttServer(): Promise<{ stt: ScriptedSttServer; close(): Promise<void> }> {
  const server = new WebSocketServer({ host: "localhost", port: 0 })
  await once(server, "listening")
  const heard = { streams: 0, audioBytes: 0 }
  server.on("connection", (socket) => {
    heard.streams += 1
    let streamBytes = 0
    socket.on("message", (data, isBinary) => {
      if (!isBinary) {
        // The one message of the client's that needs an answer: it asks for the stream to end.
        if (data.toString().includes('"CloseStream"')) {
          socket.send(JSON.stringify({ type: "Metadata" }))
          socket.close(1000)
        }
        return
      }
      const bytes = Buffer.isBuffer(data) ? data.length : 0
      const saidBefore = streamBytes >= SECOND_OF_AUDIO_BYTES
      streamBytes += bytes
      heard.audioBytes += bytes
      if (!saidBefore && streamBytes >= SECOND_OF_AUDIO_BYTES) socket.send(JSON.stringify(scriptedResults()))
    })
  })
  const { port } = server.address() as AddressInfo
  return {
    stt: { url: `ws://localhost:${port}`, heard: () => ({ ...heard }) },
    close: () =>
      new Promise((resolve) => {
        for (const socket of server.clients) socket.terminate()
        server.close(() => resolve())
      })
  }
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
  // eslint-disable-next-line no-empty-pattern -- Playwright reads what a fixture needs from this pattern, and this one needs nothing
  stt: async ({}, use) => {
    const { stt, close } = await scriptedSttServer()
    try {
      await use(stt)
    } finally {
      await close()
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

/**
 * Sets the app's core up to hear, as a client of its own: a made-up key for Deepgram, and the scripted provider's
 * address in place of Deepgram's. No window can do either, and the app hands its core no key yet.
 */
export async function hearingCore(home: string, stt: ScriptedSttServer): Promise<CoreConnection> {
  const client = await connectWhenServed(homePaths(home).socket)
  await client.call("secrets.set", { name: "deepgram.apiKey", value: "made-up-key-for-the-scripted-provider" })
  await client.call("settings.set", { changes: { "stt.provider": "deepgram", "stt.endpoints": { deepgram: stt.url } } })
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
