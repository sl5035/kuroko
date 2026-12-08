import type { MethodResult, SecretName } from "@kuroko/protocol"
import { t } from "@shared/i18n"

/** What a key is for, which is how the settings window groups the keys. */
type KeyPurpose = "answers" | "speech"

/** One key a user can save: the name the core knows it by, whose it is, and what its provider does with what it is sent. */
export interface KeyKind {
  name: SecretName
  provider: string
  /** What to switch on at the provider so that it neither keeps nor trains on what Kuroko sends it, or why nothing has to be. */
  data: string
}

/** The keys of one purpose, in the order the settings window lists them. */
export interface KeyGroup {
  purpose: KeyPurpose
  label: string
  about: string
  kinds: KeyKind[]
}

// The purposes in the order the settings window lists them.
const PURPOSES: Record<KeyPurpose, Pick<KeyGroup, "label" | "about">> = {
  answers: {
    label: t("Answers"),
    about: t(
      "Kuroko needs one of these keys to answer, except a plain question about one issue, which it answers from the record. Search by meaning needs OpenAI's."
    )
  },
  speech: { label: t("Speech-to-text"), about: t("Kuroko needs one of these keys to listen to a meeting.") }
}

// A line for each name the protocol has, which the compiler asks for: a window takes no list from the protocol's code.
const WORDS: Record<SecretName, Omit<KeyKind, "name"> & { purpose: KeyPurpose }> = {
  "openai.apiKey": {
    purpose: "answers",
    provider: t("OpenAI"),
    data: t("Nothing to switch on: OpenAI does not train on what its API is sent unless you opt in.")
  },
  "anthropic.apiKey": {
    purpose: "answers",
    provider: t("Anthropic"),
    data: t("Nothing to switch on: Anthropic does not train on what its API is sent without your permission.")
  },
  "assemblyai.apiKey": {
    purpose: "speech",
    provider: t("AssemblyAI"),
    data: t("Opt out of model training in your AssemblyAI account, which a paid account can do. Streaming audio is then not kept.")
  },
  "deepgram.apiKey": {
    purpose: "speech",
    provider: t("Deepgram"),
    data: t("Nothing to switch on: Kuroko asks Deepgram with every request not to keep the audio or train on it.")
  }
}

function isSecretName(name: string): name is SecretName {
  return Object.hasOwn(WORDS, name)
}

function isKeyPurpose(purpose: string): purpose is KeyPurpose {
  return Object.hasOwn(PURPOSES, purpose)
}

function kindsFor(purpose: KeyPurpose): KeyKind[] {
  return Object.keys(WORDS)
    .filter(isSecretName)
    .filter((name) => WORDS[name].purpose === purpose)
    .map((name) => ({ name, provider: WORDS[name].provider, data: WORDS[name].data }))
}

/** The keys a user can save, grouped by what each is for: the keys of the models that answer, then those of speech-to-text. */
export const KEY_GROUPS: KeyGroup[] = Object.keys(PURPOSES)
  .filter(isKeyPurpose)
  .map((purpose) => ({ purpose, ...PURPOSES[purpose], kinds: kindsFor(purpose) }))

/** The names the core says it holds a key under, or null while it has not said. */
export function heldKeys(status: MethodResult<"secrets.status"> | null): ReadonlySet<SecretName> | null {
  return status && new Set(status.secrets.filter(({ set }) => set).map(({ name }) => name))
}

/** Whether the core holds a key for a purpose: any one of its group; null while the core has not said which it holds. */
export function holdsKeyFor(purpose: KeyPurpose, held: ReadonlySet<SecretName> | null): boolean | null {
  return held && KEY_GROUPS.some((group) => group.purpose === purpose && group.kinds.some(({ name }) => held.has(name)))
}

/** A key as it was typed or pasted, without the blanks and line breaks a paste brings around it. */
export function typedKey(text: string): string {
  return text.trim()
}
