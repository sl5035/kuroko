import type { Client } from "@kuroko/protocol"
import { connectCore } from "../client/index"
import type { ConnectorRegistry } from "../connectors/registry"
import type { SttProvider } from "../live/stt/types"
import { type Core, startCore, type StartCoreOptions } from "../main"
import type { Cassette } from "../models/cassette"
import type { ProviderName } from "../models/types"
import { HomeInUseError } from "../platform/homeLock"
import { ScriptedLlm } from "./scriptedLlm"
import { assertTemporaryHome, tempHome, type TempHome } from "./tempHome"
import { createTestPlatform, type TestPlatform, type TestPlatformOptions } from "./testPlatform"

export interface TestCore {
  core: Core
  /** A connection that has completed `hello`. */
  client: Client
  platform: TestPlatform
  /**
   * The stand-in for each model provider: it replies as the test scripts it, embeds without a model, and keeps every
   * request it was sent. The core uses one only while it holds that provider's key, as it would the provider itself.
   */
  providers: Readonly<Record<ProviderName, ScriptedLlm>>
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
  /** Null starts the core without the vector extension, as on a Mac where its library cannot be loaded. */
  vecExtensionPath?: null
  /** Has what the stand-ins answer recorded, or every call answered from a recording in their place. */
  cassette?: Cassette
  /** The connector of each source, in place of the real ones: `{ ...CONNECTORS, fixture: scripted.entry }` has a ScriptedSource read. */
  connectors?: ConnectorRegistry
  /** Whether the core keeps its backups, as a core run until it is stopped does; when omitted it does not. */
  backups?: boolean
  /** Whether a decision whose question names no topic is looked for by search, as when omitted. */
  topicsByMeaning?: boolean
  /** Whether a decision's record lists its open proposals, as it does when omitted. */
  spokenInRecords?: boolean
  /** Whether a loaded workspace's chunks are read for search, as an evaluation asks; not when omitted. */
  readLoadedWorkspaces?: boolean
}

const CLIENT_NAME = "test"

/**
 * Starts a whole core with every seam replaced by its double, and connects a client to it. The core runs on `temp`,
 * a new temporary folder unless the test brings one; a folder outside the temporary directory is refused untouched.
 */
export async function startTestCore(
  {
    devMethods,
    stt,
    vecExtensionPath,
    cassette,
    connectors,
    backups,
    topicsByMeaning,
    spokenInRecords,
    readLoadedWorkspaces,
    ...seams
  }: TestCoreOptions = {},
  temp: TempHome = tempHome()
): Promise<TestCore> {
  assertTemporaryHome(temp.home)
  const platform = createTestPlatform(seams)
  const providers = {
    openai: new ScriptedLlm({ clock: platform.clock, name: "openai" }),
    anthropic: new ScriptedLlm({ clock: platform.clock, name: "anthropic" })
  }
  // No test core is ever given an adapter that reaches a provider: its models are the stand-ins, whatever keys it holds.
  const adapters = { openai: () => providers.openai, anthropic: () => providers.anthropic }
  const sttProviders = stt === undefined ? undefined : only(stt)
  let core: Core | undefined
  try {
    core = await startCore({
      home: temp.home,
      platform,
      devMethods,
      vecExtensionPath,
      sttProviders,
      adapters,
      cassette,
      connectors,
      backups,
      topicsByMeaning,
      spokenInRecords,
      readLoadedWorkspaces
    })
    const client = await connectCore({ socketPath: core.socketPath, client: CLIENT_NAME })
    return { core, client, platform, providers, home: temp.home, stop: stopper(core, client, temp) }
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
