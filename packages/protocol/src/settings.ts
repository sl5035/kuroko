import * as z from "zod"

export interface SettingDefinition {
  schema: z.ZodType
  /** What the setting is until it is changed; it fits the schema. */
  default: unknown
  /** Whether an interface window may change the setting through the shell. */
  window: boolean
}

/** The speech-to-text providers a meeting session can send its audio to. */
export const STT_PROVIDER_NAME_SCHEMA = z.enum(["assemblyai", "deepgram"])

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

/**
 * Whether a text is an address audio may be sent to: wss, or plain ws to this Mac alone, with no user name or password in it
 * and no fragment, which a socket's address cannot have.
 */
function isSttEndpoint(address: string): boolean {
  if (!URL.canParse(address) || address.includes("#")) return false
  const { protocol, hostname, username, password } = new URL(address)
  if (username !== "" || password !== "") return false
  return protocol === "wss:" || (protocol === "ws:" && LOOPBACK_HOSTNAMES.has(hostname))
}

const STT_ENDPOINT_SCHEMA = z.string().max(500).refine(isSttEndpoint)

/** The product settings. The core owns and stores them, so that every client sees the same values. */
export const SETTINGS = {
  // The user's background notes, which an answer may draw on.
  "answer.notes": { schema: z.string().max(4_000), default: "", window: true },
  // The provider a meeting's audio goes to; null is whichever has a key, AssemblyAI before Deepgram.
  "stt.provider": { schema: STT_PROVIDER_NAME_SCHEMA.nullable(), default: null, window: true },
  // An address to use in place of a provider's own, for a proxy or a test server. It decides where audio is sent,
  // so no window may change it.
  "stt.endpoints": {
    schema: z.strictObject({ assemblyai: STT_ENDPOINT_SCHEMA.optional(), deepgram: STT_ENDPOINT_SCHEMA.optional() }),
    default: {},
    window: false
  }
} as const satisfies Record<string, SettingDefinition>

export type SettingKey = keyof typeof SETTINGS

/** The settings an interface window may change. */
export type WindowSettingKey = { [K in SettingKey]: (typeof SETTINGS)[K]["window"] extends true ? K : never }[SettingKey]

/** Every setting with its value. */
export type Settings = { [K in SettingKey]: z.output<(typeof SETTINGS)[K]["schema"]> }

/** New values for some of the settings; a setting that is left out keeps its value. */
export type SettingChanges = Partial<Settings>

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTINGS, key)
}

export const SETTING_KEYS: readonly SettingKey[] = Object.keys(SETTINGS).filter(isSettingKey)

export const WINDOW_SETTING_KEYS: readonly WindowSettingKey[] = SETTING_KEYS.filter((key): key is WindowSettingKey => SETTINGS[key].window)

export const SETTING_KEY_SCHEMA = z.enum(SETTING_KEYS)

type SchemasOf<K extends SettingKey> = { [P in K]: (typeof SETTINGS)[P]["schema"] }

// The compiler cannot follow a key through a list of entries, so the type says what they hold: each key's own schema.
function schemasOf<K extends SettingKey>(keys: readonly K[]): SchemasOf<K> {
  return Object.fromEntries(keys.map((key) => [key, SETTINGS[key].schema])) as SchemasOf<K>
}

/** Every setting with its value, and no other key. */
export const SETTINGS_SCHEMA = z.strictObject(schemasOf(SETTING_KEYS))

/** New values for any of the settings, each checked by its own setting's schema; no other key is taken. */
export const SETTING_CHANGES_SCHEMA = SETTINGS_SCHEMA.partial()

/** New values for the settings a window may change, and for no other. */
export const WINDOW_SETTING_CHANGES_SCHEMA = z.strictObject(schemasOf(WINDOW_SETTING_KEYS)).partial()
