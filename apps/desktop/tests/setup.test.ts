import { SECRET_NAMES, type DoctorCheck, type SecretName } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { SHORTCUT_ROWS } from "../src/renderer/lib/general"
import { KEY_GROUPS } from "../src/renderer/lib/keys"
import {
  captureInWords,
  connectionInWords,
  COUNTED_STEPS,
  FIRST_KEYS,
  guideStateInWords,
  keyChecksInWords,
  keyGuide,
  microphoneAccessWords,
  readiness,
  screenCanBeAsked,
  screenInWords,
  SETUP_SHORTCUT_ROWS,
  setupOpensOn,
  soundInWords,
  sourceGuides,
  SOURCES_IN_WORDS,
  sourceStepStates,
  stepAbout,
  stepAfter,
  stepBefore,
  stepDone,
  stepName,
  stepNeeded,
  stepStanding,
  stepToResume,
  SUGGESTED_SHORTCUTS,
  suggestedFor,
  WORKING_STEPS,
  type SetupProgress,
  type Standing
} from "../src/renderer/lib/setup"
import { offeredSources, type Source } from "../src/renderer/lib/sources"
import { SETUP_LINKS, SETUP_STEPS, type SetupFacts, type SoundCheckSource, type SoundCheckState } from "../src/shared/setup"
import { isShortcut } from "../src/shared/shortcuts"
import { DEFAULT_SHORTCUTS } from "../src/shared/types"

/** The moment every progress here was gathered at. */
const NOW = new Date("2026-12-11T12:00:00.000Z")
const NOTHING_KNOWN: SetupProgress = { held: null, facts: null, sound: null, sources: null, shortcuts: null, now: NOW }
// Of the screen macOS answers an app only yes or no: a Mac that was never asked reads as one that refused.
const FRESH_FACTS: SetupFacts = { finished: false, microphone: "not-determined", screen: "denied", systemAudio: "never" }
/** A first start: the core and the shell have answered, and nothing is set up. */
const FRESH: SetupProgress = { held: new Set(), facts: FRESH_FACTS, sound: null, sources: [], shortcuts: DEFAULT_SHORTCUTS, now: NOW }
const BOTH_KEYS = new Set<SecretName>(["openai.apiKey", "deepgram.apiKey"])

/** An account as the core lists one, of which the guide reads the source, whether what to read was chosen, and how it stands. */
function account(source: string, configured: boolean, more: Partial<Source> = {}): Source {
  return {
    accountId: `01JABCDEFGHJKMNPQRSTVWXY${source.slice(0, 2).toUpperCase()}`,
    source,
    label: source,
    status: "connected",
    managed: true,
    configured,
    containers: [],
    since: null,
    identity: null,
    checking: false,
    check: null,
    secrets: [],
    candidate: null,
    code: [],
    streams: [],
    reading: null,
    preparing: null,
    events: 0,
    chunks: 0,
    failures: 0,
    ...more
  }
}

/** What an account's last check came to: that its source took the credential, or what it found wrong with it. */
const checked = (problem: "auth_failed" | "forbidden" | null = null): Pick<Source, "check"> => ({
  check: { at: "2026-12-11T11:00:00.000Z", error: null, answer: { problem, missing: [], containers: [], expiresAt: null } }
})
const REFUSED = checked("auth_failed")

const source = (stage: SoundCheckSource["stage"], more: Partial<SoundCheckSource> = {}): SoundCheckSource => ({
  stage,
  failure: null,
  level: 0,
  heard: false,
  silent: false,
  ...more
})
const sound = (microphone: SoundCheckSource, system: SoundCheckSource, running = true): SoundCheckState => ({ running, microphone, system })

describe("the steps of the setup guide", () => {
  it("are the welcome, four that set something up, and the last, which the strip counts without the welcome", () => {
    expect(SETUP_STEPS).toEqual(["welcome", "keys", "sound", "sources", "shortcuts", "ready"])
    expect(COUNTED_STEPS).toEqual(["keys", "sound", "sources", "shortcuts", "ready"])
    expect(WORKING_STEPS).toEqual(["keys", "sound", "sources", "shortcuts"])
  })

  it("each have a name, and those that set something up a line that says what for", () => {
    expect(SETUP_STEPS.map(stepName)).toEqual(["Welcome", "Keys", "Listening", "Sources", "Shortcuts", "Ready"])
    expect(SETUP_STEPS.filter((step) => stepAbout(step) !== null)).toEqual(WORKING_STEPS)
  })

  it("follow one another, and stop at the first and at the last", () => {
    expect(SETUP_STEPS.map(stepAfter)).toEqual(["keys", "sound", "sources", "shortcuts", "ready", "ready"])
    expect(SETUP_STEPS.map(stepBefore)).toEqual(["welcome", "welcome", "keys", "sound", "sources", "shortcuts"])
  })

  // Without a key Kuroko neither listens nor answers, and without the microphone it hears nobody: the rest can wait.
  it("are needed where Kuroko does nothing without them: the keys and the sound", () => {
    expect(SETUP_STEPS.filter(stepNeeded)).toEqual(["keys", "sound"])
  })
})

describe("whether a step is done", () => {
  it("is not known for any step that sets something up until the core and the shell have said", () => {
    expect(WORKING_STEPS.map((step) => stepDone(step, NOTHING_KNOWN))).toEqual([null, null, null, null])
    expect(stepDone("ready", NOTHING_KNOWN)).toBeNull()
    expect(stepDone("welcome", NOTHING_KNOWN)).toBe(true)
  })

  it("is no for every step at a first start", () => {
    expect(COUNTED_STEPS.map((step) => stepDone(step, FRESH))).toEqual([false, false, false, false, false])
  })

  it("is yes for the keys once a model that answers and speech-to-text each have one, whichever provider's", () => {
    const done = (...held: SecretName[]): boolean | null => stepDone("keys", { ...FRESH, held: new Set(held) })
    expect(done("openai.apiKey")).toBe(false)
    expect(done("openai.apiKey", "anthropic.apiKey")).toBe(false)
    expect(done("assemblyai.apiKey", "deepgram.apiKey")).toBe(false)
    expect(done("anthropic.apiKey", "assemblyai.apiKey")).toBe(true)
    expect(done("openai.apiKey", "deepgram.apiKey")).toBe(true)
  })

  // macOS says whether Kuroko may use the microphone, and nothing of this Mac's audio: only a capture that heard it does.
  it("is yes for the sound once macOS allows the microphone and this Mac's audio was heard, by a check or since the start", () => {
    const granted: SetupFacts = { ...FRESH_FACTS, microphone: "granted" }
    const heard = sound(source("idle", { heard: true }), source("idle", { heard: true }), false)
    expect(stepDone("sound", { ...FRESH, facts: granted })).toBe(false)
    expect(stepDone("sound", { ...FRESH, facts: granted, sound: heard })).toBe(true)
    expect(stepDone("sound", { ...FRESH, facts: { ...granted, systemAudio: "heard" } })).toBe(true)
    expect(stepDone("sound", { ...FRESH, facts: { ...FRESH_FACTS, systemAudio: "heard" } })).toBe(false)
    expect(stepDone("sound", { ...FRESH, facts: { ...granted, systemAudio: "silent" } })).toBe(false)
  })

  // macOS allowing the microphone says nothing of the one that was picked: it may be unplugged, or muted.
  it("is no for the sound while this run's check found the microphone wanting, whatever was heard of this Mac's audio", () => {
    const facts: SetupFacts = { ...FRESH_FACTS, microphone: "granted", systemAudio: "heard" }
    const system = source("idle", { heard: true })
    const done = (microphone: SoundCheckSource): boolean | null =>
      stepDone("sound", { ...FRESH, facts, sound: sound(microphone, system, false) })
    expect(done(source("failed", { failure: "not_found" }))).toBe(false)
    expect(done(source("idle", { silent: true }))).toBe(false)
    expect(done(source("idle"))).toBe(true)
    expect(done(source("idle", { heard: true }))).toBe(true)
  })

  // An account is read once what to read was chosen, except Google's, which a sign-in leaves nothing to choose for.
  it("is yes for the sources once one account is connected with nothing wrong", () => {
    const done = (...sources: Source[]): boolean | null => stepDone("sources", { ...FRESH, sources })
    expect(done(account("slack", false))).toBe(false)
    expect(done(account("slack", false), account("github", true))).toBe(true)
    expect(done(account("google", false))).toBe(true)
  })

  it("is no for the sources while the only accounts rest, fail, or have a credential their source refused", () => {
    const done = (...sources: Source[]): boolean | null => stepDone("sources", { ...FRESH, sources })
    expect(done(account("slack", true, { status: "paused" }))).toBe(false)
    expect(done(account("slack", true, { status: "error" }))).toBe(false)
    expect(done(account("slack", true, REFUSED))).toBe(false)
    expect(done(account("google", false, REFUSED))).toBe(false)
    expect(done(account("slack", true, REFUSED), account("github", true, checked()))).toBe(true)
  })

  it("is yes for the shortcuts once any action has keys", () => {
    expect(stepDone("shortcuts", { ...FRESH, shortcuts: { ...DEFAULT_SHORTCUTS, listen: "Control+Alt+L" } })).toBe(true)
  })

  it("is yes for the last step once the guide was finished", () => {
    expect(stepDone("ready", { ...FRESH, facts: { ...FRESH_FACTS, finished: true } })).toBe(true)
  })
})

describe("where the welcome goes on to", () => {
  it("is nowhere of its own while no step is done, or nothing has said: the guide starts at its first step", () => {
    expect(stepToResume(FRESH)).toBeNull()
    expect(stepToResume(NOTHING_KNOWN)).toBeNull()
  })

  // Allowing the screen ends in a restart of the app, after which the guide opens on its welcome again.
  it("is the first step that is not done, once one is", () => {
    expect(stepToResume({ ...FRESH, held: BOTH_KEYS })).toBe("sound")
    expect(stepToResume({ ...FRESH, shortcuts: { ...DEFAULT_SHORTCUTS, chat: "Control+Alt+A" } })).toBe("keys")
  })

  it("is the last step once every step is done", () => {
    const done: SetupProgress = {
      held: BOTH_KEYS,
      facts: { ...FRESH_FACTS, microphone: "granted", systemAudio: "heard" },
      sound: null,
      sources: [account("github", true)],
      shortcuts: { ...DEFAULT_SHORTCUTS, chat: "Control+Alt+A" },
      now: NOW
    }
    expect(stepToResume(done)).toBe("ready")
  })
})

describe("how the last step says each step stands", () => {
  it("says nothing of a step until what would say has answered, and nothing of the welcome or of itself", () => {
    expect(SETUP_STEPS.map((step) => stepStanding(step, NOTHING_KNOWN))).toEqual([null, null, null, null, null, null])
    expect([stepStanding("welcome", FRESH), stepStanding("ready", FRESH)]).toEqual([null, null])
  })

  // What is marked wrong is what the title of the step goes by: a step that can wait is never marked so.
  it("marks as wrong only what keeps Kuroko from listening or answering", () => {
    expect(WORKING_STEPS.map((step) => stepStanding(step, FRESH)?.mark)).toEqual(["wrong", "wrong", "none", "none"])
  })

  it("says which key is missing, by what Kuroko cannot do without it", () => {
    const words = (...held: SecretName[]): string | undefined => stepStanding("keys", { ...FRESH, held: new Set(held) })?.words
    expect(words()).toBe(
      "No key is saved yet, so Kuroko can't listen to a meeting, and answers only a plain question about one issue, from the record."
    )
    expect(words("anthropic.apiKey")).toBe("No key for speech-to-text is saved, so Kuroko can't listen to a meeting.")
    // A plain question about one issue is answered from the tracker's record, with no model: nothing says Kuroko can't answer.
    expect(words("deepgram.apiKey")).toBe(
      "No key for a model that answers is saved, so Kuroko answers only a plain question about one issue, from the record."
    )
    for (const held of [[], ["deepgram.apiKey"]] as SecretName[][]) expect(words(...held)).not.toMatch(/can't answer|nor answer/)
    expect(stepStanding("keys", { ...FRESH, held: BOTH_KEYS })).toEqual({
      words: "A model that answers and speech-to-text each have a key.",
      mark: "well"
    })
  })

  // After a restart nothing has heard this Mac's audio yet, which is not known to be wrong.
  it("says of this Mac's audio what the last check found, and marks nothing wrong while none has listened", () => {
    const standing = (facts: Partial<SetupFacts>) => stepStanding("sound", { ...FRESH, facts: { ...FRESH_FACTS, ...facts } })
    expect(standing({})).toEqual({ words: "macOS has not allowed Kuroko the microphone yet.", mark: "wrong" })
    expect(standing({ microphone: "granted" })).toEqual({
      words: "The microphone is allowed. This Mac's audio has not been checked since Kuroko started.",
      mark: "none"
    })
    expect(standing({ microphone: "granted", systemAudio: "heard" })?.mark).toBe("well")
    for (const systemAudio of ["silent", "refused", "failed"] as const) {
      expect(standing({ microphone: "granted", systemAudio })).toEqual({
        words: "The microphone is allowed, but the last check heard nothing of this Mac's audio.",
        mark: "wrong"
      })
    }
  })

  it("says of a microphone the check found wanting what its own row says, and marks it wrong", () => {
    const facts: SetupFacts = { ...FRESH_FACTS, microphone: "granted", systemAudio: "heard" }
    const standing = (microphone: SoundCheckSource) =>
      stepStanding("sound", { ...FRESH, facts, sound: sound(microphone, source("idle", { heard: true }), false) })
    expect(standing(source("failed", { failure: "not_found" }))).toEqual({
      words: "The microphone picked in Settings was not found. Choose another under Settings, General, then check again.",
      mark: "wrong"
    })
    expect(standing(source("idle", { silent: true }))?.mark).toBe("wrong")
    expect(standing(source("idle", { silent: true }))?.words).toMatch(/^Kuroko hears only silence from the microphone\./)
    expect(standing(source("idle", { heard: true }))?.mark).toBe("well")
  })

  // Connected is said of an account that is set up, asked to be read and not refused: of one the source's check could deny, never read.
  it("counts the sources that are connected with nothing wrong, and the shortcuts that are set, one or several", () => {
    const sources = (...accounts: Source[]): string | undefined => stepStanding("sources", { ...FRESH, sources: accounts })?.words
    expect(sources()).toBe("No source is connected yet: Kuroko can cite only the meetings you keep.")
    expect(sources(account("slack", true), account("linear", false))).toBe("1 source is connected.")
    expect(sources(account("slack", true), account("github", true), account("google", false))).toBe("3 sources are connected.")
    for (const said of [sources(account("slack", true)), sources(account("google", false))]) expect(said).not.toMatch(/\bread\b/)

    const shortcuts = (set: Partial<typeof DEFAULT_SHORTCUTS>): string | undefined =>
      stepStanding("shortcuts", { ...FRESH, shortcuts: { ...DEFAULT_SHORTCUTS, ...set } })?.words
    expect(shortcuts({})).toBe("No shortcut is set: Kuroko is reached from its toolbar and its menu in the menu bar.")
    expect(shortcuts({ chat: "Control+Alt+A" })).toBe("1 shortcut is set.")
    expect(shortcuts({ chat: "Control+Alt+A", listen: "Control+Alt+L" })).toBe("2 shortcuts are set.")
  })

  it("says of sources that are added and not read that something is left to do, and marks nothing", () => {
    const standing = (...accounts: Source[]) => stepStanding("sources", { ...FRESH, sources: accounts })
    const unfinished = {
      words: "A source is added, but none is read right now: its row under Sources says what is left to do.",
      mark: "none"
    }
    expect(standing(account("slack", false))).toEqual(unfinished)
    expect(standing(account("slack", true, { status: "paused" }))).toEqual(unfinished)
  })

  // A source can wait, but one whose credential was refused is something wrong that the user can put right.
  it("says how many sources need attention before how many are connected, and marks that wrong", () => {
    const standing = (...accounts: Source[]) => stepStanding("sources", { ...FRESH, sources: accounts })
    expect(standing(account("slack", true, REFUSED), account("github", true))).toEqual({
      words: "1 source needs attention: its row under Sources says why.",
      mark: "wrong"
    })
    expect(standing(account("slack", true, REFUSED), account("github", true, { status: "error" }))).toEqual({
      words: "2 sources need attention: their rows under Sources say why.",
      mark: "wrong"
    })
  })
})

describe("how the last step is headed", () => {
  const SET_UP: SetupProgress = { ...FRESH, held: BOTH_KEYS, facts: { ...FRESH_FACTS, microphone: "granted", systemAudio: "heard" } }

  it("is ready once the keys and the sound are both done, whatever of the steps that can wait", () => {
    expect(readiness(SET_UP)).toBe("ready")
    expect(readiness({ ...SET_UP, sources: [account("slack", true, REFUSED)] })).toBe("ready")
  })

  it("is almost while a step Kuroko needs is known to lack something", () => {
    expect(readiness(FRESH)).toBe("almost")
    expect(readiness({ ...SET_UP, held: new Set<SecretName>(["openai.apiKey"]) })).toBe("almost")
    expect(readiness({ ...SET_UP, facts: { ...FRESH_FACTS, microphone: "granted", systemAudio: "silent" } })).toBe("almost")
  })

  // Nothing says Kuroko is ready while the core has not said which keys it holds, or nothing has heard this Mac's audio yet.
  it("is neither while a step Kuroko needs is not known, or was not checked since Kuroko started", () => {
    expect(readiness(NOTHING_KNOWN)).toBe("unknown")
    expect(readiness({ ...SET_UP, held: null })).toBe("unknown")
    expect(readiness({ ...SET_UP, facts: { ...FRESH_FACTS, microphone: "granted", systemAudio: "never" } })).toBe("unknown")
  })
})

describe("the step the guide opens on", () => {
  it("is its welcome until it was finished, how things stand from then on, and none while the shell has not said", () => {
    expect([setupOpensOn(false), setupOpensOn(true), setupOpensOn(null)]).toEqual(["welcome", "ready", null])
  })
})

describe("what the last step says of Kuroko's windows in a screen capture", () => {
  it("promises nothing while macOS is asked to leave them out, and says that they show while it is not", () => {
    expect(captureInWords(true)).toMatch(/^Kuroko asks macOS to leave its windows out of screen sharing and recordings\./)
    expect(captureInWords(true)).toContain("never a promise that nobody sees them")
    expect(captureInWords(false)).toMatch(/^Kuroko's windows show in screen sharing and recordings like any other window/)
  })
})

describe("how a key is made at its provider", () => {
  it("is said for every name the protocol has, with a page of that provider to open", () => {
    expect(SECRET_NAMES.map((name) => [name, keyGuide(name).open])).toEqual([
      ["openai.apiKey", { link: "openai-keys", label: "Open OpenAI" }],
      ["anthropic.apiKey", { link: "anthropic-keys", label: "Open Anthropic" }],
      ["assemblyai.apiKey", { link: "assemblyai-keys", label: "Open AssemblyAI" }],
      ["deepgram.apiKey", { link: "deepgram-keys", label: "Open Deepgram" }]
    ])
    for (const name of SECRET_NAMES) expect(keyGuide(name).words).toMatch(/\.$/)
  })

  // OpenAI's key also serves search by meaning, and Deepgram's needs nothing switched on at the provider first.
  it("starts on one provider of each purpose: OpenAI for answers, Deepgram for speech-to-text", () => {
    expect(KEY_GROUPS.map(({ kinds }) => kinds.filter(({ name }) => FIRST_KEYS.includes(name)).map(({ provider }) => provider))).toEqual([
      ["OpenAI"],
      ["Deepgram"]
    ])
  })
})

describe("what the step of keys says of the core's checks", () => {
  const check = (id: string, status: DoctorCheck["status"], code: string, fields: DoctorCheck["fields"] = {}): DoctorCheck => ({
    id,
    status,
    code,
    fields
  })

  it("is a line for each key that was tried, in the core's order, and nothing of the other checks", () => {
    const checks = [
      check("store", "ok", "store_ok", { schemaVersion: 14, databaseBytes: 1, logBytes: 1 }),
      check("key.openai", "ok", "key_ok", { provider: "openai" }),
      check("key.deepgram", "fail", "key_rejected", { provider: "deepgram" }),
      check("source.01JABCDEFGHJKMNPQRSTVWXYZ0", "ok", "source_ok", { source: "slack" })
    ]
    expect(keyChecksInWords(checks)).toEqual([
      { id: "key.openai", status: "ok", sentence: "OpenAI took the key." },
      { id: "key.deepgram", status: "fail", sentence: "Deepgram refused the key. Save it again under Keys." }
    ])
  })

  it("is nothing when no key was tried", () => {
    expect(keyChecksInWords([check("store", "ok", "store_ok")])).toEqual([])
  })
})

describe("what the step that asks for the microphone says", () => {
  it("is what macOS says of it, with the pane that changes a refusal", () => {
    expect(microphoneAccessWords("granted")).toEqual({ words: "macOS lets Kuroko use the microphone.", mark: "well", settings: null })
    expect(microphoneAccessWords("denied")).toMatchObject({ mark: "wrong", settings: "microphone-settings" })
    expect(microphoneAccessWords("denied").words).toContain("System Settings → Privacy & Security → Microphone")
    expect(microphoneAccessWords("restricted")).toMatchObject({ mark: "wrong", settings: null })
    expect(microphoneAccessWords("not-determined")).toMatchObject({ mark: "none", settings: null })
  })

  it("marks nothing as wrong while macOS has not said, or could not be asked", () => {
    expect([microphoneAccessWords("unknown").mark, microphoneAccessWords(null).mark]).toEqual(["none", "none"])
  })
})

describe("what a row of the sound check says", () => {
  const microphone = (check: SoundCheckSource | null, facts: Partial<SetupFacts> = {}) =>
    soundInWords("microphone", { facts: { ...FRESH_FACTS, ...facts }, sound: check && sound(check, source("idle")) })
  const system = (check: SoundCheckSource | null, facts: Partial<SetupFacts> = {}) =>
    soundInWords("system", { facts: { ...FRESH_FACTS, ...facts }, sound: check && sound(source("idle"), check) })

  it("is what to do, before any check", () => {
    expect(microphone(null)).toEqual({ words: "Start the check, then say something.", mark: "none", settings: null })
    expect(system(null)).toMatchObject({ mark: "none", settings: null })
    expect(system(null).words).toMatch(/^Start the check, then play any sound/)
  })

  it("follows a source as the check opens it and hears it", () => {
    expect(microphone(source("opening")).words).toMatch(/^Opening the microphone…/)
    expect(microphone(source("open")).words).toBe("The microphone is open. Say something.")
    expect(microphone(source("open", { heard: true }))).toEqual({ words: "Kuroko hears your microphone.", mark: "well", settings: null })
    expect(system(source("opening")).words).toMatch(/^Opening this Mac's audio…/)
    expect(system(source("open")).words).toMatch(/^This Mac's audio is open\. Play any sound/)
    expect(system(source("open", { heard: true }))).toEqual({ words: "Kuroko hears this Mac's audio.", mark: "well", settings: null })
  })

  // What was heard stays once the check has ended, when nothing is open any more.
  it("keeps saying that a source was heard after the check has ended", () => {
    expect(microphone(source("idle", { heard: true })).mark).toBe("well")
    expect(system(source("idle", { heard: true })).mark).toBe("well")
  })

  // Silence is what macOS gives an app it has not allowed to record, and it says so nowhere: the words name both causes.
  it("says of this Mac's audio that is silent what to play, and where macOS allows the recording", () => {
    const now = system(source("open", { silent: true }))
    expect(now).toMatchObject({ mark: "wrong", settings: "audio-settings" })
    expect(now.words).toMatch(/^Kuroko hears only silence from this Mac's audio so far\. Play any sound\./)
    expect(now.words).toContain("macOS may not let Kuroko record it")

    const after = system(source("idle", { silent: true }))
    expect(after).toMatchObject({ mark: "wrong", settings: "audio-settings" })
    expect(after.words).toMatch(/^Kuroko heard only silence from this Mac's audio\./)
    expect(system(null, { systemAudio: "silent" })).toEqual(after)
  })

  it("says of a microphone that is silent to look whether it is muted, and names no pane", () => {
    expect(microphone(source("open", { silent: true }))).toMatchObject({ mark: "wrong", settings: null })
    expect(microphone(source("open", { silent: true })).words).toContain("Check that it is not muted")
  })

  it("says why a source could not be opened", () => {
    expect(microphone(source("failed", { failure: "not_found" })).words).toMatch(/^The microphone picked in Settings was not found\./)
    expect(microphone(source("failed", { failure: "unreadable" })).words).toMatch(/^The microphone could not be opened\./)
    expect(system(source("failed", { failure: "denied" }))).toMatchObject({ mark: "wrong", settings: "audio-settings" })
    expect(system(source("failed", { failure: "denied" })).words).toMatch(/^macOS does not let Kuroko record this Mac's audio\./)
    for (const failure of ["no_audio", "failed", "unreadable"] as const) {
      expect(system(source("failed", { failure }))).toMatchObject({ mark: "wrong", settings: "audio-settings" })
      expect(system(source("failed", { failure })).words).toMatch(/^This Mac's audio could not be opened\. It needs macOS 13 or newer/)
    }
  })

  // What to do about a refused microphone is said once, by the step that asks for it: the row only names it.
  it("only names a refused microphone, whether macOS said so before or at the check", () => {
    const named = { words: "macOS does not let Kuroko use the microphone, so the check can't hear it.", mark: "wrong", settings: null }
    expect(microphone(source("failed", { failure: "denied" }))).toEqual(named)
    expect(microphone(null, { microphone: "denied" })).toEqual(named)
    expect(microphone(null, { microphone: "restricted" })).toEqual(named)
  })

  it("says what the shell last observed of this Mac's audio, where no check of the page's own says more", () => {
    expect(system(null, { systemAudio: "heard" })).toEqual({
      words: "Kuroko has heard this Mac's audio since it started.",
      mark: "well",
      settings: null
    })
    expect(system(null, { systemAudio: "refused" })).toMatchObject({ mark: "wrong", settings: "audio-settings" })
    expect(system(null, { systemAudio: "failed" })).toMatchObject({ mark: "wrong", settings: "audio-settings" })
  })
})

describe("what the guide says of the screen", () => {
  it("is that macOS allows it once it says so, and that this Mac's settings forbid it where they do", () => {
    for (const asked of [false, true]) {
      expect(screenInWords("granted", asked)).toEqual({
        words: "macOS lets Kuroko capture the screen for a question about it.",
        mark: "well"
      })
      expect(screenInWords("restricted", asked).mark).toBe("wrong")
    }
  })

  // macOS answers no for a Mac that was never asked as for one that refused: the words fit both, and blame nobody.
  it("is what a question about the screen needs and how to be asked, wherever macOS has not said yes", () => {
    for (const access of ["denied", "not-determined", "unknown", null] as const) {
      const said = screenInWords(access, false)
      expect(said.mark).toBe("none")
      expect(said.words).toMatch(/^To ask about what is on your screen, macOS has to let Kuroko capture it\./)
      expect(said.words).toContain("press Allow the screen")
      expect(said.words).not.toMatch(/does not let|refused/)
    }
  })

  // The answer reads the same after the press, until Kuroko has started again: what to do is said for either case.
  it("is what to do next once macOS was asked: allow Kuroko where it asked or in System Settings, then start Kuroko again", () => {
    const said = screenInWords("denied", true)
    expect(said.mark).toBe("none")
    expect(said.words).toMatch(/^If macOS asked just now, allow Kuroko there\. If it did not ask, allow Kuroko in System Settings/)
    expect(said.words).toContain("Then quit and open Kuroko again")
  })

  it("offers to have macOS ask wherever it has not said yes and the choice is the user's", () => {
    expect((["denied", "not-determined", "unknown"] as const).map(screenCanBeAsked)).toEqual([true, true, true])
    expect((["granted", "restricted", null] as const).map(screenCanBeAsked)).toEqual([false, false, false])
  })
})

describe("the guides to the sources", () => {
  const guides = sourceGuides()

  it("are one for each source the app offers, where a team talks first and what is on this Mac last", () => {
    expect(guides.map(({ source }) => source)).toEqual(["slack", "github", "linear", "notion", "google", "localfs"])
    expect([...guides.map(({ source }) => source)].sort()).toEqual([...offeredSources()].sort())
  })

  it("each say what is read, how to connect in steps, and where Kuroko's own page about the source is", () => {
    for (const guide of guides) {
      const texts = [
        guide.name,
        guide.reads,
        guide.intro,
        guide.connect.title,
        guide.choose.title,
        ...guide.connect.words,
        ...guide.choose.words
      ]
      expect([guide.source, texts.every((text) => text.trim() !== "")]).toEqual([guide.source, true])
      expect(guide.about.link).toMatch(/^about-/)
      for (const step of guide.steps) expect([guide.source, step.title !== "", step.words.length > 0]).toEqual([guide.source, true, true])
    }
  })

  // Every source that hands out a credential has a page where it is made, which the guide's first step opens.
  it("open a page of the source at their first step, except the folder's, which has nothing to make anywhere", () => {
    expect(guides.map(({ source, steps }) => [source, steps[0]?.open?.link ?? null])).toEqual([
      ["slack", "slack-app"],
      ["github", "github-token"],
      ["linear", "linear-keys"],
      ["notion", "notion-tokens"],
      ["google", "google-client"],
      ["localfs", null]
    ])
  })

  it("name only pages the shell has an address for, and each page of a source is opened by a step of its guide", () => {
    const opened = guides.flatMap(({ steps, about }) => [...steps.flatMap(({ open, other }) => [open, other]), about])
    const links = opened.filter((link) => link !== undefined).map(({ link }) => link)
    for (const link of links) expect(SETUP_LINKS).toContain(link)
    const ofSources = SETUP_LINKS.filter((link) => !/-keys$|-settings$/.test(link) || link === "linear-keys")
    expect([...links].sort()).toEqual([...ofSources].sort())
  })

  it("each say that Kuroko reads and never writes, where the source could be written to", () => {
    for (const guide of guides.filter(({ source }) => source !== "google")) {
      expect([guide.source, /It reads, and never writes\.|It only reads: it never writes to the folder\./.test(guide.intro)]).toEqual([
        guide.source,
        true
      ])
    }
  })

  // Notion has no token that can only read, and a folder has no credential: what is promised is what Kuroko does.
  it("promise nothing of what a credential can do where it can do more than read", () => {
    const notion = guides.find(({ source }) => source === "notion")
    const said = [notion?.intro, ...(notion?.steps.flatMap(({ words }) => words) ?? []), ...(notion?.connect.words ?? [])].join(" ")
    expect(said).not.toMatch(/read-only|only reads|can't write|cannot write/)
    expect(SOURCES_IN_WORDS).toContain("Kuroko only reads: it writes nothing back to any of them.")
    expect(SOURCES_IN_WORDS).not.toMatch(/credential[^.]*only reads/)
  })

  // The client is made under the account that is signed in: under another one, the sign-in from Kuroko finds no such client.
  it("has Google's begin with the account to be signed in to, and say where the file holds the client", () => {
    const google = guides.find(({ source }) => source === "google")
    expect(google?.steps[0].words[0]).toBe(
      "First be signed in, in your browser, to the Google account whose calendar Kuroko should read, and to no other."
    )
    expect(google?.connect.words[0]).toBe(
      "The file holds the client ID as installed.client_id, and the client secret as installed.client_secret."
    )
  })
})

describe("how the list of sources marks one", () => {
  /** An account of Slack connected with nothing wrong, read from the start as far as the core can tell. */
  const reading = (fraction: number | null, leftMs: number | null): Source => account("slack", true, { reading: { fraction, leftMs } })
  /** An account of Slack connected with nothing wrong, read through, whose reading is being made searchable. */
  const preparing = (fraction: number, leftMs: number | null, held: "meeting" | null = null): Source =>
    account("slack", true, { preparing: { fraction, leftMs, held } })
  const stand = (accounts: Source[]): Standing | null => guideStateInWords("slack", accounts, NOW)

  it("is not at all while no account of it is connected", () => {
    expect(guideStateInWords("slack", [account("github", true)], NOW)).toBeNull()
  })

  it("is what is left to do, in the word Settings has for it, while none of its accounts is connected with nothing wrong", () => {
    expect(guideStateInWords("slack", [account("slack", false)], NOW)).toEqual({ words: "Finish setting up", mark: "none" })
    expect(guideStateInWords("slack", [account("slack", true, { status: "paused" })], NOW)).toEqual({ words: "Paused", mark: "none" })
  })

  it("is that it is connected once one is, and how many when several are", () => {
    expect(guideStateInWords("slack", [account("slack", true), account("slack", false)], NOW)).toEqual({ words: "Connected", mark: "well" })
    expect(guideStateInWords("slack", [account("slack", true), account("slack", true)], NOW)).toEqual({
      words: "2 connected",
      mark: "well"
    })
    expect(guideStateInWords("google", [account("google", false)], NOW)).toEqual({ words: "Connected", mark: "well" })
  })

  it("is that it is being read while an account connected with nothing wrong is read from the start, with the time left once known", () => {
    expect(stand([reading(0.42, 480_000)])).toEqual({ words: "Reading, about 8 minutes left", mark: "well" })
    expect(stand([reading(0.42, null)])).toEqual({ words: "Reading, 42% done", mark: "well" })
    expect(stand([reading(null, null)])).toEqual({ words: "Reading", mark: "well" })
    expect(stand([reading(0.42, null), account("slack", true)])).toEqual({ words: "Reading, 42% done", mark: "well" })
  })

  it("is the longest time left of several accounts read from the start, and no share of them, once each one's is known", () => {
    expect(stand([reading(0.42, 480_000), reading(0.1, 7_200_000)])).toEqual({ words: "Reading, about 2 hours left", mark: "well" })
    expect(stand([reading(0.42, 480_000), reading(0.1, null)])).toEqual({ words: "Reading", mark: "well" })
  })

  it("is that it gets ready for search once the reads are over, with the longest time left once each one's is known", () => {
    expect(stand([preparing(0.4, 120_000)])).toEqual({ words: "Getting ready for search, about 2 minutes left", mark: "well" })
    expect(stand([preparing(0.4, null)])).toEqual({ words: "Getting ready for search, 40% done", mark: "well" })
    expect(stand([preparing(0.4, 120_000), preparing(0.1, 600_000)])).toEqual({
      words: "Getting ready for search, about 10 minutes left",
      mark: "well"
    })
    expect(stand([preparing(0.4, 120_000), preparing(0.1, null)])).toEqual({ words: "Getting ready for search", mark: "well" })
  })

  it("is that getting ready for search is paused while all of it waits, and that it reads while any account is still read", () => {
    expect(stand([preparing(0.4, null, "meeting"), preparing(0.1, null, "meeting")])).toEqual({
      words: "Getting ready for search, paused",
      mark: "well"
    })
    expect(stand([preparing(0.4, 120_000), reading(0.42, null)])).toEqual({ words: "Reading, 42% done", mark: "well" })
  })

  // Settings says of such an account that its credential was refused: the list never calls it connected.
  it("is that it needs attention while an account's credential was refused or its reading fails, whatever the others", () => {
    const attention = { words: "Needs attention", mark: "wrong" }
    expect(guideStateInWords("slack", [account("slack", true, REFUSED)], NOW)).toEqual(attention)
    expect(guideStateInWords("slack", [account("slack", true, { status: "error" })], NOW)).toEqual(attention)
    expect(guideStateInWords("slack", [account("slack", true), account("slack", true, REFUSED)], NOW)).toEqual(attention)
    expect(stand([reading(0.42, 480_000), account("slack", true, REFUSED)])).toEqual(attention)
  })
})

describe("what a source's page says once Kuroko holds a credential for it", () => {
  const said = (source: "slack" | "google" | "localfs", ...accounts: Source[]) => connectionInWords(source, "Slack", accounts, NOW)

  it("is nothing while it holds none", () => {
    expect(said("slack")).toBeNull()
  })

  // The shell makes the account before the source was asked anything: a mistyped token is listed like a good one until its check.
  it("is that the credential is being checked until its source has answered, and never yet that it is connected", () => {
    const checking = { words: "Kuroko has the credential and is checking it.", mark: "none" }
    expect(said("slack", account("slack", false))).toEqual(checking)
    expect(said("slack", account("slack", false, { checking: true }))).toEqual(checking)
    expect(said("slack", account("slack", false, { ...checked(), checking: true }))).toEqual(checking)
  })

  it("is that it is connected once a check found nothing wrong, for an account that is not set up yet as well", () => {
    expect(said("slack", account("slack", false, checked()))).toEqual({ words: "Slack is connected.", mark: "well" })
    expect(said("slack", account("slack", true, REFUSED), account("slack", false, checked()))?.mark).toBe("well")
  })

  it("is that the check found a problem while every account's credential was refused", () => {
    expect(said("slack", account("slack", false, REFUSED))).toEqual({
      words: "The credential's check found a problem: the row below says what.",
      mark: "wrong"
    })
    expect(said("slack", account("slack", false, checked("forbidden")))?.mark).toBe("wrong")
  })

  // A sign-in made the account with a grant Google had just given: no check has to come first.
  it("is that an account a sign-in made is connected from the start, until a check refuses it", () => {
    expect(said("google", account("google", false))?.mark).toBe("well")
    expect(said("google", account("google", false, REFUSED))?.mark).toBe("wrong")
  })

  it("is said of a folder in its own words: that it is being checked, or cannot be read yet", () => {
    expect(said("localfs", account("localfs", false))).toEqual({ words: "Kuroko is checking the folder.", mark: "none" })
    expect(said("localfs", account("localfs", false, checked("forbidden")))).toEqual({
      words: "Kuroko can't read the folder yet: its row below says why.",
      mark: "wrong"
    })
    expect(said("localfs", account("localfs", false, checked()))?.mark).toBe("well")
  })
})

describe("how a source's page marks its steps", () => {
  // Slack's: a page to open, then a step done on that page, which has no button of its own.
  const SLACK = [{ open: { link: "slack-app", label: "Open Slack" } }, {}] as const
  const CHECKING = { words: "Kuroko has the credential and is checking it.", mark: "none" } as const
  const REFUSED_LINE = { words: "The credential's check found a problem: the row below says what.", mark: "wrong" } as const
  const CONNECTED = { words: "Slack is connected.", mark: "well" } as const

  it("starts on the first step, with every other ahead", () => {
    expect(sourceStepStates(SLACK, 0, null, false)).toEqual({ steps: ["current", "ahead"], connect: "ahead", choose: "ahead" })
  })

  // Nothing tells the guide that a step without a button was done: it is to do together with the step after it.
  it("goes on once a page was opened, to the step that has no button and the one after it together", () => {
    expect(sourceStepStates(SLACK, 1, null, false)).toEqual({ steps: ["done", "current"], connect: "current", choose: "ahead" })
  })

  it("marks the step that connects alone while the credential is checked, and while its check found a problem", () => {
    for (const reached of [0, 1]) {
      expect(sourceStepStates(SLACK, reached, CHECKING, false)).toEqual({ steps: ["done", "done"], connect: "current", choose: "ahead" })
      expect(sourceStepStates(SLACK, reached, REFUSED_LINE, false)).toEqual({
        steps: ["done", "done"],
        connect: "current",
        choose: "ahead"
      })
    }
  })

  it("goes on to choosing what to read once the source took the credential, and is done once that was chosen", () => {
    expect(sourceStepStates(SLACK, 1, CONNECTED, false)).toEqual({ steps: ["done", "done"], connect: "done", choose: "current" })
    expect(sourceStepStates(SLACK, 1, CONNECTED, true)).toEqual({ steps: ["done", "done"], connect: "done", choose: "done" })
  })

  it("starts on the step that connects where nothing is to do at the source, as for a folder", () => {
    expect(sourceStepStates([], 0, null, false)).toEqual({ steps: [], connect: "current", choose: "ahead" })
  })

  it("never marks more than the step to do now and one without a button before it", () => {
    for (const guide of sourceGuides()) {
      for (let reached = 0; reached <= guide.steps.length; reached++) {
        for (const connection of [null, CHECKING, REFUSED_LINE, CONNECTED]) {
          const marks = sourceStepStates(guide.steps, reached, connection, false)
          const current = [...marks.steps, marks.connect, marks.choose].filter((state) => state === "current").length
          const withoutButton = guide.steps.filter(({ open }) => open === undefined).length
          expect([guide.source, reached, current <= 1 + withoutButton]).toEqual([guide.source, reached, true])
        }
      }
    }
  })
})

describe("the shortcuts the guide sets", () => {
  it("are those worth having from the first day, in the order General lists them", () => {
    expect(SETUP_SHORTCUT_ROWS.map(({ action }) => action)).toEqual(["toggleAll", "listen", "chat", "screenshot"])
    expect(SETUP_SHORTCUT_ROWS.every((row) => SHORTCUT_ROWS.includes(row))).toBe(true)
  })

  // Asking about the screen sends a picture of it at each press: its keys are the user's alone to choose.
  it("are suggested for three of them, each keys the recorder writes and no two alike, and never for asking about the screen", () => {
    const suggested = Object.entries(SUGGESTED_SHORTCUTS)
    expect(suggested.map(([action]) => action).sort()).toEqual(["chat", "listen", "toggleAll"])
    expect(suggested.every(([, keys]) => isShortcut(keys))).toBe(true)
    expect(new Set(suggested.map(([, keys]) => keys)).size).toBe(suggested.length)
  })

  it("are every suggestion, where no action has keys", () => {
    expect(suggestedFor(DEFAULT_SHORTCUTS)).toEqual(SUGGESTED_SHORTCUTS)
  })

  it("leave an action's own keys as they are", () => {
    expect(suggestedFor({ ...DEFAULT_SHORTCUTS, chat: "Control+Alt+J" })).toEqual({ toggleAll: "Control+Alt+H", listen: "Control+Alt+L" })
  })

  // Two actions with the same keys would leave one of them without: the shell binds a shortcut once.
  it("leave out a suggestion whose keys another action has", () => {
    expect(suggestedFor({ ...DEFAULT_SHORTCUTS, screenshot: "Control+Alt+H" })).toEqual({ chat: "Control+Alt+A", listen: "Control+Alt+L" })
  })

  it("are none once each suggested action has keys", () => {
    expect(suggestedFor({ ...DEFAULT_SHORTCUTS, ...SUGGESTED_SHORTCUTS })).toEqual({})
  })
})
