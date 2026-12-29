import * as z from "zod"
import { SOURCE_NAME_SCHEMA } from "./sources"

export interface SettingDefinition {
  schema: z.ZodType
  /** What the setting is until it is changed; it fits the schema. */
  default: unknown
  /** Whether an interface window may change the setting through the shell. */
  window: boolean
}

/** The speech-to-text providers a meeting session can send its audio to. */
export const STT_PROVIDER_NAME_SCHEMA = z.enum(["assemblyai", "deepgram"])

// The names this Mac has for itself: the only hosts an address may reach over plain ws or plain http.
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

// A name or a word for the speech-to-text provider to listen for: 2 to 50 characters on one line, six words at the most,
// with no space at either end. A provider ignores a longer one. Characters are UTF-16 units, as the core and the window count them.
const KEYTERM_SCHEMA = z
  .string()
  .refine((term) => term.length >= 2 && term.length <= 50)
  .regex(/^\S+( \S+){0,5}$/)
const KEYTERMS_SCHEMA = z.array(KEYTERM_SCHEMA).max(100)

/** The providers of language models a setting can name. */
export const MODEL_PROVIDER_SCHEMA = z.enum(["openai", "anthropic"])
/** A model's name as its provider writes it. It is logged and kept with every call, so it holds no white space. */
export const MODEL_NAME_SCHEMA = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/)
// What serves one role, or null for the core's own choice among the providers it holds a key for.
const ROLE_MODEL_SCHEMA = z
  .strictObject({ provider: MODEL_PROVIDER_SCHEMA, model: MODEL_NAME_SCHEMA, effort: z.enum(["none", "low", "medium", "high"]) })
  .nullable()
const ENDPOINT_SCHEMA = z
  .url({ protocol: /^https?$/ })
  .max(500)
  // Every client may read a setting, so an address that carries a username or password is refused: that would be a key.
  // So is plain http to another machine: the core sends no prompt that way, and would refuse the address at every call.
  .refine((address) => {
    const url = URL.parse(address)
    if (url === null || url.username !== "" || url.password !== "") return false
    return url.protocol === "https:" || LOOPBACK_HOSTNAMES.has(url.hostname)
  })

// A source's own address is replaced only by one on this Mac: a stand-in server's, never another machine's.
const LOCAL_ENDPOINT_SCHEMA = ENDPOINT_SCHEMA.refine((address) => LOOPBACK_HOSTNAMES.has(URL.parse(address)?.hostname ?? ""))

/** The product settings. The core owns and stores them, so that every client sees the same values. */
export const SETTINGS = {
  // The user's background notes, which an answer may draw on.
  "answer.notes": { schema: z.string().max(4_000), default: "", window: true },
  // Whether a line that the check of its claim finds against is taken off the screen, and a line that cites only excerpts
  // found by meaning waits for that check. It decides what a second model's opinion may remove, so no window may change it.
  "answer.withdraw": { schema: z.boolean(), default: false, window: false },
  // The provider a meeting's audio goes to; null is whichever has a key, AssemblyAI before Deepgram.
  "stt.provider": { schema: STT_PROVIDER_NAME_SCHEMA.nullable(), default: null, window: true },
  // An address to use in place of a provider's own, for a proxy or a test server. It decides where audio is sent,
  // so no window may change it.
  "stt.endpoints": {
    schema: z.strictObject({ assemblyai: STT_ENDPOINT_SCHEMA.optional(), deepgram: STT_ENDPOINT_SCHEMA.optional() }),
    default: {},
    window: false
  },
  // Whether a meeting's speech-to-text provider is sent names to listen for: the user's own terms, and the names of the
  // people, projects and repositories and the issue prefixes of the connected sources.
  "stt.keyterms": { schema: z.boolean(), default: false, window: true },
  // The user's own names and words for the speech-to-text provider, the first to be sent while key terms are on.
  "stt.ownTerms": { schema: KEYTERMS_SCHEMA, default: [], window: true },
  // Names and words the speech-to-text provider is never sent, alone or as part of a longer term.
  "stt.blockedTerms": { schema: KEYTERMS_SCHEMA, default: [], window: true },
  // Whether a brief of who and what a meeting is about is made from the user's Google calendar. While this or meeting.cue is
  // on, the calendar is read every five minutes; while both are off, it is not read and no calendar row is kept.
  "meeting.brief": { schema: z.boolean(), default: false, window: true },
  // Whether the toolbar marks a calendar event from one minute before it to ten minutes after; it asks for the calendar as
  // meeting.brief does.
  "meeting.cue": { schema: z.boolean(), default: false, window: true },
  // The provider, model and effort that serve each role a language model has.
  "models.roles": {
    schema: z.strictObject({
      "answer.fast": ROLE_MODEL_SCHEMA,
      "answer.deep": ROLE_MODEL_SCHEMA,
      classify: ROLE_MODEL_SCHEMA,
      extract: ROLE_MODEL_SCHEMA
    }),
    default: { "answer.fast": null, "answer.deep": null, classify: null, extract: null },
    window: true
  },
  // The model that turns text into vectors and the length of each vector, or null for the core's own choice.
  "models.embedding": {
    schema: z.strictObject({ provider: MODEL_PROVIDER_SCHEMA, model: MODEL_NAME_SCHEMA, dimensions: z.int().min(1).max(4_096) }).nullable(),
    default: null,
    window: true
  },
  // Where a provider's requests go in place of its own address, for a proxy or a test server. It decides where prompts
  // are sent, so no window may change it.
  "models.endpoints": {
    schema: z.strictObject({ openai: ENDPOINT_SCHEMA.optional(), anthropic: ENDPOINT_SCHEMA.optional() }),
    default: {},
    window: false
  },
  // An address on this Mac where a source's requests go in place of its own, for a stand-in server in development. It
  // decides where a source's credential is sent, so no window may change it.
  "sources.endpoints": {
    schema: z.partialRecord(SOURCE_NAME_SCHEMA, LOCAL_ENDPOINT_SCHEMA),
    default: {},
    window: false
  },
  // Whether the core keeps a copy of the code of the repositories its GitHub accounts read, and searches it when a question is about how the
  // team's software works. While it is off, no code is read and no copy is kept.
  "sources.code": { schema: z.boolean(), default: false, window: true },
  // Whether the core watches the other side in a meeting for questions its records could answer, "off" until the user turns it on. With
  // "chips" the classify model judges each line the rules take for one, and an ask's answer is hidden until its chip or Answer shows it.
  "meeting.suggestions": { schema: z.enum(["off", "chips"]), default: "off", window: true },
  // What work Kuroko starts by itself may cost in any 24 hours, in US dollars, a deeper search after an asked answer among it. The
  // answers and searches the user asked for and speech-to-text never count. It decides what is sent unasked, so no window may change it.
  "cost.dailyCapUsd": { schema: z.number().min(0).max(1_000), default: 5, window: false },
  // A folder named by its whole path, in which the core keeps a folder of its own with a second copy of each backup, pruned as
  // it prunes its own. It decides where a copy of everything the core keeps is written, so no window may change it.
  "backups.secondFolder": {
    schema: z
      .string()
      .min(2)
      .max(1_000)
      .refine((folder) => folder.startsWith("/") && !folder.includes("\0"))
      .nullable(),
    default: null,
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
