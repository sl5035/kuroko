import type { Client } from "@kuroko/protocol"
import { connectCore } from "../client/index"
import type { SttProvider } from "../live/stt/types"
import { type Core, startCore, type StartCoreOptions } from "../main"
import { HomeInUseError } from "../platform/homeLock"
import { assertTemporaryHome, tempHome, type TempHome } from "./tempHome"
import { createTestPlatform, type TestPlatform, type TestPlatformOptions } from "./testPlatform"

export interface TestCore {
  core: Core
  /** A connection that has completed `hello`. */
  client: Client
  platform: TestPlatform
  /** The core's data folder, a temporary one. */
  home: string
  /** Closes the client, stops the core and removes the data folder; calling it again changes nothing. */
  stop(): Promise<void>
}

export interface TestCoreOptions extends TestPlatformOptions {
  /** Whether the core serves the development methods, which is how a test loads a workspace; when omitted it does not. */
  devMethods?: boolean
  /**
   * A speech-to-text provider, such as a ScriptedStt, for a session to get whichever provider the settings and keys come to.
   * A key has to be set all the same: without one the core has no provider, as outside a test.
   */
  stt?: SttProvider
}

const CLIENT_NAME = "test"

/**
 * Starts a whole core with every seam replaced by its double, and connects a client to it. The core runs on `temp`,
 * a new temporary folder unless the test brings one; a folder outside the temporary directory is refused untouched.
 */
export async function startTestCore({ devMethods, stt, ...seams }: TestCoreOptions = {}, temp: TempHome = tempHome()): Promise<TestCore> {
  assertTemporaryHome(temp.home)
  const platform = createTestPlatform(seams)
  let core: Core | undefined
  try {
    core = await startCore({ home: temp.home, platform, devMethods, sttProviders: stt === undefined ? undefined : only(stt) })
    const client = await connectCore({ socketPath: core.socketPath, client: CLIENT_NAME })
    return { core, client, platform, home: temp.home, stop: stopper(core, client, temp) }
  } catch (err) {
    try {
      await core?.stop()
    } finally {
      // A folder that turned out to be another core's was never this one's to remove.
      if (!(err instanceof HomeInUseError)) temp.remove()
    }
    throw err
  }
}

/** A table in which every provider is the test's own, which reaches no host. */
function only(stt: SttProvider): StartCoreOptions["sttProviders"] {
  const entry = { hosts: [], create: () => stt }
  return { assemblyai: entry, deepgram: entry }
}

function stopper(core: Core, client: Client, temp: TempHome): () => Promise<void> {
  return async () => {
    client.close()
    try {
      await core.stop()
      await client.closed
    } finally {
      temp.remove()
    }
  }
}
