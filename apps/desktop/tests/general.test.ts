import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { SECRET_NAMES, STT_PROVIDER_NAME_SCHEMA, WINDOW_SETTING_CHANGES_SCHEMA, type SecretName } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  bluetoothNoteInWords,
  CAPTURE_HIDING_SWITCH,
  captureHidingInWords,
  LOGIN_SWITCH,
  loginItemInWords,
  loginSwitch,
  microphoneAccessInWords,
  microphoneChoices,
  microphoneListInWords,
  SHORTCUT_ROWS,
  shortcutNoteInWords,
  shortcutProblemInWords,
  STT_CHOICES,
  sttChoiceLabel,
  sttChoiceOf,
  sttNoteInWords,
  sttSettingOf,
  takenBy
} from "../src/renderer/lib/general"
import { heldKeys } from "../src/renderer/lib/keys"
import {
  DEFAULT_SHORTCUTS,
  type LoginItemState,
  type Microphone,
  type MicrophoneAccess,
  type MicrophonesReply,
  type Shortcuts
} from "../src/shared/types"

/** Words that promise what macOS does not give: that nobody can see Kuroko, or that it was made sure of. */
const PROMISES = /invisib|undetect|verif|nobody can|no one can|can't be seen|cannot be seen/i
/** Every form of "hide": the switch asks macOS, and what captures with ScreenCaptureKit still sees the windows. */
const HIDING = /\bhid(e|es|den|ing)\b/i

describe("the switch that asks macOS to leave Kuroko out of screen captures", () => {
  // Pinned whole: a change of these words is a change of this test.
  it("is labelled, and says what it does on and off, in these words", () => {
    expect(CAPTURE_HIDING_SWITCH).toBe("Ask macOS to leave Kuroko out of screen captures")
    expect(captureHidingInWords(true)).toBe(
      "On: Kuroko asks macOS to leave its windows out of screenshots, screen recordings and screen sharing. An app that captures the screen with Apple's ScreenCaptureKit still captures them, and Kuroko can't tell which apps do: don't count on the others in a call not seeing Kuroko."
    )
    expect(captureHidingInWords(false)).toBe(
      "Off: Kuroko's windows show in screenshots, screen recordings and screen sharing like any other window."
    )
  })

  it("says while it is on that an app capturing with ScreenCaptureKit still captures the windows", () => {
    expect(captureHidingInWords(true)).toContain("ScreenCaptureKit")
  })

  it("promises nothing macOS does not give, and never says that Kuroko is hidden", () => {
    for (const words of [CAPTURE_HIDING_SWITCH, captureHidingInWords(true), captureHidingInWords(false)]) {
      expect(words).not.toMatch(PROMISES)
      expect(words).not.toMatch(HIDING)
    }
    // The name a report gave the control would be refused as its label.
    expect("Hide Kuroko from screen sharing").toMatch(HIDING)
  })
})

/** Everything macOS can say of the login item, and what a run from the source tree says in its place. */
const LOGIN_ITEM_STATES: LoginItemState[] = ["enabled", "not-registered", "requires-approval", "not-found", "not-packaged"]

describe("the switch that asks macOS to start Kuroko at login", () => {
  it("says where to allow Kuroko while macOS waits for the user", () => {
    for (const place of ["System Settings", "General", "Login Items & Extensions"]) {
      expect(loginItemInWords("requires-approval")).toContain(place)
    }
    expect(loginItemInWords("requires-approval")).toBe(
      "macOS waits for you to allow it: open System Settings → General → Login Items & Extensions, and switch Kuroko on there."
    )
  })

  it("says where to look when macOS could not find Kuroko's login item", () => {
    for (const place of ["System Settings", "Login Items & Extensions"]) expect(loginItemInWords("not-found")).toContain(place)
    expect(loginItemInWords("not-found")).toBe(
      "macOS could not find Kuroko's login item, so Kuroko does not start at login. Check System Settings → General → Login Items & Extensions."
    )
  })

  // An item that waits for the user's approval is one the switch asked for: it shows on, and the words say where to allow it.
  it("is on while macOS starts Kuroko at login or waits for the user to allow it, and can be flipped in the installed app alone", () => {
    expect(Object.fromEntries(LOGIN_ITEM_STATES.map((state) => [state, loginSwitch(state)]))).toEqual({
      enabled: { on: true, enabled: true },
      "not-registered": { on: false, enabled: true },
      "requires-approval": { on: true, enabled: true },
      "not-found": { on: false, enabled: true },
      "not-packaged": { on: false, enabled: false }
    })
  })

  it("says something of its own for each state of the login item", () => {
    expect(new Set(LOGIN_ITEM_STATES.map(loginItemInWords)).size).toBe(LOGIN_ITEM_STATES.length)
  })
})

/** The keys a row knows of when the core says it holds these and no other. */
function holding(...held: SecretName[]): ReadonlySet<SecretName> | null {
  return heldKeys({ secrets: SECRET_NAMES.map((name) => ({ name, set: held.includes(name) })) })
}

/** The keys of both speech-to-text providers and of both model providers. */
const EVERY_KEY = holding(...SECRET_NAMES)
/** What is said last under every choice. */
const WHEN_IT_COUNTS =
  "A change counts from the next meeting, or when a paused one resumes. Audio never goes to another provider by itself."
/** An address on this Mac that a setting gives a provider in place of its own, as a stand-in's. */
const STAND_IN = "ws://127.0.0.1:4410/listen"

describe("the choice of the speech-to-text provider", () => {
  it("offers Automatic, then AssemblyAI, then Deepgram", () => {
    expect(STT_CHOICES).toEqual(["automatic", "assemblyai", "deepgram"])
  })

  // The core looks in its own list's order, which its tests hold to the protocol's: the words follow where the audio goes.
  it("looks under Automatic in the order the protocol lists the providers, the order it offers them in", () => {
    const [first, ...others] = STT_PROVIDER_NAME_SCHEMA.options
    expect(STT_CHOICES).toEqual(["automatic", first, ...others])
    expect(sttNoteInWords("automatic", EVERY_KEY, {})[0]).toBe(`A meeting listens with ${sttChoiceLabel(first, null)}.`)
  })

  it("is Automatic while the setting names no provider, and Automatic names none", () => {
    expect(sttChoiceOf(null)).toBe("automatic")
    expect(sttSettingOf("automatic")).toBeNull()
    for (const provider of STT_PROVIDER_NAME_SCHEMA.options) {
      expect(sttChoiceOf(provider)).toBe(provider)
      expect(sttSettingOf(provider)).toBe(provider)
    }
  })

  it("sends for every choice a change the protocol takes from a window", () => {
    for (const choice of STT_CHOICES) {
      expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse({ "stt.provider": sttSettingOf(choice) }).success).toBe(true)
    }
  })
})

describe("what each choice of the speech-to-text provider is called", () => {
  it("is the provider and whether its key is saved, or its name alone while the core has not said which keys it holds", () => {
    expect(sttChoiceLabel("deepgram", holding("deepgram.apiKey"))).toBe("Deepgram: key saved")
    expect(sttChoiceLabel("assemblyai", holding("deepgram.apiKey"))).toBe("AssemblyAI: no key saved")
    expect(sttChoiceLabel("assemblyai", null)).toBe("AssemblyAI")
    expect(STT_CHOICES.map((choice) => sttChoiceLabel(choice, holding("assemblyai.apiKey")))).toEqual([
      "Automatic: AssemblyAI if its key is saved, else Deepgram",
      "AssemblyAI: key saved",
      "Deepgram: no key saved"
    ])
  })

  it("is for Automatic the order it looks in, whatever keys are saved", () => {
    for (const held of [EVERY_KEY, holding(), null]) {
      expect(sttChoiceLabel("automatic", held)).toBe("Automatic: AssemblyAI if its key is saved, else Deepgram")
    }
  })
})

describe("what is said under the choice of the speech-to-text provider", () => {
  it("names the provider chosen, which a meeting listens with once its key is saved", () => {
    expect(sttNoteInWords("deepgram", holding("deepgram.apiKey"), {})).toEqual(["A meeting listens with Deepgram.", WHEN_IT_COUNTS])
  })

  // Audio goes only to the provider chosen: the other's key is no way around a missing one.
  it("says that a meeting can't listen with a provider chosen whose key is not saved, whatever the other's key", () => {
    for (const held of [holding(), holding("assemblyai.apiKey", "openai.apiKey")]) {
      expect(sttNoteInWords("deepgram", held, {})).toEqual([
        "No Deepgram key is saved, so a meeting can't listen. Add one under Keys, or choose Automatic.",
        WHEN_IT_COUNTS
      ])
    }
  })

  it("names under Automatic AssemblyAI when both keys are saved, and otherwise the provider whose key is", () => {
    expect(sttNoteInWords("automatic", EVERY_KEY, {})).toEqual(["A meeting listens with AssemblyAI.", WHEN_IT_COUNTS])
    expect(sttNoteInWords("automatic", holding("assemblyai.apiKey"), {})[0]).toBe("A meeting listens with AssemblyAI.")
    expect(sttNoteInWords("automatic", holding("deepgram.apiKey"), {})[0]).toBe("A meeting listens with Deepgram.")
  })

  it("says under Automatic that a meeting can't listen while no speech-to-text key is saved, whatever keys of models are", () => {
    for (const held of [holding(), holding("openai.apiKey", "anthropic.apiKey")]) {
      expect(sttNoteInWords("automatic", held, {})).toEqual([
        "No speech-to-text key is saved, so a meeting can't listen. Add one under Keys.",
        WHEN_IT_COUNTS
      ])
    }
  })

  it("names the address set for the provider a meeting would listen with, chosen or under Automatic, in place of the provider", () => {
    const viaAddress = (provider: string): string =>
      `A meeting's audio goes to the address set for ${provider} in Kuroko's settings, not to ${provider}'s own.`

    expect(sttNoteInWords("deepgram", EVERY_KEY, { deepgram: STAND_IN })).toEqual([viaAddress("Deepgram"), WHEN_IT_COUNTS])
    expect(sttNoteInWords("automatic", EVERY_KEY, { assemblyai: STAND_IN })).toEqual([viaAddress("AssemblyAI"), WHEN_IT_COUNTS])
    expect(sttNoteInWords("automatic", holding("deepgram.apiKey"), { deepgram: STAND_IN })[0]).toBe(viaAddress("Deepgram"))
  })

  it("is not changed by an address set for a provider a meeting would not listen with", () => {
    expect(sttNoteInWords("deepgram", EVERY_KEY, { assemblyai: STAND_IN })[0]).toBe("A meeting listens with Deepgram.")
    expect(sttNoteInWords("automatic", EVERY_KEY, { deepgram: STAND_IN })[0]).toBe("A meeting listens with AssemblyAI.")
    expect(sttNoteInWords("automatic", holding("deepgram.apiKey"), { assemblyai: STAND_IN })[0]).toBe("A meeting listens with Deepgram.")
    // No meeting listens without the key, wherever its audio would have gone.
    expect(sttNoteInWords("deepgram", holding(), { deepgram: STAND_IN })[0]).toBe(
      "No Deepgram key is saved, so a meeting can't listen. Add one under Keys, or choose Automatic."
    )
  })

  it("says nothing of whether a meeting can listen while the core has not said which keys it holds", () => {
    for (const choice of STT_CHOICES) expect(sttNoteInWords(choice, null, { deepgram: STAND_IN })).toEqual([WHEN_IT_COUNTS])
  })
})

// Microphones as a capture window lists them, and the id of one picked earlier that no list here holds.
const BUILT_IN: Microphone = { id: "id-built-in", name: "MacBook Pro Microphone", transport: "built-in", isDefault: true }
const QUOKKA: Microphone = { id: "id-wombat-7", name: "Quokka Desk Mic", transport: "other", isDefault: false }
const AIRPODS: Microphone = { id: "id-airpods", name: "AirPods", transport: "bluetooth", isDefault: false }
const PICKED_EARLIER = "id-picked-earlier"
/** Default, as the row offers it: what a meeting opens when no microphone was picked. */
const DEFAULT_CHOICE = {
  id: "",
  label: "Default: the Mac's input, or its built-in microphone, where the Mac has one, when the input is a Bluetooth headset's"
}
/** What a capture window answers when it could name every microphone. */
function whole(...microphones: Microphone[]): MicrophonesReply {
  return { ok: true, access: "granted", microphones, namesHidden: false }
}
/** The answers that do not say whether a microphone is connected: none yet, a failed one, and one whose names were hidden. */
const NOT_WHOLE: Array<MicrophonesReply | null> = [
  null,
  { ok: false, access: "granted" },
  { ok: true, access: "granted", microphones: [], namesHidden: true }
]

describe("the choice of the microphone", () => {
  it("offers Default first, then each microphone listed, by its name", () => {
    expect(microphoneChoices(whole(BUILT_IN, QUOKKA), "")).toEqual([
      DEFAULT_CHOICE,
      { id: "id-built-in", label: "MacBook Pro Microphone (the Mac's input)" },
      { id: "id-wombat-7", label: "Quokka Desk Mic" }
    ])
  })

  it("offers the microphone picked earlier as that, while no list is in, after a failed one and when the names were hidden", () => {
    for (const reply of NOT_WHOLE) {
      expect(microphoneChoices(reply, PICKED_EARLIER)).toEqual([
        DEFAULT_CHOICE,
        { id: PICKED_EARLIER, label: "The microphone picked earlier" }
      ])
    }
  })

  it("says that the microphone picked earlier is not connected now where a whole list leaves it out", () => {
    const notConnected = { id: PICKED_EARLIER, label: "The microphone picked earlier, not connected now" }
    expect(microphoneChoices(whole(BUILT_IN), PICKED_EARLIER)).toEqual([
      DEFAULT_CHOICE,
      { id: "id-built-in", label: "MacBook Pro Microphone (the Mac's input)" },
      notConnected
    ])
    expect(microphoneChoices(whole(), PICKED_EARLIER)).toEqual([DEFAULT_CHOICE, notConnected])
  })

  it("offers the microphone picked earlier once, by its name, where the list holds it", () => {
    expect(microphoneChoices(whole(BUILT_IN, QUOKKA), QUOKKA.id)).toEqual(microphoneChoices(whole(BUILT_IN, QUOKKA), ""))
  })

  it("adds nothing for Default picked", () => {
    for (const reply of NOT_WHOLE) expect(microphoneChoices(reply, "")).toEqual([DEFAULT_CHOICE])
    expect(microphoneChoices(whole(), "")).toEqual([DEFAULT_CHOICE])
  })
})

describe("what is said of the list of microphones", () => {
  it("is that they are being listed while no answer is in", () => {
    expect(microphoneListInWords(null)).toBe("Listing the microphones…")
  })

  it("is that the list could not be read when none came", () => {
    expect(microphoneListInWords({ ok: false, access: "denied" })).toBe("Kuroko couldn't read the list of microphones. Try again.")
  })

  it("is that only Default can be chosen when the names were hidden", () => {
    expect(microphoneListInWords({ ok: true, access: "granted", microphones: [], namesHidden: true })).toBe(
      "Kuroko could not read the names of this Mac's microphones, so only Default can be chosen."
    )
  })

  it("is that no microphone is connected when a whole list holds none, and nothing when it holds one", () => {
    expect(microphoneListInWords(whole())).toBe("No microphone is connected to this Mac.")
    expect(microphoneListInWords(whole(BUILT_IN))).toBeNull()
  })
})

/** A microphone as the row offers it, when a whole list holds it alone. */
function labelOf(microphone: Microphone): string | undefined {
  return microphoneChoices(whole(microphone), "").find(({ id }) => id === microphone.id)?.label
}

describe("what a microphone listed is called", () => {
  it("is its name, marked when it is a Bluetooth headset's, when it is the Mac's input now, or both", () => {
    expect(labelOf(QUOKKA)).toBe("Quokka Desk Mic")
    expect(labelOf(AIRPODS)).toBe("AirPods (Bluetooth)")
    expect(labelOf(BUILT_IN)).toBe("MacBook Pro Microphone (the Mac's input)")
    expect(labelOf({ ...AIRPODS, isDefault: true })).toBe("AirPods (Bluetooth, the Mac's input)")
  })

  it("carries no mark for a built-in microphone that is not the Mac's input", () => {
    expect(labelOf({ ...BUILT_IN, isDefault: false })).toBe("MacBook Pro Microphone")
  })
})

/** Everything macOS can say of Kuroko's use of the microphone. */
const MICROPHONE_ACCESSES: MicrophoneAccess[] = ["granted", "not-determined", "denied", "restricted", "unknown"]

describe("what is said of whether macOS lets Kuroko use the microphone", () => {
  it("is nothing while it does, or while nothing is known of it", () => {
    expect(microphoneAccessInWords("granted")).toBeNull()
    expect(microphoneAccessInWords("unknown")).toBeNull()
  })

  it("is that macOS has not been asked yet, that it refuses and where to allow Kuroko, or that this Mac's settings forbid it", () => {
    expect(microphoneAccessInWords("not-determined")).toBe("macOS has not been asked yet whether Kuroko may use the microphone.")
    expect(microphoneAccessInWords("denied")).toBe(
      "macOS does not let Kuroko use the microphone. Allow Kuroko in System Settings → Privacy & Security → Microphone, then list again."
    )
    expect(microphoneAccessInWords("restricted")).toBe("This Mac's settings do not let Kuroko use a microphone.")
  })
})

/** What a Bluetooth headset's microphone does to what the user hears. */
const BLUETOOTH_NOTE =
  "While Kuroko listens on a Bluetooth headset's microphone, macOS drops what you hear, the call included, to phone quality."

describe("what is said of the microphone picked", () => {
  it("is what a Bluetooth headset's microphone does to what the user hears, while a listed one is picked", () => {
    expect(bluetoothNoteInWords(AIRPODS.id, whole(BUILT_IN, AIRPODS))).toBe(BLUETOOTH_NOTE)
    expect(bluetoothNoteInWords(AIRPODS.id, whole({ ...AIRPODS, isDefault: true }))).toBe(BLUETOOTH_NOTE)
  })

  // Default opens the built-in microphone, where the Mac has one, when its input is a Bluetooth headset's.
  it("is nothing for Default, even while the Mac's input is a Bluetooth headset's, nor for a built-in or other microphone", () => {
    const listed = whole({ ...BUILT_IN, isDefault: false }, { ...AIRPODS, isDefault: true }, QUOKKA)
    for (const saved of ["", BUILT_IN.id, QUOKKA.id]) expect(bluetoothNoteInWords(saved, listed)).toBeNull()
  })

  it("is nothing for a microphone picked that no list holds, or while no whole list is in", () => {
    expect(bluetoothNoteInWords(PICKED_EARLIER, whole(BUILT_IN, AIRPODS))).toBeNull()
    for (const reply of NOT_WHOLE) expect(bluetoothNoteInWords(AIRPODS.id, reply)).toBeNull()
  })
})

describe("the rows of the global shortcuts", () => {
  it("name each of the nine actions once, in the order the settings hold them, by what it does", () => {
    expect(SHORTCUT_ROWS.map(({ action }) => action)).toEqual(Object.keys(DEFAULT_SHORTCUTS))
    expect(SHORTCUT_ROWS.map(({ label }) => label)).toEqual([
      "Bring back the toolbar",
      "Hide or show Kuroko",
      "Listen, pause or resume",
      "Type a question",
      "Ask about the screen",
      "Move the toolbar left",
      "Move the toolbar right",
      "Move the toolbar up",
      "Move the toolbar down"
    ])
  })
})

/** What the row of the shortcut that asks about the screen says while it has no keys. */
const SCREENSHOT_NOTE = "It sends a picture of your screen to the model that answers."

describe("what is said under a shortcut's row", () => {
  it("is for asking about the screen that it sends a picture of the screen, and once it has keys, that each press of them does", () => {
    expect(shortcutNoteInWords("screenshot", "")).toBe(SCREENSHOT_NOTE)
    expect(shortcutNoteInWords("screenshot", "Control+Alt+S")).toBe(
      "Each press of ⌃⌥S, in any app, sends a picture of your screen to the model that answers."
    )
  })

  it("is nothing for each of the other eight actions, with keys or without", () => {
    const others = SHORTCUT_ROWS.filter(({ action }) => action !== "screenshot")
    expect(others).toHaveLength(8)
    for (const { action } of others) {
      expect(shortcutNoteInWords(action, "")).toBeNull()
      expect(shortcutNoteInWords(action, "Control+Alt+S")).toBeNull()
    }
  })
})

/** The shortcuts of a user who set two of them. */
const TWO_SET: Shortcuts = { ...DEFAULT_SHORTCUTS, toggleAll: "Control+Alt+K", screenshot: "Shift+CommandOrControl+S" }

describe("the action that already has the keys pressed", () => {
  it("is the other action whose shortcut they are", () => {
    expect(takenBy(TWO_SET, "listen", "Control+Alt+K")).toBe("toggleAll")
    expect(takenBy(TWO_SET, "toggleAll", "Shift+CommandOrControl+S")).toBe("screenshot")
  })

  it("is none for keys no action has, nor for the keys the row's own action has", () => {
    expect(takenBy(TWO_SET, "listen", "Control+Alt+L")).toBeNull()
    expect(takenBy(TWO_SET, "toggleAll", "Control+Alt+K")).toBeNull()
  })

  // Every action without a shortcut holds "", which is no keys at all.
  it("is none for no keys", () => {
    expect(takenBy(TWO_SET, "listen", "")).toBeNull()
  })
})

describe("what is said of keys the recorder did not take", () => {
  it("is which modifiers to hold, and why ⌘ will not do without ⌃ or ⌥, that the key can't be used, or which action already has the keys", () => {
    expect(shortcutProblemInWords({ refused: "no_modifier" })).toBe("Hold ⌃ or ⌥ with the key.")
    expect(shortcutProblemInWords({ refused: "no_control_or_option" })).toBe(
      "Hold ⌃ or ⌥ as well: a shortcut takes its keys away from every app while Kuroko runs, and ⌘ with a key is how other apps copy, save and quit."
    )
    expect(shortcutProblemInWords({ refused: "unknown_key" })).toBe("Kuroko can't use that key in a shortcut.")
    expect(shortcutProblemInWords({ refused: "taken", by: "toggleAll", keys: "Control+Alt+K" })).toBe(
      "⌃⌥K is already the shortcut for Hide or show Kuroko."
    )
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
describe("every one of General's texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      CAPTURE_HIDING_SWITCH,
      captureHidingInWords(true),
      captureHidingInWords(false),
      LOGIN_SWITCH,
      ...LOGIN_ITEM_STATES.map(loginItemInWords),
      sttChoiceLabel("automatic", null),
      ...sttNoteInWords("automatic", holding(), {}),
      ...[...NOT_WHOLE, whole()].flatMap((reply) => microphoneChoices(reply, PICKED_EARLIER).map(({ label }) => label)),
      ...[...NOT_WHOLE, whole()].flatMap((reply) => microphoneListInWords(reply) ?? []),
      ...MICROPHONE_ACCESSES.flatMap((access) => microphoneAccessInWords(access) ?? []),
      BLUETOOTH_NOTE,
      ...SHORTCUT_ROWS.map(({ label }) => label),
      SCREENSHOT_NOTE,
      shortcutProblemInWords({ refused: "no_modifier" }),
      shortcutProblemInWords({ refused: "no_control_or_option" }),
      shortcutProblemInWords({ refused: "unknown_key" }),
      // The others name a provider, a microphone, keys or an action, so the list holds them as they are written.
      "{name} (Bluetooth)",
      "{name} (the Mac's input)",
      "{name} (Bluetooth, the Mac's input)",
      "{provider}: key saved",
      "{provider}: no key saved",
      "No {provider} key is saved, so a meeting can't listen. Add one under Keys, or choose Automatic.",
      "A meeting listens with {provider}.",
      "A meeting's audio goes to the address set for {provider} in Kuroko's settings, not to {provider}'s own.",
      "Each press of {keys}, in any app, sends a picture of your screen to the model that answers.",
      "{keys} is already the shortcut for {action}.",
      // Written in the section itself.
      "General",
      "Screen capture",
      "Start at login",
      "Kuroko couldn't change that. Try again.",
      "Speech-to-text",
      "Speech-to-text provider",
      "Microphone",
      "List again",
      "Allow the microphone",
      "A change during a meeting starts its capture again on the microphone chosen.",
      "Shortcuts",
      "A shortcut works in every app while Kuroko runs, and takes its keys away from all of them. None is set until you set one.",
      "None",
      "Record",
      "Clear",
      "Press the keys, or Esc to stop",
      "Another app already uses these keys, so this shortcut does nothing.",
      "Kuroko couldn't save that shortcut. Try again."
    ]

    for (const text of told) expect(listed).toContain(text)
  })
})
