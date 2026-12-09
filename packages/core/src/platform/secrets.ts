import { SECRET_NAMES, SECRET_VALUE_SCHEMA, type SecretName } from "@kuroko/protocol"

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

/**
 * Reads the keys from their environment variables, for running without the app. The white space around a value is dropped,
 * and a variable that then holds nothing, or not what the protocol takes for a key, counts as unset.
 */
export function secretsFromEnv(env: Record<string, string | undefined>): Record<string, string> {
  const secrets: Record<string, string> = {}
  for (const name of SECRET_NAMES) {
    // A file of variables with another system's line ends leaves a carriage return on each value, and on each empty one.
    const value = SECRET_VALUE_SCHEMA.safeParse(env[SECRET_VARIABLES[name]]?.trim())
    if (value.success) secrets[name] = value.data
  }
  return secrets
}

/**
 * The environment variable `kuroko sources connect` reads a secret of the source it connects from: KUROKO_SOURCE_, the source
 * and the slot, in capitals with an underscore before each capital letter of the slot: KUROKO_SOURCE_LINEAR_API_KEY for linear's apiKey.
 */
export function sourceSecretVariable(source: string, slot: string): string {
  return `KUROKO_SOURCE_${source}_${slot.replace(/[A-Z]/g, (letter) => `_${letter}`)}`.toUpperCase()
}

/** A source's secret as the environment holds it for its slot, read as a key is; undefined for a variable that counts as unset. */
export function sourceSecretFromEnv(env: Record<string, string | undefined>, source: string, slot: string): string | undefined {
  const value = SECRET_VALUE_SCHEMA.safeParse(env[sourceSecretVariable(source, slot)]?.trim())
  return value.success ? value.data : undefined
}
