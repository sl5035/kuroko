/** Keys and tokens, held in memory only. The shell or the environment fills it; nothing here writes to disk. */
export interface Secrets {
  get(name: string): string | undefined
  /** Stores the value, or forgets the name when the value is null. */
  set(name: string, value: string | null): void
  has(name: string): boolean
  names(): string[]
}

const ENVIRONMENT_SECRETS: Readonly<Record<string, string>> = {
  OPENAI_API_KEY: "openai.apiKey",
  ANTHROPIC_API_KEY: "anthropic.apiKey",
  GEMINI_API_KEY: "google.apiKey",
  VOYAGE_API_KEY: "voyage.apiKey",
  ASSEMBLYAI_API_KEY: "assemblyai.apiKey",
  DEEPGRAM_API_KEY: "deepgram.apiKey"
}

export function memorySecrets(initial: Record<string, string> = {}): Secrets {
  const values = new Map(Object.entries(initial))
  return {
    get: (name) => values.get(name),
    set(name, value) {
      if (value === null) values.delete(name)
      else values.set(name, value)
    },
    has: (name) => values.has(name),
    names: () => [...values.keys()]
  }
}

/** Reads provider keys from environment variables, for running without the app; an empty value counts as unset. */
export function secretsFromEnv(env: Record<string, string | undefined>): Record<string, string> {
  const secrets: Record<string, string> = {}
  for (const [variable, name] of Object.entries(ENVIRONMENT_SECRETS)) {
    const value = env[variable]
    if (value !== undefined && value !== "") secrets[name] = value
  }
  return secrets
}
