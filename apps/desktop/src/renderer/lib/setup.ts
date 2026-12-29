import type { DoctorCheck, SecretName, SourceName } from "@kuroko/protocol"
import type { CaptureSource } from "@shared/capture"
import { t } from "@shared/i18n"
import { SETUP_STEPS, type SetupFacts, type SetupLink, type SetupStep, type SoundCheckState } from "@shared/setup"
import type { ShortcutAction, Shortcuts } from "@shared/types"
import { counted } from "./diagnostics"
import { checkInWords } from "./doctor"
import { SHORTCUT_ROWS, takenBy } from "./general"
import { holdsKeyFor } from "./keys"
import {
  accountIsWell,
  accountStateInWords,
  credentialInWords,
  isFolderSource,
  offeredSources,
  percentDone,
  sourceKind,
  timeLeftInWords,
  type Source
} from "./sources"

/** The steps the guide counts, in their order: the welcome stands before them. */
export const COUNTED_STEPS: readonly SetupStep[] = SETUP_STEPS.filter((step) => step !== "welcome")

// A line for each step, which the compiler asks for.
const STEP_NAMES: Record<SetupStep, string> = {
  welcome: t("Welcome"),
  keys: t("Keys"),
  sound: t("Listening"),
  sources: t("Sources"),
  shortcuts: t("Shortcuts"),
  ready: t("Ready")
}

/** A step's name, as the strip of steps and the list of the last step show it. */
export function stepName(step: SetupStep): string {
  return STEP_NAMES[step]
}

/** The step that follows one, which for the last is itself. */
export function stepAfter(step: SetupStep): SetupStep {
  return SETUP_STEPS[Math.min(SETUP_STEPS.indexOf(step) + 1, SETUP_STEPS.length - 1)]
}

/** The step before one, which for the first is itself. */
export function stepBefore(step: SetupStep): SetupStep {
  return SETUP_STEPS[Math.max(SETUP_STEPS.indexOf(step) - 1, 0)]
}

/** The step the guide opens on: how things stand once it was finished, else its welcome; null while the shell has not said which. */
export function setupOpensOn(finished: boolean | null): SetupStep | null {
  if (finished === null) return null
  return finished ? "ready" : "welcome"
}

/** Whether Kuroko neither listens nor answers until the step is done. The others can wait. */
export function stepNeeded(step: SetupStep): boolean {
  return step === "keys" || step === "sound"
}

/** What the guide knows of how far the set-up is: what the core and the shell say, each null until it has said. */
export interface SetupProgress {
  /** The names the core holds a key under. */
  held: ReadonlySet<SecretName> | null
  /** What the shell knows of this Mac. */
  facts: SetupFacts | null
  /** Where the sound check stands. */
  sound: SoundCheckState | null
  /** The accounts of sources the core lists. */
  sources: readonly Source[] | null
  /** Each action's keys. */
  shortcuts: Shortcuts | null
  /** The moment this was gathered, by which the day a credential stops working is read. */
  now: Date
}

/** Whether something is wrong with an account that the user can put right: its reading fails, or its check found something. */
function needsAttention(account: Source, now: Date): boolean {
  return account.status === "error" || credentialInWords(account, now)?.wrong === true
}

/** How many accounts are connected with nothing wrong, as Settings marks one: set up, asked to be read, and its credential not refused. */
function connectedWell(accounts: readonly Source[], now: Date): number {
  return accounts.filter((account) => accountIsWell(account, now)).length
}

/** Whether this run's check found the microphone wanting: it could not be opened, or sent only silence. */
function microphoneAmiss(sound: SoundCheckState | null): boolean {
  const microphone = sound?.microphone
  return microphone !== undefined && !microphone.heard && (microphone.stage === "failed" || microphone.silent)
}

/** Whether this Mac's audio was heard: by the sound check, or by any capture since the app started. */
function systemAudioHeard({ facts, sound }: Pick<SetupProgress, "facts" | "sound">): boolean {
  return sound?.system.heard === true || facts?.systemAudio === "heard"
}

/** How many actions have a shortcut. */
function shortcutsSet(shortcuts: Shortcuts): number {
  return SHORTCUT_ROWS.filter(({ action }) => shortcuts[action] !== "").length
}

/**
 * Whether a step is done, as far as the core and the shell say; null while what would say has not answered. The welcome is
 * done by being read, and the last step once the guide was finished.
 */
export function stepDone(step: SetupStep, progress: SetupProgress): boolean | null {
  const { held, facts, sound, sources, shortcuts, now } = progress
  switch (step) {
    case "welcome":
      return true
    case "keys": {
      const answers = holdsKeyFor("answers", held)
      const speech = holdsKeyFor("speech", held)
      return answers === null || speech === null ? null : answers && speech
    }
    case "sound":
      return facts === null ? null : facts.microphone === "granted" && !microphoneAmiss(sound) && systemAudioHeard(progress)
    case "sources":
      return sources === null ? null : connectedWell(sources, now) > 0
    case "shortcuts":
      return shortcuts === null ? null : shortcutsSet(shortcuts) > 0
    case "ready":
      return facts === null ? null : facts.finished
  }
}

// What the welcome says each step is for: a line for each, which the compiler asks for, and none for the two that do nothing.
const STEP_ABOUT: Record<SetupStep, string | null> = {
  welcome: null,
  keys: t("Add your own keys: one for a model that answers, and one for speech-to-text."),
  sound: t("Let Kuroko hear your microphone and what this Mac plays, and check that it does."),
  sources: t("Connect what your team writes and tracks, so that answers can cite it."),
  shortcuts: t("Choose keys that reach Kuroko from any app."),
  ready: null
}

/** What a step is for, in a sentence; null for the welcome and the last step, which set nothing up. */
export function stepAbout(step: SetupStep): string | null {
  return STEP_ABOUT[step]
}

/** How a line of the guide is marked: something that is well, something wrong the user can put right, or neither. */
export type GuideMark = "well" | "wrong" | "none"

/** How something stands, in a sentence, and how the line that says so is marked. */
export interface Standing {
  words: string
  mark: GuideMark
}

const KEY_NAMES: Record<"answers" | "speech", string> = { answers: t("a model that answers"), speech: t("speech-to-text") }

/**
 * What the last step says of an earlier one; null while what would say has not answered. A step Kuroko needs is marked wrong
 * while it is not done, and one that can wait is not.
 */
export function stepStanding(step: SetupStep, progress: SetupProgress): Standing | null {
  const { held, facts, sound, sources, shortcuts, now } = progress
  switch (step) {
    case "keys": {
      const answers = holdsKeyFor("answers", held)
      const speech = holdsKeyFor("speech", held)
      if (answers === null || speech === null) return null
      if (answers && speech) return { words: t("A model that answers and speech-to-text each have a key."), mark: "well" }
      if (answers)
        return {
          words: t("No key for {purpose} is saved, so Kuroko can't listen to a meeting.", { purpose: KEY_NAMES.speech }),
          mark: "wrong"
        }
      // Without a model's key a plain question about one issue is still answered, from the tracker's record.
      if (speech)
        return {
          words: t("No key for {purpose} is saved, so Kuroko answers only a plain question about one issue, from the record.", {
            purpose: KEY_NAMES.answers
          }),
          mark: "wrong"
        }
      return {
        words: t(
          "No key is saved yet, so Kuroko can't listen to a meeting, and answers only a plain question about one issue, from the record."
        ),
        mark: "wrong"
      }
    }
    case "sound":
      if (facts === null) return null
      if (facts.microphone !== "granted") return { words: t("macOS has not allowed Kuroko the microphone yet."), mark: "wrong" }
      // What the check found of the microphone itself, in the words of its own row.
      if (microphoneAmiss(sound)) return { words: microphoneInWords(progress).words, mark: "wrong" }
      if (systemAudioHeard(progress)) return { words: t("The microphone is allowed, and this Mac's audio was heard."), mark: "well" }
      // macOS does not say whether it lets Kuroko record this Mac's audio: only a check or a meeting since the start can.
      return facts.systemAudio === "never"
        ? { words: t("The microphone is allowed. This Mac's audio has not been checked since Kuroko started."), mark: "none" }
        : { words: t("The microphone is allowed, but the last check heard nothing of this Mac's audio."), mark: "wrong" }
    case "sources": {
      if (sources === null) return null
      const amiss = sources.filter((account) => account.managed && needsAttention(account, now)).length
      if (amiss > 0) {
        const words =
          amiss === 1
            ? t("1 source needs attention: its row under Sources says why.")
            : t("{count} sources need attention: their rows under Sources say why.", { count: counted(amiss) })
        return { words, mark: "wrong" }
      }
      const well = connectedWell(sources, now)
      if (well > 0) {
        return {
          words: well === 1 ? t("1 source is connected.") : t("{count} sources are connected.", { count: counted(well) }),
          mark: "well"
        }
      }
      // An account that is not set up yet, is still being checked or was paused is read no more than none.
      return sources.some(({ managed }) => managed)
        ? { words: t("A source is added, but none is read right now: its row under Sources says what is left to do."), mark: "none" }
        : { words: t("No source is connected yet: Kuroko can cite only the meetings you keep."), mark: "none" }
    }
    case "shortcuts": {
      if (shortcuts === null) return null
      const set = shortcutsSet(shortcuts)
      if (set === 0)
        return { words: t("No shortcut is set: Kuroko is reached from its toolbar and its menu in the menu bar."), mark: "none" }
      return { words: set === 1 ? t("1 shortcut is set.") : t("{count} shortcuts are set.", { count: counted(set) }), mark: "well" }
    }
    case "welcome":
    case "ready":
      return null
  }
}

/** The steps that set something up, in their order. */
export const WORKING_STEPS: readonly SetupStep[] = COUNTED_STEPS.filter((step) => step !== "ready")

/**
 * Where the welcome goes on to once some of the set-up is done: the first step that is not, or the last when every one is.
 * Null while none is done, or nothing has said yet: the guide then starts at its first step.
 */
export function stepToResume(progress: SetupProgress): SetupStep | null {
  if (!WORKING_STEPS.some((step) => stepDone(step, progress) === true)) return null
  return WORKING_STEPS.find((step) => stepDone(step, progress) !== true) ?? "ready"
}

/**
 * How the last step is headed: ready once both steps Kuroko needs are done, almost while one of them is known to lack
 * something, and neither while one is not known yet or was not checked since Kuroko started.
 */
export type Readiness = "ready" | "almost" | "unknown"

export function readiness(progress: SetupProgress): Readiness {
  const needed = WORKING_STEPS.filter(stepNeeded)
  if (needed.every((step) => stepDone(step, progress) === true)) return "ready"
  return needed.some((step) => stepStanding(step, progress)?.mark === "wrong") ? "almost" : "unknown"
}

/** What the last step says of Kuroko's windows in a screen capture, by the switch in Settings: nothing is promised either way. */
export function captureInWords(hiding: boolean): string {
  return hiding
    ? t(
        "Kuroko asks macOS to leave its windows out of screen sharing and recordings. That is best-effort, and never a promise that nobody sees them."
      )
    : t(
        "Kuroko's windows show in screen sharing and recordings like any other window: the switch that asks macOS to leave them out is off in Settings, under General."
      )
}

/** A page outside the app that a button of the guide opens, with what the button says. */
export interface GuideLink {
  link: SetupLink
  label: string
}

/** How a key is made at its provider: where, in a sentence, and the page that opens for it. */
export interface KeyGuide {
  words: string
  open: GuideLink
}

// A line for each name the protocol has, which the compiler asks for. The words follow each provider's own page.
const KEY_GUIDES: Record<SecretName, KeyGuide> = {
  "openai.apiKey": {
    words: t("On OpenAI's API keys page, create a new secret key and copy it."),
    open: { link: "openai-keys", label: t("Open OpenAI") }
  },
  "anthropic.apiKey": {
    words: t("On the API keys page of the Claude Console, create a key and copy it."),
    open: { link: "anthropic-keys", label: t("Open Anthropic") }
  },
  "assemblyai.apiKey": {
    words: t("In AssemblyAI's dashboard, open Workspace, then Manage, then API Keys, and create a key."),
    open: { link: "assemblyai-keys", label: t("Open AssemblyAI") }
  },
  "deepgram.apiKey": {
    words: t("In Deepgram's console, open Settings, then API Keys, and create a new API key."),
    open: { link: "deepgram-keys", label: t("Open Deepgram") }
  }
}

/** How the key of a name is made at its provider. */
export function keyGuide(name: SecretName): KeyGuide {
  return KEY_GUIDES[name]
}

/** The key each purpose's row starts on: OpenAI's also serves search by meaning, and Deepgram has nothing to switch on first. */
export const FIRST_KEYS: readonly SecretName[] = ["openai.apiKey", "deepgram.apiKey"]

/** What the core's checks say of the saved keys, a line for each provider whose key was tried. */
export function keyChecksInWords(checks: readonly DoctorCheck[]): Array<{ id: string; status: DoctorCheck["status"]; sentence: string }> {
  return checks
    .filter(({ id }) => id.startsWith("key."))
    .map((check) => ({ id: check.id, status: check.status, sentence: checkInWords(check, new Map()).sentence }))
}

/** What the guide says of the microphone or of this Mac's audio: how it stands, and the pane that changes it. */
export interface SoundWords extends Standing {
  /** The pane of System Settings where macOS is told otherwise, for a source macOS refused. */
  settings: SetupLink | null
}

const MICROPHONE_REFUSED: SoundWords = {
  words: t(
    "macOS does not let Kuroko use the microphone. Allow Kuroko in System Settings → Privacy & Security → Microphone, then check again."
  ),
  mark: "wrong",
  settings: "microphone-settings"
}
const SYSTEM_AUDIO_REFUSED: SoundWords = {
  words: t(
    "macOS does not let Kuroko record this Mac's audio. Allow Kuroko in System Settings → Privacy & Security → Screen & System Audio Recording, then check again."
  ),
  mark: "wrong",
  settings: "audio-settings"
}
const SYSTEM_AUDIO_NOT_OPENED: SoundWords = {
  words: t(
    "This Mac's audio could not be opened. It needs macOS 13 or newer, and Kuroko allowed in System Settings → Privacy & Security → Screen & System Audio Recording. Check again once it is."
  ),
  mark: "wrong",
  settings: "audio-settings"
}
// Silence is also what macOS gives an app it has not allowed, and it says so nowhere: the words name both causes.
const SYSTEM_AUDIO_SILENT_NOW: SoundWords = {
  words: t(
    "Kuroko hears only silence from this Mac's audio so far. Play any sound. If one is playing already, macOS may not let Kuroko record it: allow Kuroko in System Settings → Privacy & Security → Screen & System Audio Recording."
  ),
  mark: "wrong",
  settings: "audio-settings"
}
const SYSTEM_AUDIO_SILENT: SoundWords = {
  words: t(
    "Kuroko heard only silence from this Mac's audio. If a sound was playing, macOS may not let Kuroko record it: allow Kuroko in System Settings → Privacy & Security → Screen & System Audio Recording, then check again. If it still hears nothing, quit Kuroko and open it again."
  ),
  mark: "wrong",
  settings: "audio-settings"
}

/** What the step that asks for the microphone says: what macOS says of Kuroko's use of it. */
export function microphoneAccessWords(access: SetupFacts["microphone"] | null): SoundWords {
  switch (access) {
    case "granted":
      return { words: t("macOS lets Kuroko use the microphone."), mark: "well", settings: null }
    case "denied":
      return MICROPHONE_REFUSED
    case "restricted":
      return { words: t("This Mac's settings do not let Kuroko use a microphone."), mark: "wrong", settings: null }
    case "not-determined":
      return {
        words: t("macOS asks once whether Kuroko may use the microphone. Press Allow the microphone, then Allow."),
        mark: "none",
        settings: null
      }
    default:
      return {
        words: t("Kuroko could not read what macOS says of the microphone. The check below asks for it."),
        mark: "none",
        settings: null
      }
  }
}

function microphoneInWords({ facts, sound }: Pick<SetupProgress, "facts" | "sound">): SoundWords {
  const check = sound?.microphone
  if (check?.heard) return { words: t("Kuroko hears your microphone."), mark: "well", settings: null }
  if (check?.stage === "opening") {
    return { words: t("Opening the microphone… If macOS asks whether Kuroko may use it, allow it."), mark: "none", settings: null }
  }
  if (check?.silent) {
    return {
      words: t(
        "Kuroko hears only silence from the microphone. Check that it is not muted, or choose another microphone in Settings, under General."
      ),
      mark: "wrong",
      settings: null
    }
  }
  if (check?.stage === "open") return { words: t("The microphone is open. Say something."), mark: "none", settings: null }
  // What to do about a refusal is said once, by the step that asks for the microphone: the check's own line only names it.
  const refused: SoundWords = {
    words: t("macOS does not let Kuroko use the microphone, so the check can't hear it."),
    mark: "wrong",
    settings: null
  }
  if (check?.stage === "failed") {
    if (check.failure === "denied") return refused
    const words =
      check.failure === "not_found"
        ? t("The microphone picked in Settings was not found. Choose another under Settings, General, then check again.")
        : t("The microphone could not be opened. Check that it is connected, then check again.")
    return { words, mark: "wrong", settings: null }
  }
  if (facts?.microphone === "denied" || facts?.microphone === "restricted") return refused
  return { words: t("Start the check, then say something."), mark: "none", settings: null }
}

function systemAudioInWords({ facts, sound }: Pick<SetupProgress, "facts" | "sound">): SoundWords {
  const check = sound?.system
  if (check?.heard) return { words: t("Kuroko hears this Mac's audio."), mark: "well", settings: null }
  if (check?.stage === "opening") {
    return { words: t("Opening this Mac's audio… If macOS asks whether Kuroko may record it, allow it."), mark: "none", settings: null }
  }
  if (check?.stage === "open") {
    if (check.silent) return SYSTEM_AUDIO_SILENT_NOW
    return { words: t("This Mac's audio is open. Play any sound, such as a video in your browser."), mark: "none", settings: null }
  }
  if (check?.stage === "failed") return check.failure === "denied" ? SYSTEM_AUDIO_REFUSED : SYSTEM_AUDIO_NOT_OPENED
  if (facts?.systemAudio === "heard")
    return { words: t("Kuroko has heard this Mac's audio since it started."), mark: "well", settings: null }
  if (facts?.systemAudio === "refused") return SYSTEM_AUDIO_REFUSED
  if (facts?.systemAudio === "failed") return SYSTEM_AUDIO_NOT_OPENED
  if (check?.silent || facts?.systemAudio === "silent") return SYSTEM_AUDIO_SILENT
  return {
    words: t(
      "Start the check, then play any sound, such as a video in your browser. The first time, macOS asks whether Kuroko may record this Mac's audio."
    ),
    mark: "none",
    settings: null
  }
}

/** What the sound check's row of a source says. */
export function soundInWords(source: CaptureSource, progress: Pick<SetupProgress, "facts" | "sound">): SoundWords {
  return source === "microphone" ? microphoneInWords(progress) : systemAudioInWords(progress)
}

/** Whether the card of the screen offers to have macOS ask: wherever macOS has not said yes, and this Mac's settings leave it to the user. */
export function screenCanBeAsked(access: SetupFacts["screen"] | null): boolean {
  return access !== null && access !== "granted" && access !== "restricted"
}

/**
 * What the card of the screen says. Of the screen macOS answers an app only yes or no: its no is as much a Mac that was never
 * asked as one that refused, or one that allowed it since Kuroko started. So nothing here says that it was refused, and once
 * macOS was asked from the card (`asked`), the words are what to do whichever of those it was.
 */
export function screenInWords(access: SetupFacts["screen"] | null, asked: boolean): Standing {
  if (access === "granted") return { words: t("macOS lets Kuroko capture the screen for a question about it."), mark: "well" }
  if (access === "restricted") return { words: t("This Mac's settings do not let Kuroko capture the screen."), mark: "wrong" }
  if (asked) {
    return {
      words: t(
        "If macOS asked just now, allow Kuroko there. If it did not ask, allow Kuroko in System Settings → Privacy & Security → Screen & System Audio Recording. Then quit and open Kuroko again: macOS tells a running app only after a restart."
      ),
      mark: "none"
    }
  }
  return {
    words: t(
      "To ask about what is on your screen, macOS has to let Kuroko capture it. macOS asks at the first such question, or now if you press Allow the screen."
    ),
    mark: "none"
  }
}

/** What the step of sources says first. A credential may be able to do more than read, so what is promised is what Kuroko does. */
export const SOURCES_IN_WORDS = t(
  "Kuroko answers from what it has read: the meetings you keep, and the sources you connect. You make each source's credential yourself. Kuroko only reads: it writes nothing back to any of them."
)

/** One thing to do at a source before anything is handed to Kuroko: what, in sentences, and the page that opens for it. */
export interface GuideStep {
  title: string
  words: string[]
  open?: GuideLink
  /** A second page, for another way of doing the same. */
  other?: GuideLink
}

/** How one source is connected, a step at a time. */
export interface SourceGuide {
  source: SourceName
  /** What the guide calls the source. */
  name: string
  /** What Kuroko reads of it, in a few words. */
  reads: string
  /** What its page says first: what is read, and with what. */
  intro: string
  /** What to do at the source, in order. */
  steps: GuideStep[]
  /** The step that hands Kuroko the credential, or chooses the folder. */
  connect: Pick<GuideStep, "title" | "words">
  /** The step after it: what Kuroko is to read, or what uses the calendar. */
  choose: Pick<GuideStep, "title" | "words">
  /** Kuroko's own page about the source: what is read, what leaves this Mac, and what a deletion at the source does here. */
  about: GuideLink
}

const ABOUT_LABEL = t("What Kuroko reads and sends")

// A line for each source the protocol has, which the compiler asks for: null for one the guide does not offer.
// The labels in quotation are each source's own, as its set-up page gives them.
const SOURCE_GUIDES: Record<SourceName, SourceGuide | null> = {
  fixture: null,
  slack: {
    source: "slack",
    name: t("Slack"),
    reads: t("The channels you choose"),
    intro: t(
      "Kuroko reads the channels you choose in one Slack workspace, through a Slack app that you create there. It reads, and never writes."
    ),
    steps: [
      {
        title: t("Create your Slack app"),
        words: [
          t(
            "Open Slack shows Slack's form for a new app with Kuroko's settings filled in: five permissions, each of which only reads. Pick your workspace, click Next, then Create."
          )
        ],
        open: { link: "slack-app", label: t("Open Slack") }
      },
      {
        title: t("Install it to your workspace"),
        words: [
          t("In the app's settings, open OAuth & Permissions, click Install to Workspace, then Allow."),
          t("If your workspace has an admin approve apps, ask for that as Slack offers, and go on once the app is approved.")
        ]
      }
    ],
    connect: {
      title: t("Paste the User OAuth Token"),
      words: [t("Back on OAuth & Permissions, under OAuth Tokens, copy the token that begins xoxp-.")]
    },
    choose: {
      title: t("Choose the channels"),
      words: [t("Kuroko offers the channels you are in. A first read of busy channels takes a while.")]
    },
    about: { link: "about-slack", label: ABOUT_LABEL }
  },
  github: {
    source: "github",
    name: t("GitHub"),
    reads: t("Issues and pull requests"),
    intro: t(
      "Kuroko reads the issues and pull requests of one owner's repositories, with a fine-grained personal access token. It reads, and never writes."
    ),
    steps: [
      {
        title: t("Open GitHub's token form"),
        words: [
          t(
            "Open GitHub shows the form for a new token with a name, a year to live and three read-only permissions filled in: Issues, Pull requests and Metadata."
          ),
          t(
            "For answers from the code itself, add the Contents permission, read-only. Kuroko reads no code until you turn that on under Sources in Settings."
          )
        ],
        open: { link: "github-token", label: t("Open GitHub") }
      },
      {
        title: t("Choose the owner and the repositories"),
        words: [
          t("Under Resource owner, select the user or the organization whose repositories Kuroko is to read."),
          t("Under Repository access, choose Only select repositories and select them. Then click Generate token.")
        ]
      }
    ],
    connect: { title: t("Paste the token"), words: [t("Copy the token GitHub shows, which begins github_pat_.")] },
    choose: {
      title: t("Choose the repositories"),
      words: [t("Kuroko offers the repositories the token reaches. An organization may have to approve the token first.")]
    },
    about: { link: "about-github", label: ABOUT_LABEL }
  },
  linear: {
    source: "linear",
    name: t("Linear"),
    reads: t("Issues, comments and projects"),
    intro: t("Kuroko reads the teams you choose in a Linear workspace, with a personal API key. It reads, and never writes."),
    steps: [
      {
        title: t("Open Linear's security settings"),
        words: [t("Open Linear shows Settings, Account, Security & Access. Create a personal API key there.")],
        open: { link: "linear-keys", label: t("Open Linear") }
      },
      {
        title: t("Let the key only read"),
        words: [
          t("Do not give the key full access: restrict it to Read alone."),
          t("To keep some teams from Kuroko altogether, limit the key to specific teams.")
        ]
      }
    ],
    connect: { title: t("Paste the key"), words: [t("Copy the key Linear shows.")] },
    choose: { title: t("Choose the teams"), words: [t("Kuroko offers the teams the key shows.")] },
    about: { link: "about-linear", label: ABOUT_LABEL }
  },
  notion: {
    source: "notion",
    name: t("Notion"),
    reads: t("The pages you choose, and what lies under them"),
    intro: t(
      "Kuroko reads the pages you choose in a Notion workspace, with every page and database under them, through a token that you make at Notion. It reads, and never writes."
    ),
    steps: [
      {
        title: t("Make a token at Notion"),
        words: [
          t(
            "Open Notion shows Personal access tokens in Notion's Developer portal. Select New token, name it, give it the Notion API capability alone, and select Create token."
          ),
          t(
            "A workspace owner can make an internal connection instead, which reads only the pages shared with it: Kuroko's page about Notion, linked below, has its steps."
          )
        ],
        open: { link: "notion-tokens", label: t("Open Notion") },
        other: { link: "notion-connections", label: t("Open connections") }
      }
    ],
    connect: {
      title: t("Agree, and paste the token"),
      words: [t("Notion shows the token once. Its terms ask Kuroko for your consent before it reads anything.")]
    },
    choose: { title: t("Choose the pages"), words: [t("Kuroko offers the pages at the top of what the token can see.")] },
    about: { link: "about-notion", label: ABOUT_LABEL }
  },
  google: {
    source: "google",
    name: t("Google Calendar"),
    reads: t("Your calendar, for a meeting's brief and cue"),
    intro: t(
      "Kuroko reads your Google calendar through a client that you make in a Google Cloud project of your own, which only your Google account can sign in to. It reads events only while the brief or the cue is on."
    ),
    steps: [
      {
        title: t("Make a client at Google"),
        words: [
          t("First be signed in, in your browser, to the Google account whose calendar Kuroko should read, and to no other."),
          t(
            "Open Google Cloud shows the form in a project only you can sign in to. Choose Create a new project, pick Desktop app as the application type, and leave Use this client for an AI-powered agent ticked."
          ),
          t("Agree to Google's policy, click Continue, then Download JSON: the file holds the client ID and the client secret.")
        ],
        open: { link: "google-client", label: t("Open Google Cloud") }
      },
      {
        title: t("Switch on the calendar's APIs"),
        words: [t("Open the APIs shows the two the calendar needs, for the same project. Enable them.")],
        open: { link: "google-apis", label: t("Open the APIs") }
      }
    ],
    connect: {
      title: t("Paste the client, and sign in"),
      words: [
        t("The file holds the client ID as installed.client_id, and the client secret as installed.client_secret."),
        t(
          "Connect opens Google in your browser: pick the same account, leave the box for your calendar's events ticked, and click Allow. You have five minutes."
        )
      ]
    },
    choose: { title: t("Switch on what uses the calendar"), words: [t("Kuroko reads none of your calendar while both are off.")] },
    about: { link: "about-google", label: ABOUT_LABEL }
  },
  localfs: {
    source: "localfs",
    name: t("A folder"),
    reads: t("Markdown, text and PDF files"),
    intro: t(
      "Kuroko reads the Markdown, text and PDF files of a folder on this Mac, and of the folders inside it. It only reads: it never writes to the folder."
    ),
    steps: [],
    connect: {
      title: t("Choose the folder"),
      words: [t("macOS may ask whether Kuroko may read it, when it lies in Documents, Desktop, Downloads or iCloud Drive.")]
    },
    choose: { title: t("Start reading"), words: [t("Kuroko checks the folder, then offers what to read of it.")] },
    about: { link: "about-folders", label: ABOUT_LABEL }
  }
}

/** How far along one step of a guide is: done, the one to do now, or still ahead. */
export type GuideState = "done" | "current" | "ahead"

/** How a source's page marks its steps: those at the source in their order, the one that connects, and the one that chooses. */
export interface SourceStepStates {
  steps: GuideState[]
  connect: GuideState
  choose: GuideState
}

/**
 * How a source's page marks its steps. A step at the source is behind the user once its page was opened from here (`reached`
 * counts those), or once a credential was handed over. One without a button of its own is done on the page the step before
 * it opened, so it is to do together with the one after it. The step that connects is the one to do until the source took
 * the credential (`connection`), and only then the one that chooses what to read, until that was chosen.
 */
export function sourceStepStates(
  steps: ReadonlyArray<Pick<GuideStep, "open">>,
  reached: number,
  connection: Standing | null,
  chosen: boolean
): SourceStepStates {
  const handedOver = connection !== null
  const accepted = connection?.mark === "well"
  const toDo = (index: number): boolean => index >= reached && steps.slice(reached, index).every((step) => step.open === undefined)
  return {
    steps: steps.map((_, index) => (handedOver || index < reached ? "done" : toDo(index) ? "current" : "ahead")),
    connect: accepted ? "done" : handedOver || toDo(steps.length) ? "current" : "ahead",
    choose: !accepted ? "ahead" : chosen ? "done" : "current"
  }
}

/** The order the guide lists the sources in: where a team talks, where it tracks its work, where it writes, and what is local. */
const GUIDE_ORDER: readonly SourceName[] = ["slack", "github", "linear", "notion", "google", "localfs"]

/** How each source the app offers is connected, in the order the guide lists them: any the order leaves out comes last. */
export function sourceGuides(): SourceGuide[] {
  const offered = offeredSources()
  const ordered = [
    ...GUIDE_ORDER.filter((source) => offered.includes(source)),
    ...offered.filter((source) => !GUIDE_ORDER.includes(source))
  ]
  return ordered.map((source) => SOURCE_GUIDES[source]).filter((guide) => guide !== null)
}

/**
 * How the list of sources marks one: null for none added, that an account needs attention, that the accounts connected with
 * nothing wrong are being read from the start, or that what was read is being made searchable, or else how many there are,
 * or else what is left to do for the first, in Settings' own word.
 */
export function guideStateInWords(source: SourceName, accounts: readonly Source[], now: Date): Standing | null {
  const own = accounts.filter((account) => account.source === source)
  if (own.length === 0) return null
  if (own.some((account) => needsAttention(account, now))) return { words: t("Needs attention"), mark: "wrong" }
  const well = own.filter((account) => accountIsWell(account, now))
  if (well.length === 0) return { words: accountStateInWords(own[0]), mark: "none" }
  const readings = well.flatMap(({ reading }) => (reading === null ? [] : [reading]))
  if (readings.length > 0) return { words: readingsInWords(readings), mark: "well" }
  const preparations = well.flatMap(({ preparing }) => (preparing === null ? [] : [preparing]))
  if (preparations.length > 0) return { words: preparationsInWords(preparations), mark: "well" }
  return { words: well.length === 1 ? t("Connected") : t("{count} connected", { count: counted(well.length) }), mark: "well" }
}

/** The reads from the start of a source's accounts, in a few words: the time left once it is known of each, else the one's share. */
function readingsInWords(readings: ReadonlyArray<NonNullable<Source["reading"]>>): string {
  const lefts = readings.flatMap(({ leftMs }) => (leftMs === null ? [] : [leftMs]))
  if (lefts.length === readings.length) return t("Reading, {left}", { left: timeLeftInWords(Math.max(...lefts)) })
  const [only] = readings
  if (readings.length === 1 && only.fraction !== null) return t("Reading, {percent}% done", { percent: percentDone(only.fraction) })
  return t("Reading")
}

/** The work that makes the accounts' first reads searchable, in a few words: the time left once known of each, else why it waits. */
function preparationsInWords(preparations: ReadonlyArray<NonNullable<Source["preparing"]>>): string {
  const lefts = preparations.flatMap(({ leftMs }) => (leftMs === null ? [] : [leftMs]))
  if (lefts.length === preparations.length) return t("Getting ready for search, {left}", { left: timeLeftInWords(Math.max(...lefts)) })
  if (preparations.every(({ held }) => held !== null)) return t("Getting ready for search, paused")
  const [only] = preparations
  if (preparations.length === 1) return t("Getting ready for search, {percent}% done", { percent: percentDone(only.fraction) })
  return t("Getting ready for search")
}

/** Whether a source took an account's credential: a sign-in made the account with it, or its last check found nothing wrong. */
function credentialAccepted(account: Source, now: Date): boolean {
  if (credentialInWords(account, now)?.wrong) return false
  return sourceKind(account.source)?.signsIn === true || (!account.checking && account.check !== null)
}

/**
 * What a source's page says of the accounts Kuroko holds a credential for; null while it holds none. An account is listed
 * before its source was asked anything, so it says connected only once a check passed, and until then that it is checking.
 */
export function connectionInWords(source: SourceName, name: string, accounts: readonly Source[], now: Date): Standing | null {
  if (accounts.length === 0) return null
  if (accounts.some((account) => credentialAccepted(account, now))) return { words: t("{name} is connected.", { name }), mark: "well" }
  const folder = isFolderSource(source)
  if (accounts.some((account) => !needsAttention(account, now))) {
    return { words: folder ? t("Kuroko is checking the folder.") : t("Kuroko has the credential and is checking it."), mark: "none" }
  }
  return {
    words: folder
      ? t("Kuroko can't read the folder yet: its row below says why.")
      : t("The credential's check found a problem: the row below says what."),
    mark: "wrong"
  }
}

// What is worth a shortcut from the first day. The rest are set in Settings.
const SETUP_ACTIONS: readonly ShortcutAction[] = ["toggleAll", "chat", "listen", "screenshot"]

/** The rows of the guide's step of shortcuts. */
export const SETUP_SHORTCUT_ROWS = SHORTCUT_ROWS.filter(({ action }) => SETUP_ACTIONS.includes(action))

/**
 * Keys the guide offers for three of them: ⌃⌥ with a letter of the action's name, which few apps take. Asking about the
 * screen sends a picture of it at each press, so its keys are for the user alone to choose.
 */
export const SUGGESTED_SHORTCUTS: Readonly<Partial<Shortcuts>> = {
  toggleAll: "Control+Alt+H",
  chat: "Control+Alt+A",
  listen: "Control+Alt+L"
}

/** The suggested keys that pressing the button saves: those of an action that has none, and that no other action has. */
export function suggestedFor(shortcuts: Shortcuts): Partial<Shortcuts> {
  const free = SHORTCUT_ROWS.filter(({ action }) => {
    const keys = SUGGESTED_SHORTCUTS[action]
    return keys !== undefined && shortcuts[action] === "" && takenBy(shortcuts, action, keys) === null
  })
  return Object.fromEntries(free.map(({ action }) => [action, SUGGESTED_SHORTCUTS[action]]))
}
