import type { SecretName, Settings } from "@kuroko/protocol"
import { t } from "@shared/i18n"
import { shortcutLabel, type Pressed } from "@shared/shortcuts"
import {
  DEFAULT_SHORTCUTS,
  type LoginItemState,
  type Microphone,
  type MicrophoneAccess,
  type MicrophonesReply,
  type ShortcutAction,
  type Shortcuts
} from "@shared/types"

/** The label of the switch that asks macOS to leave Kuroko's windows out of screen captures. */
export const CAPTURE_HIDING_SWITCH = t("Ask macOS to leave Kuroko out of screen captures")

/** What that switch does while on or off: an app that captures with ScreenCaptureKit still sees the windows, so nothing is promised. */
export function captureHidingInWords(on: boolean): string {
  return on
    ? t(
        "On: Kuroko asks macOS to leave its windows out of screenshots, screen recordings and screen sharing. An app that captures the screen with Apple's ScreenCaptureKit still captures them, and Kuroko can't tell which apps do: don't count on the others in a call not seeing Kuroko."
      )
    : t("Off: Kuroko's windows show in screenshots, screen recordings and screen sharing like any other window.")
}

/** The label of the switch that asks macOS to start Kuroko at login. */
export const LOGIN_SWITCH = t("Start Kuroko when you log in")

/** What macOS says of Kuroko's login item, with where in System Settings to go when it waits for the user or lost the item. */
export function loginItemInWords(state: LoginItemState): string {
  switch (state) {
    case "enabled":
      return t("macOS starts Kuroko when you log in.")
    case "not-registered":
      return t("Kuroko does not start at login.")
    case "requires-approval":
      return t(
        "macOS waits for you to allow it: open System Settings, then General, then Login Items & Extensions, and switch Kuroko on there."
      )
    case "not-found":
      return t(
        "macOS could not find Kuroko's login item, so Kuroko does not start at login. Check Login Items & Extensions in System Settings."
      )
    case "not-packaged":
      return t("Only the installed Kuroko can start at login. This copy runs from its source folder.")
  }
}

/**
 * The switch as macOS's answer sets it, never as it was last flipped: on while macOS starts Kuroko or waits for the user to
 * allow it, and flipped in the installed app alone.
 */
export function loginSwitch(state: LoginItemState): { on: boolean; enabled: boolean } {
  return { on: state === "enabled" || state === "requires-approval", enabled: state !== "not-packaged" }
}

// What a meeting opens when no microphone was picked: the policy of the capture page's microphoneFor.
const DEFAULT_MICROPHONE = t(
  "Default: the Mac's input, or its built-in microphone, where the Mac has one, when the input is a Bluetooth headset's"
)

/**
 * What the microphone row offers: Default, each microphone listed, by its name, and the one picked earlier where the list
 * leaves it out, which is said not to be connected only where the list could name every microphone.
 */
export function microphoneChoices(reply: MicrophonesReply | null, saved: string): Array<{ id: string; label: string }> {
  const listed = reply?.ok ? reply.microphones : []
  const choices = [
    { id: "", label: DEFAULT_MICROPHONE },
    ...listed.map((microphone) => ({ id: microphone.id, label: microphoneLabel(microphone) }))
  ]
  if (saved === "" || listed.some(({ id }) => id === saved)) return choices
  // No list yet, a failed one or one without names says nothing of whether the microphone is connected.
  const whole = reply !== null && reply.ok && !reply.namesHidden
  const label = whole ? t("The microphone picked earlier, not connected now") : t("The microphone picked earlier")
  return [...choices, { id: saved, label }]
}

/** A microphone listed, by its name, marked when it is a Bluetooth headset's or the Mac's input now. */
function microphoneLabel({ name, transport, isDefault }: Microphone): string {
  if (transport !== "bluetooth") return isDefault ? t("{name} (the Mac's input)", { name }) : name
  return isDefault ? t("{name} (Bluetooth, the Mac's input)", { name }) : t("{name} (Bluetooth)", { name })
}

/** What to say of whether macOS lets Kuroko use the microphone: nothing while it does, or while nothing is known of it. */
export function microphoneAccessInWords(access: MicrophoneAccess): string | null {
  switch (access) {
    case "not-determined":
      return t("macOS has not been asked yet whether Kuroko may use the microphone.")
    case "denied":
      return t(
        "macOS does not let Kuroko use the microphone. Allow Kuroko in System Settings → Privacy & Security → Microphone, then list again."
      )
    case "restricted":
      return t("This Mac's settings do not let Kuroko use a microphone.")
    case "granted":
    case "unknown":
      return null
  }
}

/**
 * What a Bluetooth headset's microphone does to what the user hears, said while the microphone picked is one a list holds;
 * null for Default, which opens the built-in microphone in its place where the Mac has one.
 */
export function bluetoothNoteInWords(saved: string, reply: MicrophonesReply | null): string | null {
  const picked = reply?.ok ? reply.microphones.find(({ id }) => id === saved) : undefined
  return picked?.transport === "bluetooth"
    ? t("While Kuroko listens on a Bluetooth headset's microphone, macOS drops what you hear, the call included, to phone quality.")
    : null
}

/** What to say of the list of microphones: that it is being read, that it could not be, or why it offers none; null otherwise. */
export function microphoneListInWords(reply: MicrophonesReply | null): string | null {
  if (reply === null) return t("Listing the microphones…")
  if (!reply.ok) return t("Kuroko couldn't read the list of microphones. Try again.")
  if (reply.namesHidden) return t("Kuroko could not read the names of this Mac's microphones, so only Default can be chosen.")
  return reply.microphones.length === 0 ? t("No microphone is connected to this Mac.") : null
}

/** A speech-to-text provider, as the setting names it. */
type SttProviderName = NonNullable<Settings["stt.provider"]>

/** What the speech-to-text row offers: a provider, or Automatic, which leaves it to the keys that are saved. */
export type SttChoice = SttProviderName | "automatic"

// A line for each provider the protocol's setting takes, which the compiler asks for, in the order the core looks for a key
// under Automatic: a window takes no list from the protocol's code.
const STT_PROVIDERS: Record<SttProviderName, { name: string; key: SecretName }> = {
  assemblyai: { name: t("AssemblyAI"), key: "assemblyai.apiKey" },
  deepgram: { name: t("Deepgram"), key: "deepgram.apiKey" }
}

function isSttProviderName(name: string): name is SttProviderName {
  return Object.hasOwn(STT_PROVIDERS, name)
}

const AUTOMATIC_ORDER: SttProviderName[] = Object.keys(STT_PROVIDERS).filter(isSttProviderName)

/** The choices of the speech-to-text row: Automatic, then each provider in the order Automatic looks for a key. */
export const STT_CHOICES: SttChoice[] = ["automatic", ...AUTOMATIC_ORDER]

/** The choice the setting comes to: Automatic while it names no provider. */
export function sttChoiceOf(stored: Settings["stt.provider"]): SttChoice {
  return stored ?? "automatic"
}

/** The setting a choice comes to: Automatic names no provider. */
export function sttSettingOf(choice: SttChoice): Settings["stt.provider"] {
  return choice === "automatic" ? null : choice
}

/**
 * A choice as the row offers it: a provider with whether its key is saved, or its name alone while the keys are not known.
 * Automatic's names the providers in the order the core looks for a key, so another provider changes it.
 */
export function sttChoiceLabel(choice: SttChoice, held: ReadonlySet<SecretName> | null): string {
  if (choice === "automatic") return t("Automatic: AssemblyAI if its key is saved, else Deepgram")
  const { name, key } = STT_PROVIDERS[choice]
  if (held === null) return name
  return held.has(key) ? t("{provider}: key saved", { provider: name }) : t("{provider}: no key saved", { provider: name })
}

/**
 * What to know of a choice: the provider a meeting listens with, or where its audio goes when the settings give that provider
 * an address in place of its own, or that a meeting can't listen for want of a key; then when a change counts.
 */
export function sttNoteInWords(choice: SttChoice, held: ReadonlySet<SecretName> | null, endpoints: Settings["stt.endpoints"]): string[] {
  const counts = t("A change counts from the next meeting, or when a paused one resumes. Audio never goes to another provider by itself.")
  // Until the core says which keys it holds, nothing is said of whether a meeting can listen.
  if (held === null) return [counts]
  // As the core chooses: the provider chosen and no other, or under Automatic the first that has a key.
  const candidates = choice === "automatic" ? AUTOMATIC_ORDER : [choice]
  const listening = candidates.find((provider) => held.has(STT_PROVIDERS[provider].key))
  return [listening === undefined ? noSttKeyInWords(choice) : listensWithInWords(listening, endpoints), counts]
}

function noSttKeyInWords(choice: SttChoice): string {
  if (choice === "automatic") return t("No speech-to-text key is saved, so a meeting can't listen. Add one under Keys.")
  return t("No {provider} key is saved, so a meeting can't listen. Add one under Keys, or choose Automatic.", {
    provider: STT_PROVIDERS[choice].name
  })
}

function listensWithInWords(provider: SttProviderName, endpoints: Settings["stt.endpoints"]): string {
  const words = { provider: STT_PROVIDERS[provider].name }
  return endpoints[provider] === undefined
    ? t("A meeting listens with {provider}.", words)
    : t("A meeting's audio goes to the address set for {provider} in Kuroko's settings, not to {provider}'s own.", words)
}

// What each action does, as its row names it: the compiler asks for a line for each action.
const SHORTCUT_LABELS: Record<ShortcutAction, string> = {
  showToolbar: t("Bring back the toolbar"),
  toggleAll: t("Hide or show Kuroko"),
  listen: t("Listen, pause or resume"),
  chat: t("Type a question"),
  screenshot: t("Ask about the screen"),
  moveLeft: t("Move the toolbar left"),
  moveRight: t("Move the toolbar right"),
  moveUp: t("Move the toolbar up"),
  moveDown: t("Move the toolbar down")
}

function isShortcutAction(name: string): name is ShortcutAction {
  return Object.hasOwn(SHORTCUT_LABELS, name)
}

/** The rows of the global shortcuts, in the order the settings hold them: each action, by what it does. */
export const SHORTCUT_ROWS: Array<{ action: ShortcutAction; label: string }> = Object.keys(DEFAULT_SHORTCUTS)
  .filter(isShortcutAction)
  .map((action) => ({ action, label: SHORTCUT_LABELS[action] }))

/**
 * What to know of an action's shortcut: null but for asking about the screen, which sends a picture of it to the model that
 * answers, at each press of its keys in any app once it has some.
 */
export function shortcutNoteInWords(action: ShortcutAction, keys: string): string | null {
  if (action !== "screenshot") return null
  return keys === ""
    ? t("It sends a picture of your screen to the model that answers.")
    : t("Each press of {keys}, in any app, sends a picture of your screen to the model that answers.", { keys: shortcutLabel(keys) })
}

/** Why the keys pressed were not taken: the recorder refused them, or another action already has them. */
export type ShortcutProblem = Extract<Pressed, { refused: string }> | { refused: "taken"; by: ShortcutAction; keys: string }

/** What to say of keys the recorder did not take: what to hold with the key, that the key is not one, or what has them. */
export function shortcutProblemInWords(problem: ShortcutProblem): string {
  switch (problem.refused) {
    case "no_modifier":
      return t("Hold ⌃ or ⌥ with the key.")
    case "no_control_or_option":
      return t(
        "Hold ⌃ or ⌥ as well: a shortcut takes its keys away from every app while Kuroko runs, and ⌘ with a key is how other apps copy, save and quit."
      )
    case "unknown_key":
      return t("Kuroko can't use that key in a shortcut.")
    case "taken":
      return t("{keys} is already the shortcut for {action}.", { keys: shortcutLabel(problem.keys), action: SHORTCUT_LABELS[problem.by] })
  }
}

/** The other action whose shortcut these keys already are, or null where none's is. */
export function takenBy(shortcuts: Shortcuts, action: ShortcutAction, keys: string): ShortcutAction | null {
  // An action without a shortcut holds "", which is no keys at all.
  if (keys === "") return null
  return SHORTCUT_ROWS.find((row) => row.action !== action && shortcuts[row.action] === keys)?.action ?? null
}
