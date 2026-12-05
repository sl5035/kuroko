import { ASSEMBLYAI_HOST, createAssemblyAiProvider } from "./assemblyai"
import { createDeepgramProvider, DEEPGRAM_HOST } from "./deepgram"
import type { CloudSttOptions, CloudSttProvider } from "./stream"
import type { SttProviderName } from "./types"

export interface SttProviderEntry {
  /** The hosts its streams reach; each has to be on the allow-list before a stream is opened. */
  hosts: readonly string[]
  create(options: CloudSttOptions): CloudSttProvider
}

/** How each speech-to-text provider is built, and where its streams go. */
export const STT_PROVIDERS: Readonly<Record<SttProviderName, SttProviderEntry>> = {
  assemblyai: { hosts: [ASSEMBLYAI_HOST], create: createAssemblyAiProvider },
  deepgram: { hosts: [DEEPGRAM_HOST], create: createDeepgramProvider }
}
