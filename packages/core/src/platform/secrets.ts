import { SECRET_NAMES, type SecretName } from "@kuroko/protocol"

/** Keys and tokens, held in memory only. The shell or the environment fills it; nothing here writes to disk. */
export interface Secrets {
  get(name: string): string | undefined
  /** Stores the value, or forgets the name when the value is null. */
  set(name: string, value: string | null): void
  has(name: string): boolean
  names(): string[]
}

/** The environment variable each key is read from by a core that no shell hands its keys to. */
export const SECRET_VARIABLES: Readonly<Record<SecretName, string>> = {
  "openai.apiKey": "OPENAI_API_KEY",
  "anthropic.apiKey": "ANTHROPIC_API_KEY",
  "assemblyai.apiKey": "ASSEMBLYAI_API_KEY",
  "deepgram.apiKey": "DEEPGRAM_API_KEY"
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

/** Reads the keys from their environment variables, for running without the app; an empty value counts as unset. */
export function secretsFromEnv(env: Record<string, string | undefined>): Record<string, string> {
  const secrets: Record<string, string> = {}
  for (const name of SECRET_NAMES) {
    const value = env[SECRET_VARIABLES[name]]
    if (value !== undefined && value !== "") secrets[name] = value
  }
  return secrets
}
