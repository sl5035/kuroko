import { once } from "node:events"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import { answerLinear } from "@kuroko/core/linear-stand-in"
import { answerSlack } from "@kuroko/core/slack-stand-in"
import { SLACK_WORKSPACE } from "@kuroko/core/slack-workspace"
import { loadRecordedSource, type RecordedExchange, type RecordedResponse, type StagedReplies } from "@kuroko/core/testing"
import { SETTINGS } from "@kuroko/protocol"
import { describe, expect, it, onTestFinished } from "vitest"
import { WebSocket } from "ws"
import { openedWithStandInKey, sealedWithStandInKey } from "../e2e/support/keychain"
import { launchEnvironment, launches } from "../e2e/support/launches"
import { linearStandInServer } from "../e2e/support/linearServer"
import { heardAs, toneWav, UNSANDBOXED_AUDIO_SERVICE } from "../e2e/support/microphone"
import { LISTED_MODELS, scriptedModelServer } from "../e2e/support/modelServer"
import { modulesLoaded } from "../e2e/support/modulesLoaded"
import { filesHolding } from "../e2e/support/scan"
import { SHORTCUTS_IN_TEST, type ShortcutsInTest } from "../e2e/support/shortcuts"
import { slackStandInServer } from "../e2e/support/slackServer"
import { scriptedSttServer, soundOf, type Sound } from "../e2e/support/sttServer"
import { Framer } from "../src/capture/framer"
import { OUTPUT_RATE_HZ, Resampler } from "../src/capture/resampler"
import { Logger } from "../src/main/services/logger"
import { stoppedAfterTest } from "./stoppedAfterTest"

// The tests of the whole app cannot hear behind a locked screen, so what they would check of the sound is checked
// here as well, on what the capture's own resampler and framer make of the file the stand-in microphone plays.
const FILE_RATE_HZ = 44_100
const WAV_HEADER_BYTES = 44
/** What Chromium's stand-in microphone takes of a file at a time: 10 ms at its own rate, which is the file's. */
const STAND_IN_BUFFER_FRAMES = 441
/** A block of the audio thread. */
const BLOCK = 128

/** The file's tone as the audio thread hands it on, between -1 and 1: played round and round for `seconds`, at the file's rate. */
function filePlayed(seconds: number): Float32Array {
  const wav = toneWav()
  const read = (index: number): number => wav.readInt16LE(WAV_HEADER_BYTES + 2 * (index % FILE_RATE_HZ)) / 32_768
  return Float32Array.from({ length: seconds * FILE_RATE_HZ }, (_, index) => read(index))
}

/** The samples of the frames the capture makes of sound it is told came at `toldHz`, as its page makes them. */
function captured(sound: ArrayLike<number>, toldHz: number, asBlock = (samples: Float32Array): ArrayLike<number> => samples): Int16Array {
  const resampler = new Resampler(toldHz)
  const framer = new Framer()
  const samples: number[] = []
  for (let at = 0; at + BLOCK <= sound.length; at += BLOCK) {
    const block = Float32Array.from({ length: BLOCK }, (_, index) => sound[at + index])
    for (const frame of framer.push(resampler.push(asBlock(block)), (at * OUTPUT_RATE_HZ) / toldHz)) samples.push(...frame.samples)
  }
  return Int16Array.from(samples)
}

/** The last second of samples at 16 kHz, measured as a provider that reads them at that rate would. */
function lastSecond(samples: Int16Array): Sound {
  return soundOf(samples.subarray(-OUTPUT_RATE_HZ), OUTPUT_RATE_HZ)
}

/** Samples as the bytes a stream is sent: 16 bits each, the low byte first. */
function bytesOf(samples: Int16Array): Buffer {
  const bytes = Buffer.alloc(samples.length * 2)
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2))
  return bytes
}

describe("the file the stand-in microphone plays", () => {
  // Chromium's stand-in plays at 44.1 kHz and takes a file 10 ms at a time. Where a file ends inside such a step, as one
  // of another rate does too, it fills the rest with silence: the tone then comes round with a gap, and measures a higher pitch.
  it("has the stand-in microphone's own rate and fills its buffers whole, so that it comes round with no gap", () => {
    const wav = toneWav()
    const frames = (wav.length - WAV_HEADER_BYTES) / 2

    expect({ channels: wav.readUInt16LE(22), rateHz: wav.readUInt32LE(24), bits: wav.readUInt16LE(34) }).toEqual({
      channels: 1,
      rateHz: 44_100,
      bits: 16
    })
    expect(frames % STAND_IN_BUFFER_FRAMES).toBe(0)
  })
})

describe("what a provider is sent, measured", () => {
  it("is the stand-in microphone's tone when the capture made its frames of the file at the file's rate", () => {
    const sound = lastSecond(captured(filePlayed(3), FILE_RATE_HZ))

    expect(sound.hertz).toBeGreaterThan(439)
    expect(sound.hertz).toBeLessThan(441)
    expect(sound.peak).toBeGreaterThan(7_900)
    expect(sound.peak).toBeLessThan(8_100)
    expect(heardAs(sound)).toBe("the tone")
  })

  it("is not the tone when the capture was told another rate than the sound came at: the pitch moves", () => {
    const fast = lastSecond(captured(filePlayed(3), 48_000))
    const at48000 = Float32Array.from(
      { length: 3 * 48_000 },
      (_, index) => (8_000 / 32_768) * Math.sin((2 * Math.PI * 440 * index) / 48_000)
    )
    const slow = lastSecond(captured(at48000, 44_100))

    expect(Math.round(slow.hertz)).toBe(404)
    expect(Math.round(fast.hertz)).toBe(479)
    expect(heardAs(slow)).toBe(`peak ${slow.peak}, 404 Hz`)
    expect(heardAs(fast)).toBe(`peak ${fast.peak}, 479 Hz`)
  })

  it("is not the tone when it is silence", () => {
    const sound = lastSecond(captured(new Float32Array(3 * FILE_RATE_HZ), FILE_RATE_HZ))

    expect(sound).toEqual({ peak: 0, hertz: 0 })
    expect(heardAs(sound)).toBe("peak 0, 0 Hz")
  })

  it("is not the tone when its samples are scaled wrongly: more than 2.5 times as loud as the file, or less than 2.5 times as quiet", () => {
    const tone = captured(filePlayed(3), FILE_RATE_HZ)
    const scaled = (by: number): string => heardAs(lastSecond(tone.map((sample) => Math.round(sample * by))))

    expect([scaled(2.4), scaled(1 / 2.4)]).toEqual(["the tone", "the tone"])
    expect(scaled(2.6)).toMatch(/^peak 2\d{4}, 440 Hz$/)
    expect(scaled(1 / 2.6)).toMatch(/^peak 3\d{3}, 440 Hz$/)
    // A sample left between -1 and 1, as the audio thread hands it on, is all but silence in 16 bits.
    expect(heardAs(lastSecond(tone.map((sample) => Math.sign(sample))))).toBe("peak 1, 440 Hz")
  })

  it("is not the tone when the frame of the audio clock a block begins with is read as a sample", () => {
    let frame = 0
    const withItsFrame = (samples: Float32Array): number[] => [(frame += BLOCK), ...samples]

    expect(heardAs(lastSecond(captured(filePlayed(3), FILE_RATE_HZ, withItsFrame)))).not.toBe("the tone")
  })

  it("has no pitch for no samples, and counts a change of sign once across samples that are zero", () => {
    expect(soundOf(new Int16Array(0), OUTPUT_RATE_HZ)).toEqual({ peak: 0, hertz: 0 })
    // Two changes of sign in eight samples, read at 8 Hz: one period a second.
    expect(soundOf(Int16Array.of(5, 0, 0, -7, -2, 0, 3, 3), 8)).toEqual({ peak: 7, hertz: 1 })
  })
})

// Only a test of the whole app, on a Mac that is not locked, shows that Electron acts on the module. What it asks for is run here.
describe("the module a launch on the stand-in microphone has Electron load first", () => {
  /** Runs the module on a stand-in for Electron's command line, and gives the features that are disabled once it has run. */
  function disabledAfter(switches: Map<string, string>): string | undefined {
    const commandLine = {
      // Electron answers with no text for a switch that is not set.
      getSwitchValue: (name: string): string => switches.get(name) ?? "",
      appendSwitch: (name: string, value: string): void => void switches.set(name, value)
    }
    vm.runInNewContext(UNSANDBOXED_AUDIO_SERVICE, {
      require: (name: string) => (name === "electron" ? { app: { commandLine } } : undefined)
    })
    return switches.get("disable-features")
  }

  it("adds the audio service's sandbox to the features Playwright's loader disabled, and takes none of them back", () => {
    const afterTheLoader = new Map([
      ["disable-features", "PaintHolding,MediaRouter"],
      ["enable-features", "CDPScreenshotNewSurface"]
    ])

    expect(disabledAfter(afterTheLoader)).toBe("PaintHolding,MediaRouter,AudioServiceSandbox")
    expect(afterTheLoader.get("enable-features")).toBe("CDPScreenshotNewSurface")
  })

  it("disables that feature alone where none was disabled before", () => {
    expect(disabledAfter(new Map())).toBe("AudioServiceSandbox")
  })
})

// Only a test of the whole app shows that the app's own shortcuts reach the module. What it does in their place is run here.
describe("the module that keeps the app's global shortcuts off this Mac", () => {
  /** As much of Electron's global shortcuts as the module puts something of its own in place of. */
  interface GlobalShortcuts {
    register(accelerator: string, run: () => void): boolean
    unregisterAll(): void
    setSuspended(suspended: boolean): void
  }

  /** Runs the module on a plain stand-in for Electron's global shortcuts, and gives that and the global object it left its own on. */
  function loaded(): { globalShortcut: GlobalShortcuts; inTest: ShortcutsInTest } {
    const globalShortcut = {} as GlobalShortcuts
    const global = { require: (name: string) => (name === "electron" ? { globalShortcut } : undefined) }
    vm.runInNewContext(SHORTCUTS_IN_TEST, global)
    return { globalShortcut, inTest: global as unknown as ShortcutsInTest }
  }

  it("keeps what the app registers for the test to press, until the app lets every shortcut go", () => {
    const { globalShortcut, inTest } = loaded()
    let pressed = 0

    expect(globalShortcut.register("Control+Alt+K", () => (pressed += 1))).toBe(true)
    inTest.pressShortcutInTest("Control+Alt+K")
    expect(pressed).toBe(1)
    globalShortcut.unregisterAll()

    expect(() => inTest.pressShortcutInTest("Control+Alt+K")).toThrow("the app has no shortcut registered for Control+Alt+K")
    expect(pressed).toBe(1)
  })

  it("says whether the app holds every shortcut back, and refuses a registration while it does, as Electron does", () => {
    const { globalShortcut, inTest } = loaded()
    expect(inTest.shortcutsSuspendedInTest).toBe(false)

    globalShortcut.setSuspended(true)
    expect(inTest.shortcutsSuspendedInTest).toBe(true)
    expect(globalShortcut.register("Control+Alt+K", () => {})).toBe(false)
    expect(() => inTest.pressShortcutInTest("Control+Alt+K")).toThrow("the app has no shortcut registered for Control+Alt+K")

    globalShortcut.setSuspended(false)
    expect(inTest.shortcutsSuspendedInTest).toBe(false)
    expect(globalShortcut.register("Control+Alt+K", () => {})).toBe(true)
  })
})

describe("the scripted provider", () => {
  /** Opens a stream as a core does, and gives what sends it audio and waits for the provider's answer to each second of it. */
  async function streamTo(url: string, headers: Record<string, string>) {
    const socket = new WebSocket(url, { headers })
    onTestFinished(() => socket.terminate())
    let answered = 0
    let told = (): void => {}
    const messages: unknown[] = []
    socket.on("message", (data) => {
      answered += 1
      messages.push(JSON.parse(String(data)))
      told()
    })
    await once(socket, "open")
    return {
      /** What the provider has said to this stream so far. */
      said: (): unknown[] => [...messages],
      /** Resolves once the provider has said one more thing to this stream. */
      nextSaid: (): Promise<void> => new Promise((resolve) => (told = resolve)),
      /** Sends a control message as a core does, as JSON text. */
      ask: (message: object): void => socket.send(JSON.stringify(message)),
      /** Cuts the stream off as a core that is killed does, and resolves once it has closed. */
      async cutOff(): Promise<void> {
        const closed = once(socket, "close")
        socket.terminate()
        await closed
      },
      /** Sends the samples in messages of 100 ms. The provider answers each full second, so its answers say how far it has read. */
      async send(samples: Int16Array, seconds: number): Promise<void> {
        const bytes = bytesOf(samples)
        for (let from = 0; from < bytes.length; from += 3_200) socket.send(bytes.subarray(from, from + 3_200))
        while (answered < seconds) await new Promise<void>((resolve) => (told = resolve))
      }
    }
  }

  it("keeps what each stream was opened with, and measures the last second it was sent at the rate its request gave", async () => {
    const { stt } = await stoppedAfterTest(scriptedSttServer(), ({ close }) => close())
    const tone = captured(filePlayed(3), FILE_RATE_HZ).subarray(-OUTPUT_RATE_HZ)

    const asACore = await streamTo(`${stt.url}/?encoding=linear16&sample_rate=16000&model=nova-3`, { Authorization: "Token made-up-key" })
    // A second of silence, then a second of the tone: only the last second is measured.
    await asACore.send(Int16Array.of(...new Int16Array(OUTPUT_RATE_HZ), ...tone), 2)
    const bare = await streamTo(stt.url, {})
    await bare.send(tone, 1)

    const [first, second] = stt.streams()
    expect(first).toMatchObject({
      authorization: "Token made-up-key",
      parameters: { encoding: "linear16", sample_rate: "16000", model: "nova-3" }
    })
    expect(heardAs(first.lastSecond)).toBe("the tone")
    // A stream that does not say at which rate its samples are to be read has sent no tone a provider could hear.
    expect(second).toMatchObject({ authorization: null, parameters: {} })
    expect(heardAs(second.lastSecond)).not.toBe("the tone")
    expect(stt.heard()).toEqual({ streams: 2, audioBytes: 3 * 2 * OUTPUT_RATE_HZ })
  })

  // A meeting that is carried on by the core started in a killed core's place has two streams, of which one has closed.
  it("goes on listing a stream that was cut off, and says its words to the stream opened after it from that stream's own start", async () => {
    const { stt } = await stoppedAfterTest(scriptedSttServer(), ({ close }) => close())
    const key = { Authorization: "Token made-up-key" }
    const cutOff = await streamTo(stt.url, key)
    const heardByTheFirst = cutOff.nextSaid()
    stt.say("the quokka ships", "final")
    await heardByTheFirst
    await cutOff.cutOff()
    const opened = await streamTo(stt.url, key)
    const heardByTheSecond = opened.nextSaid()
    stt.say("on friday", "final")
    await heardByTheSecond

    expect(stt.heard().streams).toBe(2)
    expect(stt.streams()).toMatchObject([{ authorization: "Token made-up-key" }, { authorization: "Token made-up-key" }])
    expect(cutOff.said()).toMatchObject([{ channel: { alternatives: [{ transcript: "the quokka ships" }] } }])
    // The first stream's line ended half a second into that stream. The second stream's begins where its own audio does.
    const line = { transcript: "on friday", words: [{ word: "on", start: 0.1 }, { word: "friday" }] }
    expect(opened.said()).toMatchObject([{ type: "Results", is_final: true, speech_final: true, channel: { alternatives: [line] } }])
  })

  it("keeps each list of key terms a stream asks it to listen for, in order, and answers each as Deepgram does", async () => {
    const { stt } = await stoppedAfterTest(scriptedSttServer(), ({ close }) => close())
    const asked = await streamTo(stt.url, { Authorization: "Token made-up-key" })
    const silent = await streamTo(stt.url, { Authorization: "Token made-up-key" })
    const first = asked.nextSaid()
    asked.ask({ type: "Configure", keyterms: ["Priya Raman", "billing migration"] })
    await first
    const second = asked.nextSaid()
    asked.ask({ type: "Configure", keyterms: [] })
    await second

    expect(stt.streams().map((stream) => stream.keyterms)).toEqual([[["Priya Raman", "billing migration"], []], []])
    expect(asked.said()).toEqual([
      { type: "ConfigureSuccess", keyterms: ["Priya Raman", "billing migration"] },
      { type: "ConfigureSuccess", keyterms: [] }
    ])
    expect(silent.said()).toEqual([])
  })

  it("measures a stream that was told half the rate an octave down", async () => {
    const { stt } = await stoppedAfterTest(scriptedSttServer(), ({ close }) => close())
    const stream = await streamTo(`${stt.url}/?encoding=linear16&sample_rate=8000`, { Authorization: "Token made-up-key" })
    await stream.send(captured(filePlayed(3), FILE_RATE_HZ).subarray(-OUTPUT_RATE_HZ), 1)

    expect(Math.round(stt.streams()[0].lastSecond.hertz)).toBe(220)
  })
})

// A test of the whole app looks for the key it handed over in every file the app leaves, the shell's log among them.
describe("the search of a data folder for a key", () => {
  const KEY = "made-up-key-for-this-search-0123456789"

  /** A data folder whose shell log was handed a line that holds `key`, by the shell's own logger, and has written it. */
  async function folderWhoseLogWasHanded(key: string): Promise<string> {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-scan-"))
    onTestFinished(() => fs.rmSync(folder, { recursive: true, force: true }))
    const log = path.join(folder, "logs", "shell.log")
    new Logger(log, "info", false).info("vault", "key removed", { name: "deepgram.apiKey", value: key })
    while (!fs.existsSync(log) || !fs.readFileSync(log, "utf8").includes("key removed"))
      await new Promise((resolve) => setImmediate(resolve))
    return folder
  }

  it("finds the shell's log once a line of it holds the key, and no file that does not", async () => {
    const folder = await folderWhoseLogWasHanded(KEY)
    fs.writeFileSync(path.join(folder, "vault.json"), "{}")

    expect(filesHolding(folder, KEY)).toEqual([path.join(folder, "logs", "shell.log")])
  })

  // The shell's logger cuts a key of such a shape short, so its log would not be found to hold a key it was handed whole.
  it.each(["sk-made-up-openai-key-for-the-vault-0123456789", "sk-made-up-key-for-the-scripted-model-provider"])(
    "refuses to look for %s, which the shell's log could have been handed and not be found to hold",
    async (key) => {
      const folder = await folderWhoseLogWasHanded(key)

      expect(fs.readFileSync(path.join(folder, "logs", "shell.log"), "utf8")).not.toContain(key)
      expect(() => filesHolding(folder, key)).toThrow(`the shell's logger cuts ${key} short`)
    }
  )
})

// A test of the whole app reads the built core for the modules it loads, which bundles code that shows such a call without making it.
describe("the modules a script loads", () => {
  it("are the names its require() and import() calls are handed, and none that a comment or a string shows", () => {
    const script = [
      'const fs = require("node:fs")',
      "const pdf = () => import(`./pdf.mjs`)",
      "// definePDFJSModule(() => import('pdfjs-dist/legacy/build/pdf.mjs'))",
      'const page = `await import("${new URL(source, window.location).href}");`'
    ].join("\n")

    expect(modulesLoaded(script)).toEqual(["node:fs", "./pdf.mjs"])
  })
})

// A test of the whole app reads the vault's file as the shell sealed it, and writes one for the shell to find at its start.
describe("the seal of Chromium's stand-in for the Keychain's key", () => {
  // Longer than a block of the cipher, so that the blocks are chained and the last one is padded.
  const TEXT = "made-up-key-for-this-test-0123456789"

  it("begins with the version of the scheme, hides the text, and opens to the text it sealed", () => {
    const sealed = sealedWithStandInKey(TEXT)

    expect(sealed.subarray(0, "v10".length).toString()).toBe("v10")
    expect(sealed.includes(TEXT)).toBe(false)
    expect(openedWithStandInKey(sealed)).toBe(TEXT)
  })

  it("is the seal Chromium makes of the text with that key, worked out apart from this code, and opens it", () => {
    // By OpenSSL from Chromium's constants: "v10", then AES-128-CBC with sixteen spaces for the IV, under the key that
    // PBKDF2 with SHA-1 derives from "mock_password" and "saltysalt" in 1,003 rounds. A round trip cannot see a wrong constant.
    const workedOut = Buffer.from("djEwWN+UQayC2BLoVeRlAqFkQL7vifh+8jflkvrrZKDAg0+Sb+slZm8ob+GCz1Gxes69", "base64")

    expect(sealedWithStandInKey(TEXT)).toEqual(workedOut)
    expect(openedWithStandInKey(workedOut)).toBe(TEXT)
  })
})

// The provider a test of the whole app has its core ask in OpenAI's place, reached here on this Mac as a core reaches it.
describe("the scripted model provider", () => {
  const KEY = "sk-made-up-key-for-this-test"
  const OWNER = "Who owns the billing migration?"
  /** Excerpts as the answer engine labels and numbers them. Only the second holds both names and the day the owner changed. */
  const EXCERPTS = [
    [
      "source: slack · title: #billing-migration, 2026-10-01 09:45 · date: 2026-10-01 · visibility: public",
      "Maya Okafor (2026-10-01 10:10): The design doc is coming."
    ],
    [
      "source: linear · title: ENG-101 Migrate billing to the new ledger service · date: 2026-11-05 · visibility: public",
      "Status: In Review · Assignee: Theo Brandt\n\nHistory:\n2026-10-10: assignee Maya Okafor → Theo Brandt"
    ],
    [
      "source: slack · title: #billing-migration, 2026-10-12 09:30 · date: 2026-10-12 · visibility: public",
      "Theo Brandt (2026-10-12 09:40): Picking up the backfill."
    ]
  ]
  const CARD_FORM = "Who has the card form retry?"
  /** What the card form's line takes from a source: the issue's title, who has it, who had it, and the day it changed hands. */
  const CARD_FORM_WORDS = ["Retry the card form once", "Bram Osei", "Ada Lindqvist", "2026-10-06"]
  /** Excerpts such as a search of the made-up Linear workspace brings. Only the second, the issue's, holds all four. */
  const CARD_FORM_EXCERPTS = [
    [
      "source: linear · title: Checkout rewrite · date: 2026-10-03 · visibility: public",
      "One payment step in place of three.\nThe card form, the retry and the receipt move to one page.\nStatus: In Progress · Lead: Ada Lindqvist"
    ],
    [
      "source: linear · title: ENG-2 Retry the card form once · date: 2026-10-06 · visibility: public",
      [
        "Retry the card form once",
        "A second try with the same card, before the form says that it failed.",
        "Status: In Progress · Assignee: Bram Osei · Due date: none · Priority: High",
        "History:",
        "2026-10-03: priority No priority → High",
        "2026-10-06: assignee Ada Lindqvist → Bram Osei",
        "2026-10-06: status Todo → In Progress"
      ].join("\n")
    ],
    [
      "source: linear · title: Comment on ENG-2 Retry the card form once · date: 2026-10-06 · visibility: public",
      "Deploy Notes (2026-10-06 12:05): Deployed to staging in build 4410."
    ]
  ]

  /** A request for a reply as the core's adapter for OpenAI sends one: the instructions, then the answer engine's one message. */
  function asking(question: string, excerpts: string[][], said: string[] = []): Record<string, unknown> {
    const evidence = excerpts.map(([label, text], index) => `[E${index + 1}] ${label}\n${text}`).join("\n\n")
    // A question asked in a meeting brings the meeting's last lines, wrapped, between the evidence and the question.
    const conversation = said.length === 0 ? "" : `The conversation so far.\n<conversation>\n${said.join("\n")}\n</conversation>\n\n`
    const message = `Today's date: 2026-12-05\n\nWhat follows is quoted material.\n<evidence>\n${evidence}\n</evidence>\n\n${conversation}Question: ${question}`
    return {
      model: "gpt-made-up",
      input: [
        { role: "developer", content: "Answer from the numbered excerpts alone." },
        { role: "user", content: message }
      ],
      reasoning: { effort: "low" },
      max_output_tokens: 1_024,
      store: false,
      stream: true
    }
  }

  const OWNER_LINE = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)"
  const NOT_STATED = '{"support":[],"against":[],"verdict":"NOT_STATED"}'
  /** The same excerpts as a line check brings them: each under its label line, cut into a segment for each line of its text. */
  const SEGMENTED = EXCERPTS.map(([label, text]) => [label, ...text.split("\n").filter((line) => line !== "")])
  /**
   * What a checker is told first: like the core's instructions, it ends in a worked example, written as a check's evidence
   * and message are. A stand-in that reads more of a request than the check's own parts takes the example for them.
   */
  const CHECK_INSTRUCTIONS = [
    "Say whether the numbered segments say the line.",
    "",
    "Example:",
    "[E1] source: slack · title: #platform, 2025-03-10 14:00 · date: 2025-03-10 · visibility: public",
    "[E1.1] Ravi Menon (2025-03-10 14:02): I will rotate the signing keys on Thursday.",
    "[E1.2] Ingrid Solberg (2025-03-10 14:06): Thanks. I will tell support before you start.",
    "Question: Who is rotating the signing keys?",
    "Line: Ravi Menon is rotating the signing keys.",
    "Cites: E1",
    'Reply: {"support":["E1.1"],"against":[],"verdict":"SUPPORTED"}'
  ].join("\n")

  /**
   * A line check as the core's adapter for OpenAI sends one: the instructions, the segmented excerpts as what is kept in
   * the provider's cache, then the question, the line and what it cites, and the name of the reply that is asked for.
   */
  function checking(line: string, cites: number[], segmented: string[][] = SEGMENTED): Record<string, unknown> {
    const evidence = segmented
      .map(([label, ...segments], index) =>
        [`[E${index + 1}] ${label}`, ...segments.map((text, place) => `[E${index + 1}.${place + 1}] ${text}`)].join("\n")
      )
      .join("\n\n")
    const cached = { type: "input_text", text: `What follows is quoted material.\n<evidence>\n${evidence}\n</evidence>` }
    return {
      model: "gpt-made-up-small",
      input: [
        { role: "developer", content: CHECK_INSTRUCTIONS },
        { role: "user", content: [{ ...cached, prompt_cache_breakpoint: { mode: "explicit" } }] },
        { role: "user", content: `Question: ${OWNER}\nLine: ${line}\nCites: ${cites.map((n) => `E${n}`).join(", ")}` }
      ],
      reasoning: { effort: "none" },
      max_output_tokens: 1_024,
      text: { format: { type: "json_schema", name: "line_check", schema: { type: "object" }, strict: true } },
      store: false,
      stream: true
    }
  }

  function post(url: string, body: unknown, authorization: string | null = `Bearer ${KEY}`): Promise<Response> {
    const headers = { "content-type": "application/json", ...(authorization === null ? {} : { authorization }) }
    return fetch(url, { method: "POST", headers, body: JSON.stringify(body) })
  }

  /**
   * An event of a streamed reply, as far as a test reads one: a piece of the text, a finished item of the reply at its place,
   * or the finished response with its count of tokens and what it put out.
   */
  interface ReplyEvent {
    type: string
    delta?: string
    output_index?: number
    item?: { type: string; call_id: string; name: string; arguments: string }
    response?: { usage?: unknown; status?: string; output?: unknown[] }
  }

  /** The events of a streamed reply. The stream has to end by saying that the reply is complete. */
  async function eventsOf(response: Response): Promise<ReplyEvent[]> {
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    const events = (await response.text())
      .split("\n\n")
      .filter((event) => event !== "")
      .map((event) => JSON.parse(event.slice(event.indexOf("data: ") + "data: ".length)) as ReplyEvent)
    expect(events.at(-1)?.type).toBe("response.completed")
    return events
  }

  /** The text of a streamed reply, put together from its pieces. */
  async function replyOf(response: Response): Promise<string> {
    const events = await eventsOf(response)
    return events.flatMap(({ type, delta }) => (type === "response.output_text.delta" && delta !== undefined ? [delta] : [])).join("")
  }

  /** What a streamed reply counts as its tokens, which its last event says. */
  async function tokensOf(response: Response): Promise<unknown> {
    return (await eventsOf(response)).at(-1)?.response?.usage
  }

  /** A vector as OpenAI sends one when asked for base64: the bytes of its 32-bit floats, the low byte first. */
  function floatsOf(encoded: string): number[] {
    const bytes = Buffer.from(encoded, "base64")
    return Array.from({ length: bytes.length / 4 }, (_, index) => bytes.readFloatLE(index * 4))
  }

  it("reads the excerpts and the question out of a request, and cites the excerpt that holds both names and the day", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const reply = await replyOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS)))

    expect(reply).toBe("Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E2]")
    expect(models.requests()).toEqual([
      {
        kind: "text",
        model: "gpt-made-up",
        question: OWNER,
        excerpts: EXCERPTS.map(([label, text], index) => ({ n: index + 1, label, text })),
        said: [],
        reply
      }
    ])
  })

  it("reads the conversation so far out of a request that brings one, a line for each thing said, and the question after it", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = ["Them: the cutover is on friday", "You: I will check", `Them: ${OWNER}`]

    const reply = await replyOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS, said)))
    await replyOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS, ["Them: one line"])))

    // What was said is no excerpt: the reply cites what it cited without it.
    expect(reply).toBe("Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E2]")
    expect(models.requests()).toMatchObject([
      { kind: "text", question: OWNER, said, excerpts: [{ n: 1 }, { n: 2 }, { n: 3 }] },
      { kind: "text", question: OWNER, said: ["Them: one line"] }
    ])
  })

  it("says that nothing is recorded to a question it has no reply for, and to its own when no excerpt holds what the reply says", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const [onlyMaya, , onlyTheo] = EXCERPTS

    const unknown = await replyOf(await post(`${models.url}/responses`, asking("What is the budget for the billing migration?", EXCERPTS)))
    const unanswered = await replyOf(await post(`${models.url}/responses`, asking(OWNER, [onlyMaya, onlyTheo])))
    const nothingSent = await replyOf(await post(`${models.url}/responses`, asking(OWNER, [])))

    expect([unknown, unanswered, nothingSent]).toEqual(["NOT_RECORDED", "NOT_RECORDED", "NOT_RECORDED"])
    expect(models.requests().map((request) => (request.kind === "text" ? request.excerpts.length : null))).toEqual([3, 2, 0])
  })

  it("answers who has the card form retry from the excerpt that holds the issue's title, both names and the day", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const reply = await replyOf(await post(`${models.url}/responses`, asking(CARD_FORM, CARD_FORM_EXCERPTS)))

    expect(reply).toBe("Bram Osei has the card form retry (since 2026-10-06; was Ada Lindqvist) [E2]")
  })

  it("says that nothing is recorded of the card form retry when any one of those four is in no excerpt", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const replies: string[] = []
    for (const word of CARD_FORM_WORDS) {
      const without = CARD_FORM_EXCERPTS.map((excerpt) => excerpt.map((part) => part.replaceAll(word, "")))
      replies.push(await replyOf(await post(`${models.url}/responses`, asking(CARD_FORM, without))))
    }

    expect(replies).toEqual(["NOT_RECORDED", "NOT_RECORDED", "NOT_RECORDED", "NOT_RECORDED"])
  })

  it("answers each question from its own excerpts alone, the billing migration's as before", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const replies = [
      await replyOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS))),
      await replyOf(await post(`${models.url}/responses`, asking(OWNER, CARD_FORM_EXCERPTS))),
      await replyOf(await post(`${models.url}/responses`, asking(CARD_FORM, EXCERPTS)))
    ]

    expect(replies).toEqual([
      "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E2]",
      "NOT_RECORDED",
      "NOT_RECORDED"
    ])
  })

  it("tells a line check from a question by the reply that is asked for, and says that the excerpt the line cites supports it", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const otherReply = { format: { type: "json_schema", name: "made_up_reply", schema: { type: "object" }, strict: true } }

    const verdict = await replyOf(await post(`${models.url}/responses`, checking(OWNER_LINE, [2])))
    const answer = await replyOf(await post(`${models.url}/responses`, { ...asking(OWNER, EXCERPTS), text: otherReply }))

    // The verdict points at the segments of the cited excerpt that hold a name or the day of the line, and at no other.
    expect(verdict).toBe('{"support":["E2.1","E2.3"],"against":[],"verdict":"SUPPORTED"}')
    expect(answer).toBe(`${OWNER_LINE} [E2]`)
    expect(models.requests()).toMatchObject([{ kind: "check" }, { kind: "text", question: OWNER }])
    const message = `Question: ${OWNER}\nLine: ${OWNER_LINE}\nCites: E2`
    // Everything the check brought, in the order sent: the instructions with their example, what it keeps in the
    // provider's cache whole, with the label lines and what stands round the evidence, and its message.
    const sent = [
      CHECK_INSTRUCTIONS,
      "What follows is quoted material.",
      "<evidence>",
      `[E1] ${SEGMENTED[0][0]}`,
      "[E1.1] Maya Okafor (2026-10-01 10:10): The design doc is coming.",
      "",
      `[E2] ${SEGMENTED[1][0]}`,
      "[E2.1] Status: In Review · Assignee: Theo Brandt",
      "[E2.2] History:",
      "[E2.3] 2026-10-10: assignee Maya Okafor → Theo Brandt",
      "",
      `[E3] ${SEGMENTED[2][0]}`,
      "[E3.1] Theo Brandt (2026-10-12 09:40): Picking up the backfill.",
      "</evidence>",
      message
    ].join("\n")
    expect(models.requests()[0]).toEqual({
      kind: "check",
      model: "gpt-made-up-small",
      message,
      question: OWNER,
      line: OWNER_LINE,
      cites: [2],
      segments: [
        { id: "E1.1", text: "Maya Okafor (2026-10-01 10:10): The design doc is coming." },
        { id: "E2.1", text: "Status: In Review · Assignee: Theo Brandt" },
        { id: "E2.2", text: "History:" },
        { id: "E2.3", text: "2026-10-10: assignee Maya Okafor → Theo Brandt" },
        { id: "E3.1", text: "Theo Brandt (2026-10-12 09:40): Picking up the backfill." }
      ],
      sent,
      reply: verdict
    })
  })

  it("says that a line is not stated when it wrote no such line, and when the excerpts the line cites do not hold all of it", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    // Eleven excerpts that hold nothing of the line, and the issue as the twelfth: its number begins as the first one's does.
    const twelve = [...Array.from({ length: 11 }, () => ["source: slack", "Nothing of it."]), SEGMENTED[1]]

    expect(await said(checking("Maya Okafor owns the billing migration", [2]))).toBe(NOT_STATED)
    // The first excerpt holds one name, and the third the other: neither holds the day the owner changed.
    expect(await said(checking(OWNER_LINE, [1, 3]))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, []))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, [2], []))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, [1], twelve))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, [12], twelve))).toBe('{"support":["E12.1","E12.3"],"against":[],"verdict":"SUPPORTED"}')
    expect(models.requests().map(({ kind }) => kind)).toEqual(["check", "check", "check", "check", "check", "check"])
  })

  it("says that a line is supported by what the segments it cites hold between them, the twelfth of an excerpt among them", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    const [label, fields, , change] = SEGMENTED[1]
    // Both names in a segment of one excerpt, and the day the owner changed in a segment of another.
    const apart = [
      [label, "Assignee: Theo Brandt, who took it over from Maya Okafor"],
      ["source: slack", "The hand-over was on 2026-10-10."]
    ]
    // The core cuts an excerpt into as many as forty segments: here the change of owner is the issue's twelfth.
    const long = [[label, fields, ...Array.from({ length: 10 }, () => "Nothing of it."), change]]

    expect(await said(checking(OWNER_LINE, [1, 2], apart))).toBe('{"support":["E1.1","E2.1"],"against":[],"verdict":"SUPPORTED"}')
    expect(await said(checking(OWNER_LINE, [1], apart))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, [2], apart))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, [1], long))).toBe('{"support":["E1.1","E1.12"],"against":[],"verdict":"SUPPORTED"}')
  })

  it("answers a line check at once while a test holds the replies, and counts it as no question that has come", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const held = models.holdReplies()
    let arrived = false
    void held.arrived.then(() => (arrived = true))

    expect(await replyOf(await post(`${models.url}/responses`, checking(OWNER_LINE, [2])))).toContain("SUPPORTED")
    // A check it is asked to find against is kept back no more than one it supports.
    models.findAgainstLines()
    expect(await replyOf(await post(`${models.url}/responses`, checking(OWNER_LINE, [2])))).toContain("CONTRADICTED")
    await new Promise((resolve) => setImmediate(resolve))
    expect(arrived).toBe(false)
    const reply = post(`${models.url}/responses`, asking(OWNER, EXCERPTS))
    await held.arrived
    expect(models.requests().map(({ kind }) => kind)).toEqual(["check", "check", "text"])
    held.release()

    expect(await replyOf(await reply)).toContain("[E2]")
  })

  it("finds against every line once a test asks it to, by the first segment of an excerpt the line cites, and against none before", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    const against = (id: string): string => `{"support":[],"against":["${id}"],"verdict":"CONTRADICTED"}`
    const twelve = [...Array.from({ length: 11 }, () => ["source: slack", "Nothing of it."]), SEGMENTED[1]]

    const before = await said(checking(OWNER_LINE, [2]))
    expect(before).toContain("SUPPORTED")
    models.findAgainstLines()

    expect(await said(checking(OWNER_LINE, [2]))).toBe(against("E2.1"))
    // A line it did not write is found against as well, and one that cites two excerpts by the first of them that was sent.
    expect(await said(checking("Maya Okafor owns the billing migration", [3]))).toBe(against("E3.1"))
    expect(await said(checking(OWNER_LINE, [3, 1]))).toBe(against("E1.1"))
    expect(await said(checking(OWNER_LINE, [12], twelve))).toBe(against("E12.1"))
    // With no segment of a cited excerpt to point at there is nothing to find against a line with.
    expect(await said(checking(OWNER_LINE, []))).toBe(NOT_STATED)
    expect(await said(checking(OWNER_LINE, [2], []))).toBe(NOT_STATED)
    // A question is answered as before: only what is said of a line changed.
    expect(await replyOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS)))).toBe(`${OWNER_LINE} [E2]`)
    // Each check is listed with the verdict it was told, which is where a test of the whole app reads it.
    const listed = models.requests().flatMap((request) => (request.kind === "check" ? [request.reply] : []))
    expect(listed).toEqual([before, against("E2.1"), against("E3.1"), against("E1.1"), against("E12.1"), NOT_STATED, NOT_STATED])
  })

  /** The other question the provider has a reply for: who owns the invoice PDF export, which the tracker's own record says. */
  const EXPORT_OWNER = "Who owns ENG-102, the invoice PDF export?"
  const EXPORT_LINE = "Sam Whitlock owns the invoice PDF export"
  const ASK_OWNER = '{"verdict":"ask","kind":"owner"}'
  const NO_ASK = '{"verdict":"no","kind":"other"}'
  /**
   * What a classifier is told first. Like the core's instructions it names the line's wrapper, and it has a question the
   * provider has a reply for as an example: a stand-in that reads more of a request than the line heard takes the example for it.
   */
  const VERDICT_INSTRUCTIONS = [
    "Say whether the line inside <heard> asks for what the team's records could answer.",
    "",
    "Examples:",
    `"${OWNER}" -> ${ASK_OWNER}`,
    `"Is my screen showing for everyone?" -> ${NO_ASK}`
  ].join("\n")

  /**
   * A request for the classifier's verdict on a line as the core's adapter for OpenAI sends one: the instructions, then one
   * message of the lines said before it, each behind who said it, and the line heard, and the name of the reply that is asked for.
   */
  function judging(heard: string, before: string[] = []): Record<string, unknown> {
    const said = before.length === 0 ? [] : ["<before>", ...before, "</before>"]
    return {
      model: "gpt-made-up-small",
      input: [
        { role: "developer", content: VERDICT_INSTRUCTIONS },
        { role: "user", content: [...said, `<heard>${heard}</heard>`].join("\n") }
      ],
      reasoning: { effort: "none" },
      max_output_tokens: 64,
      text: { format: { type: "json_schema", name: "question_verdict", schema: { type: "object" }, strict: true } },
      store: false,
      stream: true
    }
  }

  it("answers the classifier that a question it has a reply for asks who owns something, and that any other line asks nothing, by the line heard alone", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    const screen = "Is my screen showing for everyone?"
    const budget = "What is the budget for the billing migration?"

    expect(await said(judging(OWNER, ["Them: the cutover is on friday", "You: I will check"]))).toBe(ASK_OWNER)
    expect(await said(judging(EXPORT_OWNER))).toBe(ASK_OWNER)
    // The owner question was said just before the line, and the instructions hold it: neither is the line heard.
    expect(await said(judging(screen, [`Them: ${OWNER}`]))).toBe(NO_ASK)
    expect(await said(judging(budget))).toBe(NO_ASK)
    expect(await said(judging("who owns it"))).toBe(NO_ASK)
    // Each is listed as the line heard and the verdict it was told, which is where a test of the whole app reads it.
    expect(models.requests()).toEqual(
      [
        [OWNER, ASK_OWNER],
        [EXPORT_OWNER, ASK_OWNER],
        [screen, NO_ASK],
        [budget, NO_ASK],
        ["who owns it", NO_ASK]
      ].map(([heard, reply]) => ({ kind: "verdict", model: "gpt-made-up-small", heard, reply }))
    )
  })

  it("answers the classifier at once while a test holds the replies, and counts it as no question that has come", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const held = models.holdReplies()
    let arrived = false
    void held.arrived.then(() => (arrived = true))

    expect(await replyOf(await post(`${models.url}/responses`, judging(OWNER)))).toBe(ASK_OWNER)
    await new Promise((resolve) => setImmediate(resolve))
    expect(arrived).toBe(false)
    held.release()
  })

  /**
   * A reading of a unit for claims as the core's adapter for OpenAI sends one: the instructions, then one message of the unit's
   * lines, which here asks a question the provider has a reply for, and the name of the reply that is asked for.
   */
  function extracting(): Record<string, unknown> {
    const material = ["<material>", "LINES of the thread #billing-migration", `[1] Sat 2026-10-10 | Maya Okafor | ${OWNER}`, "</material>"]
    return {
      model: "gpt-made-up-small",
      input: [
        { role: "developer", content: "List what the numbered lines state about who owns an item." },
        { role: "user", content: material.join("\n") }
      ],
      reasoning: { effort: "none" },
      max_output_tokens: 2_048,
      text: { format: { type: "json_schema", name: "extract_claims", schema: { type: "object" }, strict: true } },
      store: false,
      stream: true
    }
  }

  it("answers a reading of a unit for claims with none, at once while a test holds the replies, and counts it apart from what it served", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const held = models.holdReplies()
    let arrived = false
    void held.arrived.then(() => (arrived = true))

    const replies = [
      await replyOf(await post(`${models.url}/responses`, extracting())),
      await replyOf(await post(`${models.url}/responses`, extracting()))
    ]
    await new Promise((resolve) => setImmediate(resolve))

    // Neither is taken for a question, whatever its lines ask: each lists no statement, and neither is among the requests served.
    expect(replies).toEqual(['{"claims":[]}', '{"claims":[]}'])
    expect(arrived).toBe(false)
    expect(models.extractions()).toBe(2)
    expect(models.requests()).toEqual([])
    held.release()
  })

  /** A reading of a chunk for search as the core's adapter for OpenAI sends one: the instructions, the chunk's title and text. */
  function noteReading(): Record<string, unknown> {
    return {
      model: "gpt-made-up-small",
      input: [
        { role: "developer", content: "List what the excerpt settles." },
        { role: "user", content: `#billing-migration\nMaya Okafor: ${OWNER}` }
      ],
      reasoning: { effort: "none" },
      max_output_tokens: 600,
      text: { format: { type: "json_schema", name: "indexed_excerpt", schema: { type: "object" }, strict: true } },
      store: false,
      stream: true
    }
  }

  it("answers a reading of a chunk for search with nothing settled, at once while a test holds the replies, and counts it apart", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const held = models.holdReplies()
    let arrived = false
    void held.arrived.then(() => (arrived = true))

    const replies = [
      await replyOf(await post(`${models.url}/responses`, noteReading())),
      await replyOf(await post(`${models.url}/responses`, noteReading()))
    ]
    await new Promise((resolve) => setImmediate(resolve))

    // Neither is taken for a question, whatever its text asks: each lists no statement, and neither is among the requests served.
    expect(replies).toEqual(['{"statements":[]}', '{"statements":[]}'])
    expect(arrived).toBe(false)
    expect(models.noteReadings()).toBe(2)
    expect(models.extractions()).toBe(0)
    expect(models.requests()).toEqual([])
    held.release()
  })

  it("answers who owns the invoice PDF export from the excerpt that holds the owner and the export, and finds that the excerpt supports the line", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    // Only the tracker's record holds both the owner and the export: the message names the owner alone.
    const exportExcerpts = [
      [
        "source: slack · title: #billing-migration, 2026-10-21 13:00 · date: 2026-10-21 · visibility: public",
        "Sam Whitlock (2026-10-21 13:02): Has anyone seen my badge?"
      ],
      [
        "source: linear · title: ENG-102 Invoice PDF export · date: 2026-10-30 · visibility: public",
        "Invoice PDF export\nCustomers can download any invoice as a PDF.\nStatus: Done · Assignee: Sam Whitlock"
      ]
    ]
    const segmented = exportExcerpts.map(([label, text]) => [label, ...text.split("\n")])
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))

    expect(await said(asking(EXPORT_OWNER, exportExcerpts))).toBe(`${EXPORT_LINE} [E2]`)
    expect(await said(asking(EXPORT_OWNER, [exportExcerpts[0]]))).toBe("NOT_RECORDED")
    // The record's title holds the export, and its fields the owner.
    expect(await said(checking(EXPORT_LINE, [2], segmented))).toBe('{"support":["E2.1","E2.3"],"against":[],"verdict":"SUPPORTED"}')
    expect(await said(checking(EXPORT_LINE, [1], segmented))).toBe(NOT_STATED)
  })

  it("counts the words of a request's one message as the tokens in and the pieces of its reply as the tokens out, for a line check as for a question", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const ofCheck = await tokensOf(await post(`${models.url}/responses`, checking(OWNER_LINE, [2])))
    const ofQuestion = await tokensOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS)))

    // The three lines of a check's message have 22 words: the segments it keeps in the provider's cache count for nothing.
    // Its verdict has no blank in it, so it is one piece.
    expect(ofCheck).toMatchObject({ input_tokens: 22, output_tokens: 1 })
    // A question's excerpts are in its message, which has 110 words here, and the line that answers it comes in 12 pieces.
    expect(ofQuestion).toMatchObject({ input_tokens: 110, output_tokens: 12 })
  })

  it("lists its three models for the key, counts each listing, and serves it as no request", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const listed = await fetch(`${models.url}/models`, { headers: { authorization: `Bearer ${KEY}` } })

    expect(listed.status).toBe(200)
    expect(await listed.json()).toMatchObject({ object: "list", data: LISTED_MODELS.map((id) => ({ id, object: "model" })) })
    expect(models.listings()).toBe(1)
    expect(models.requests()).toEqual([])
    expect(models.refused()).toBe(0)
  })

  it("refuses a listing that comes without its key, and counts it as refused and not as a listing", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const refusals = [
      await fetch(`${models.url}/models`),
      await fetch(`${models.url}/models`, { headers: { authorization: "Bearer sk-made-up-key-of-another" } })
    ]

    expect(refusals.map((refusal) => refusal.status)).toEqual([401, 401])
    for (const refusal of refusals) expect(await refusal.json()).toMatchObject({ error: { code: "invalid_api_key" } })
    expect(models.refused()).toBe(2)
    expect(models.listings()).toBe(0)
    expect(models.requests()).toEqual([])
  })

  it("refuses a line check that comes without its key, and serves nothing of it", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const refusal = await post(`${models.url}/responses`, checking(OWNER_LINE, [2]), null)

    expect(refusal.status).toBe(401)
    expect(models.requests()).toEqual([])
    expect(models.refused()).toBe(1)
  })

  it("refuses a request that comes without its key, and serves nothing of it", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const embedding = { model: "embedding-made-up", input: ["the billing migration"], dimensions: 4 }

    const refusals = [
      await post(`${models.url}/responses`, asking(OWNER, EXCERPTS), null),
      await post(`${models.url}/responses`, asking(OWNER, EXCERPTS), "Bearer sk-made-up-key-of-another"),
      await post(`${models.url}/embeddings`, embedding, KEY)
    ]

    expect(refusals.map((refusal) => refusal.status)).toEqual([401, 401, 401])
    for (const refusal of refusals) expect(await refusal.json()).toMatchObject({ error: { code: "invalid_api_key" } })
    expect(models.requests()).toEqual([])
    expect(models.refused()).toBe(3)
    // With the key, a request it does not serve is turned down too, and is no request it refused for want of the key.
    expect((await post(`${models.url}/chat/completions`, asking(OWNER, EXCERPTS))).status).toBe(404)
    expect((await post(`${models.url}/embeddings`, { ...embedding, dimensions: 0 })).status).toBe(400)
    expect((await post(`${models.url}/responses`, { ...asking(OWNER, EXCERPTS), stream: false })).status).toBe(400)
    expect(models.requests()).toEqual([])
    expect(models.refused()).toBe(3)
  })

  it("makes of each text a vector of the length asked for and of unit length, the same for the same words, in the form asked for", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const texts = ["The billing migration!", "the MIGRATION: billing", "Webhook retries are capped", "…"]
    const request = { model: "embedding-made-up", input: texts, dimensions: 8 }

    const asBytes = (await (await post(`${models.url}/embeddings`, { ...request, encoding_format: "base64" })).json()) as {
      data: Array<{ index: number; embedding: string }>
      usage: { prompt_tokens: number }
    }
    const asNumbers = (await (await post(`${models.url}/embeddings`, request)).json()) as { data: Array<{ embedding: number[] }> }

    const vectors = asBytes.data.map(({ embedding }) => floatsOf(embedding))
    expect(asBytes.data.map(({ index }) => index)).toEqual([0, 1, 2, 3])
    expect(vectors.map((vector) => vector.length)).toEqual([8, 8, 8, 8])
    // A text with no word in it has a vector of unit length as well: a core refuses one that has none.
    for (const vector of vectors) expect(Math.hypot(...vector)).toBeCloseTo(1, 6)
    expect(vectors[1]).toEqual(vectors[0])
    expect(vectors[2]).not.toEqual(vectors[0])
    asNumbers.data.forEach(({ embedding }, index) => expect(embedding.map(Math.fround)).toEqual(vectors[index]))
    expect(asBytes.usage.prompt_tokens).toBe(10)
    expect(models.requests()).toEqual([
      { kind: "embeddings", model: "embedding-made-up", dimensions: 8, texts },
      { kind: "embeddings", model: "embedding-made-up", dimensions: 8, texts }
    ])
  })

  it("keeps a reply back while a test holds the replies, serves what else it is sent meanwhile, and replies once it is let go", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const held = models.holdReplies()
    let replied = false

    const reply = post(`${models.url}/responses`, asking(OWNER, EXCERPTS)).then((response) => {
      replied = true
      return response
    })
    await held.arrived
    // A request sent after the one that is held is answered, and the held one still is not.
    expect((await post(`${models.url}/embeddings`, { model: "embedding-made-up", input: ["billing"], dimensions: 4 })).status).toBe(200)
    expect(replied).toBe(false)
    expect(models.requests().map(({ kind }) => kind)).toEqual(["text", "embeddings"])
    held.release()

    expect(await replyOf(await reply)).toContain("[E2]")
    // Once the replies are let go, the next one is not kept back.
    expect(await replyOf(await post(`${models.url}/responses`, asking(OWNER, EXCERPTS)))).toContain("[E2]")
  })

  /** A question whose script a deeper search answers. The line rests on what the team wrote of why, in this excerpt alone. */
  const WHY = "Why does dual-write run for two weeks before cutover?"
  const WHY_LINE = "Dual-write runs for two weeks before cutover, as one week would not cover a full invoice cycle"
  const WHY_EXCERPT = [
    "source: slack · title: #billing-migration, 2026-10-15 15:30 · date: 2026-10-15 · visibility: public",
    "Theo Brandt (2026-10-15 15:35): Updated the design doc: dual-write now runs for two weeks before cutover. One week would not cover a full invoice cycle."
  ]
  /** The tools a deeper search offers, as the core's adapter for OpenAI sends them. The provider reads none of their words. */
  const TOOLS = ["search", "read"].map((name) => ({
    type: "function",
    name,
    description: `The ${name} tool.`,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true
  }))
  /** A call as a turn that asked for one sends it back: the item as it came, which the provider reads nothing of either. */
  const CALL_ITEM = {
    id: "fc_made_up",
    type: "function_call",
    status: "completed",
    call_id: "call_made_up",
    name: "search",
    arguments: "{}"
  }

  /** Excerpts as the answer engine writes them, numbered from `first`: the notice, then each under its label line in the wrapper. */
  function wrapped(excerpts: string[][], first = 1): string {
    const blocks = excerpts.map(([label, text], index) => `[E${first + index}] ${label}\n${text}`).join("\n\n")
    return `What follows is quoted material.\n<evidence>\n${blocks}\n</evidence>`
  }

  /** A round of calls as the core's adapter sends one back: the items of the turn that asked for them, an output for each call, the note. */
  interface Round {
    items: unknown[]
    outputs: Array<{ callId: string; text: string }>
    note: string
  }

  /** The round of one call whose search showed these excerpts, numbered from `first`, and its note, as the core words them. */
  function roundOf(call: unknown, callId: string, excerpts: string[][], first: number, note: string): Round {
    const said = excerpts.length === 0 ? "Nothing matched." : `${excerpts.length} new ${excerpts.length === 1 ? "excerpt" : "excerpts"}.`
    return { items: [call], outputs: [{ callId, text: `${wrapped(excerpts, first)}\n${said}` }], note }
  }

  const MORE_TURNS = `Question: ${WHY}\n2 more turns of tool calls are allowed.`
  const NO_MORE_TURNS = `Question: ${WHY}\nNo more tool calls are allowed. Answer now from the excerpts you have, or reply NOT_RECORDED.`

  /**
   * A deeper search's turn as the core's adapter for OpenAI sends one: instructions, notes if any, the engine's message, rounds, tools.
   * Each text the provider keeps is marked so, as a list of one part, save the answer turn's last note: no later turn comes to read it.
   */
  function turning(
    question: string,
    excerpts: string[][],
    { rounds = [], choice = "auto", notes }: { rounds?: Round[]; choice?: "auto" | "none"; notes?: string } = {}
  ): Record<string, unknown> {
    const marked = (text: string): unknown[] => [{ type: "input_text", text, prompt_cache_breakpoint: { mode: "explicit" } }]
    const message = `Today's date: 2026-12-05\n\n${wrapped(excerpts)}\n\nQuestion: ${question}`
    return {
      model: "gpt-made-up-deep",
      input: [
        { role: "developer", content: "Search further with the tools you are given, then answer." },
        ...(notes === undefined ? [] : [{ role: "user", content: marked(notes) }]),
        { role: "user", content: marked(message) },
        ...rounds.flatMap(({ items, outputs, note }, place) => [
          ...items,
          ...outputs.map(({ callId, text }) => ({ type: "function_call_output", call_id: callId, output: text })),
          { role: "user", content: choice === "none" && place === rounds.length - 1 ? note : marked(note) }
        ])
      ],
      reasoning: { context: "all_turns" },
      max_output_tokens: 4_096,
      tools: TOOLS,
      tool_choice: choice,
      parallel_tool_calls: true,
      include: ["reasoning.encrypted_content"],
      prompt_cache_options: { mode: "explicit" },
      store: false,
      stream: true
    }
  }

  it("says that the question of a deeper search needs one when it comes without tools, though an excerpt holds what its line says", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const reply = await replyOf(await post(`${models.url}/responses`, asking(WHY, [...EXCERPTS, WHY_EXCERPT])))

    expect(reply).toBe("NEEDS_DEEP")
    expect(models.requests()).toMatchObject([{ kind: "text", question: WHY, excerpts: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }], reply }])
  })

  it("answers a turn with tools that brings no round with one search for the question's words: the finished call, then the response that holds it alone", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())

    const events = await eventsOf(await post(`${models.url}/responses`, turning(WHY, EXCERPTS)))
    // The user's notes come before the engine's message, marked as it is: the question is still the message's.
    const withNotes = await eventsOf(await post(`${models.url}/responses`, turning(WHY, EXCERPTS, { notes: "I run billing." })))

    expect(events.map(({ type }) => type)).toEqual(["response.output_item.done", "response.completed"])
    const [done, completed] = events
    expect(done).toMatchObject({ output_index: 0, item: { type: "function_call", status: "completed", name: "search" } })
    // The core's adapter reads a call's arguments as JSON, and its search tool takes every member, null where it narrows nothing.
    expect(JSON.parse(done.item?.arguments ?? "")).toEqual({ query: WHY, sources: null, since: null, until: null })
    // The call is the whole of what the turn put out, and is counted as one piece.
    expect(completed.response).toMatchObject({ status: "completed", output: [done.item], usage: { output_tokens: 1 } })
    expect(withNotes).toEqual(events)
    const turn = {
      kind: "turn",
      model: "gpt-made-up-deep",
      question: WHY,
      excerpts: EXCERPTS.map(([label, text], index) => ({ n: index + 1, label, text })),
      results: 0,
      searched: WHY,
      reply: ""
    }
    expect(models.requests()).toEqual([turn, turn])
  })

  it("answers a turn that brings back a round, its note marked, with the line, citing the excerpt that the round showed and that holds what the line says", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const [{ item: call }] = await eventsOf(await post(`${models.url}/responses`, turning(WHY, EXCERPTS)))
    // The call goes back as it came, with what its search showed: the excerpt that holds the line, under the next number.
    const round = roundOf(call, call?.call_id ?? "", [WHY_EXCERPT], 4, MORE_TURNS)

    const reply = await replyOf(await post(`${models.url}/responses`, turning(WHY, EXCERPTS, { rounds: [round] })))

    expect(reply).toBe(`${WHY_LINE} [E4]`)
    expect(models.requests()).toMatchObject([
      { kind: "turn", results: 0, searched: WHY },
      {
        kind: "turn",
        question: WHY,
        excerpts: [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4, label: WHY_EXCERPT[0], text: WHY_EXCERPT[1] }],
        results: 1,
        searched: null,
        reply
      }
    ])
  })

  it("answers the turn that may take no call, whose last note is plain text, with the line from any excerpt it was shown, or with NOT_RECORDED", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    const found = roundOf(CALL_ITEM, "call_made_up", [WHY_EXCERPT], 4, NO_MORE_TURNS)
    const nothing = roundOf(CALL_ITEM, "call_made_up", [], 4, NO_MORE_TURNS)

    // The excerpt that holds the line came with the round, or with the first search; then with neither.
    expect(await said(turning(WHY, EXCERPTS, { rounds: [found], choice: "none" }))).toBe(`${WHY_LINE} [E4]`)
    expect(await said(turning(WHY, [...EXCERPTS, WHY_EXCERPT], { rounds: [nothing], choice: "none" }))).toBe(`${WHY_LINE} [E4]`)
    expect(await said(turning(WHY, EXCERPTS, { rounds: [nothing], choice: "none" }))).toBe("NOT_RECORDED")
    // A turn that may take no call is answered so with no round before it as well.
    expect(await said(turning(WHY, [...EXCERPTS, WHY_EXCERPT], { choice: "none" }))).toBe(`${WHY_LINE} [E4]`)
    // A question no script answers is not recorded however deep the search, and the note that asks another is not read for it.
    expect(await said(turning("What is the budget for the billing migration?", EXCERPTS, { rounds: [found], choice: "none" }))).toBe(
      "NOT_RECORDED"
    )
    const turns = models.requests().map((request) => (request.kind === "turn" ? [request.results, request.searched] : null))
    expect(turns).toEqual([
      [1, null],
      [1, null],
      [1, null],
      [0, null],
      [1, null]
    ])
  })

  it("checks a line a deeper search wrote as it checks any: supported by the segments of the excerpt it cites, and by no other", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    const segmented = [...SEGMENTED, WHY_EXCERPT]

    expect(await said(checking(WHY_LINE, [4], segmented))).toBe('{"support":["E4.1"],"against":[],"verdict":"SUPPORTED"}')
    expect(await said(checking(WHY_LINE, [2], segmented))).toBe(NOT_STATED)
    expect(models.requests().map(({ kind }) => kind)).toEqual(["check", "check"])
  })

  it("keeps a turn of a deeper search back while a test holds the replies, also a test that let the question's reply go and held them again", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const said = async (body: Record<string, unknown>): Promise<string> => replyOf(await post(`${models.url}/responses`, body))
    const first = models.holdReplies()
    const question = post(`${models.url}/responses`, asking(WHY, EXCERPTS))
    await first.arrived
    // Let go and held again at once, as a test does that is to see what is shown while a deeper search waits for its model.
    first.release()
    const second = models.holdReplies()
    expect(await replyOf(await question)).toBe("NEEDS_DEEP")
    let replied = false

    const turn = post(`${models.url}/responses`, turning(WHY, EXCERPTS)).then((response) => {
      replied = true
      return response
    })
    await second.arrived
    // A line check is answered meanwhile, and the turn still is not.
    expect(await said(checking(WHY_LINE, [4], [...SEGMENTED, WHY_EXCERPT]))).toContain("SUPPORTED")
    expect(replied).toBe(false)
    second.release()

    expect((await eventsOf(await turn)).map(({ item }) => item?.name)).toEqual(["search", undefined])
  })

  it("refuses a request that offers tools and is no turn as the core sends one, and serves nothing of it", async () => {
    const { models } = await stoppedAfterTest(scriptedModelServer(KEY), ({ close }) => close())
    const turn = turning(WHY, EXCERPTS)

    const refusals = [
      await post(`${models.url}/responses`, { ...turn, stream: false }),
      await post(`${models.url}/responses`, { ...turn, tools: "search" }),
      // A round's items with no message of the user's before them: there is no question to search for.
      await post(`${models.url}/responses`, {
        ...turn,
        input: [CALL_ITEM, { type: "function_call_output", call_id: "call_made_up", output: "" }]
      })
    ]

    expect(refusals.map((refusal) => refusal.status)).toEqual([400, 400, 400])
    for (const refusal of refusals) expect(await refusal.json()).toMatchObject({ error: { code: "invalid_request" } })
    expect(models.requests()).toEqual([])
  })
})

/** The body of the first request a part of Linear's written responses keeps: one the connector sent, its query to the letter. */
function firstBodyOf(part: StagedReplies | undefined): string {
  const body = part?.exchanges?.[0]?.request.body
  if (body === undefined) throw new Error("Linear's written responses keep no request in that part")
  return body
}

/** Sends a stand-in a POST at `path` whose body stops partway, once the stand-in holds it, and gives the end of its connection. */
async function sentInPart(url: string, path: string): Promise<{ ended: Promise<void> }> {
  const { host, hostname, port } = new URL(url)
  const socket = net.connect(Number(port), hostname)
  onTestFinished(() => {
    socket.destroy()
  })
  const ended = new Promise<void>((resolve) => socket.once("close", () => resolve()))
  // The stand-in may end the connection with a reset: what counts is that it ends.
  socket.on("error", () => {})
  await once(socket, "connect")
  socket.write(`POST ${path} HTTP/1.1\r\nHost: ${host}\r\nExpect: 100-continue\r\nContent-Length: 10\r\n\r\n`)
  // Node's server says "100 Continue" once it has handed the request on, whose body it then waits for.
  const [continued] = await once(socket, "data")
  expect(String(continued)).toMatch(/^HTTP\/1\.1 100 Continue\r\n/)
  // Short of its 10 bytes, so that the request is still arriving: a server's own close ends only idle connections.
  socket.write("{}")
  return { ended }
}

// The server a test of the whole app has its core read in Linear's place, reached here on this Mac as a core reaches it.
describe("the stand-in for Linear", () => {
  const KEY = "made-up-key-for-this-test"
  // Two requests of the connector's: whom the key acts as, and the first page of the issues' ids, which a server answering as the
  // workspace stands afterwards, with one issue in the trash and another in the other team, answers otherwise.
  const WRITTEN = loadRecordedSource("linear", "written")
  const WHOM = firstBodyOf(WRITTEN.credential)
  const ISSUE_IDS = firstBodyOf(WRITTEN.listing)

  /** A request as the core's client for Linear sends one: a body of JSON, and the key as it is, with no `Bearer` before it. */
  function post(url: string, body: string, authorization: string | null = KEY): Promise<Response> {
    const headers = { "content-type": "application/json", ...(authorization === null ? {} : { authorization }) }
    return fetch(url, { method: "POST", headers, body })
  }

  it("answers each request at Linear's address with the status, the headers and the body the made-up workspace gives that body, as a sync finds it", async () => {
    const { linear } = await stoppedAfterTest(linearStandInServer(), ({ close }) => close())
    // The last is a body Linear refuses.
    const bodies = [WHOM, ISSUE_IDS, "{}"]
    const given = bodies.map((body) => answerLinear(body, "before"))

    const answered: { status: number; headers: Record<string, string>; body: string }[] = []
    for (const body of bodies) {
      const response = await post(`${linear.url}/graphql`, body)
      answered.push({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() })
    }

    expect(given.map(({ status }) => status)).toEqual([200, 200, 400])
    expect(answerLinear(ISSUE_IDS, "after").body).not.toBe(answerLinear(ISSUE_IDS, "before").body)
    expect(answered.map(({ status, body }) => ({ status, body }))).toEqual(given.map(({ status, body }) => ({ status, body })))
    // Node's server adds headers of its own: the date, and how the connection is kept and the body is sent.
    expect(answered.map(({ headers }) => headers)).toMatchObject(given.map(({ headers }) => headers))
  })

  it("gives an address on this Mac that a core takes in place of Linear's own", async () => {
    const { linear } = await stoppedAfterTest(linearStandInServer(), ({ close }) => close())

    expect(SETTINGS["sources.endpoints"].schema.safeParse({ linear: linear.url }).success).toBe(true)
    // Bound to every address, it would answer any machine that reaches this Mac.
    expect(["127.0.0.1", "::1"]).toContain(linear.address)
  })

  it("answers any other request with a 404, and keeps none of them among the requests it answered", async () => {
    const { linear } = await stoppedAfterTest(linearStandInServer(), ({ close }) => close())

    const asked = await fetch(`${linear.url}/graphql`, { headers: { authorization: KEY } })
    const elsewhere = await post(`${linear.url}/other`, "{}")

    expect([asked.status, elsewhere.status]).toEqual([404, 404])
    expect(linear.requests()).toEqual([])
  })

  it("keeps the key that each request it answered carried, in the order they came", async () => {
    const { linear } = await stoppedAfterTest(linearStandInServer(), ({ close }) => close())

    await post(`${linear.url}/graphql`, "{}", "made-up-key-of-one")
    await post(`${linear.url}/graphql`, "no JSON", null)
    await post(`${linear.url}/graphql`, "{}", "made-up-key-of-another")

    expect(linear.requests()).toEqual([
      { authorization: "made-up-key-of-one" },
      { authorization: null },
      { authorization: "made-up-key-of-another" }
    ])
  })

  it("frees its port once it is closed, ending a request that is still arriving", async () => {
    const { linear, close } = await stoppedAfterTest(linearStandInServer(), ({ close }) => close())
    const arriving = await sentInPart(linear.url, "/graphql")

    await close()
    await arriving.ended
    const again = http.createServer()
    onTestFinished(() => new Promise<void>((resolve) => again.close(() => resolve())))
    again.listen(Number(new URL(linear.url).port), "localhost")
    await once(again, "listening")

    expect(again.listening).toBe(true)
  })
})

/** The first request of a method of Slack's that a part of its written responses keeps: one the connector sent, to the letter. */
function firstRequestOf(part: StagedReplies | undefined, verb: string, method: string): RecordedExchange["request"] {
  const found = part?.exchanges?.find(({ request }) => request.method === verb && new URL(request.url).pathname.endsWith(`/api/${method}`))
  if (found === undefined) throw new Error(`Slack's written responses keep no ${verb} of ${method} in that part`)
  return found.request
}

// The server a test of the whole app has its core check a Slack account against, reached here on this Mac as a core reaches it.
describe("the stand-in for Slack", () => {
  const TOKEN = "Bearer xoxp-made-up-token-for-this-test"
  // The two requests of the connector's check: whom the token acts as, and the first page of the conversations it is in.
  const WRITTEN = loadRecordedSource("slack", "written")
  const WHOM = firstRequestOf(WRITTEN, "POST", "auth.test")
  const CONVERSATIONS = firstRequestOf(WRITTEN.credential, "GET", "users.conversations")
  // The server answers as of the moment it is asked, which no test reads: the workspace answers these two alike at any
  // moment from the recording's on.
  const AT = Date.parse(WRITTEN.at)
  const LONG_AFTER = Date.parse("2100-01-01T00:00:00.000Z")

  /** A request as the core's client for Slack sends one: no body, and the token after `Bearer`. */
  function ask(url: string, method: string, authorization: string | null = TOKEN): Promise<Response> {
    return fetch(url, { method, headers: authorization === null ? {} : { authorization } })
  }

  /** The address of a request the connector sent to Slack, with its path and its query, at the stand-in's address. */
  function atStandIn(standIn: string, { url }: RecordedExchange["request"]): string {
    const { pathname, search } = new URL(url)
    return `${standIn}${pathname}${search}`
  }

  /** What the made-up workspace gives, at `now`, a request the connector sent, asked at the stand-in's address. */
  function given(standIn: string, request: RecordedExchange["request"], now: number): RecordedResponse {
    const reply = answerSlack({ method: request.method, url: atStandIn(standIn, request) }, SLACK_WORKSPACE, now)
    if (reply === undefined) throw new Error(`the made-up workspace refuses the connector's ${request.method} of ${request.url}`)
    return reply
  }

  /** Headers but the date, which is the moment a reply was made. */
  function butTheDate(headers: Record<string, string> = {}): Record<string, string> {
    return Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "date"))
  }

  it("answers each request of the connector's check at Slack's address with the status, the body and the headers but the date that the made-up workspace gives it", async () => {
    const { slack } = await stoppedAfterTest(slackStandInServer(), ({ close }) => close())
    const replies = [WHOM, CONVERSATIONS].map((request) => given(slack.url, request, AT))

    const answered: { status: number; headers: Record<string, string>; body: string }[] = []
    for (const request of [WHOM, CONVERSATIONS]) {
      const response = await ask(atStandIn(slack.url, request), request.method)
      answered.push({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() })
    }

    expect(replies.map(({ status }) => status)).toEqual([200, 200])
    expect([WHOM, CONVERSATIONS].map((request) => given(slack.url, request, LONG_AFTER).body)).toEqual(replies.map(({ body }) => body))
    expect(answered.map(({ status, body }) => ({ status, body }))).toEqual(replies.map(({ status, body }) => ({ status, body })))
    // Node's server adds headers of its own: how the connection is kept and the body is sent.
    expect(answered.map(({ headers }) => headers)).toMatchObject(replies.map(({ headers }) => butTheDate(headers)))
  })

  it("gives an address on this Mac that a core takes in place of Slack's own", async () => {
    const { slack } = await stoppedAfterTest(slackStandInServer(), ({ close }) => close())

    expect(SETTINGS["sources.endpoints"].schema.safeParse({ slack: slack.url }).success).toBe(true)
    // Bound to every address, it would answer any machine that reaches this Mac.
    expect(["127.0.0.1", "::1"]).toContain(slack.address)
  })

  it("answers any other request with a 404, and keeps none of them among the requests it answered", async () => {
    const { slack } = await stoppedAfterTest(slackStandInServer(), ({ close }) => close())

    const asGet = await ask(atStandIn(slack.url, WHOM), "GET")
    const elsewhere = await ask(`${slack.url}/auth.test`, "POST")

    expect([asGet.status, elsewhere.status]).toEqual([404, 404])
    expect(slack.requests()).toEqual([])
  })

  it("keeps the verb, the path and the authorization of each request it answered, in the order they came", async () => {
    const { slack } = await stoppedAfterTest(slackStandInServer(), ({ close }) => close())

    await ask(atStandIn(slack.url, WHOM), WHOM.method, "Bearer xoxp-made-up-token-of-one")
    await ask(atStandIn(slack.url, CONVERSATIONS), CONVERSATIONS.method, null)
    await ask(atStandIn(slack.url, WHOM), WHOM.method, "Bearer xoxp-made-up-token-of-another")

    expect(slack.requests()).toEqual([
      { method: "POST", path: "/api/auth.test", authorization: "Bearer xoxp-made-up-token-of-one" },
      { method: "GET", path: "/api/users.conversations", authorization: null },
      { method: "POST", path: "/api/auth.test", authorization: "Bearer xoxp-made-up-token-of-another" }
    ])
  })

  it("frees its port once it is closed, ending a request that is still arriving", async () => {
    const { slack, close } = await stoppedAfterTest(slackStandInServer(), ({ close }) => close())
    const arriving = await sentInPart(slack.url, "/api/auth.test")

    await close()
    await arriving.ended
    const again = http.createServer()
    onTestFinished(() => new Promise<void>((resolve) => again.close(() => resolve())))
    again.listen(Number(new URL(slack.url).port), "localhost")
    await once(again, "listening")

    expect(again.listening).toBe(true)
  })
})

// A test of the whole app has its app quit by the fixture that launched it, when the test is over.
describe("the apps a test of the whole app launches", () => {
  /** What quits an app, a name here, and the names it was asked to quit. */
  function quitting() {
    const quit: string[] = []
    return { quit, launched: launches(async (app: string) => void quit.push(app)) }
  }

  // No test of any kind runs tmutil, so the core of an app a test launches leaves the test's folders as they are.
  it("start on the test's own variables, its data folder, a core that runs no tmutil, and no setup guide at the start", () => {
    expect(launchEnvironment({ PATH: "/usr/bin:/bin", KUROKO_HOME: "/tmp/elsewhere", KUROKO_TMUTIL: "on" }, "/tmp/kk-e2e-own")).toEqual({
      PATH: "/usr/bin:/bin",
      KUROKO_HOME: "/tmp/kk-e2e-own",
      KUROKO_TMUTIL: "off",
      KUROKO_SETUP: "off"
    })
  })

  // The guide is one more window, which opens with the focus: only the test of the guide itself asks for it.
  it("open the setup guide at the start for a test whose own variables ask for it", () => {
    expect(launchEnvironment({ KUROKO_SETUP: "on" }, "/tmp/kk-e2e-own").KUROKO_SETUP).toBe("on")
  })

  // A test whose time runs out while its app launches ends as this one does: with the launch still going on.
  it("are each quit when the test is over, in the order they were launched, also one that is still starting then", async () => {
    const { quit, launched } = quitting()
    let starts = (_app: string): void => {}

    expect(await launched.note(Promise.resolve("first"))).toBe("first")
    void launched.note(new Promise<string>((resolve) => (starts = resolve)))
    const over = launched.quitAll()
    await new Promise((resolve) => setImmediate(resolve))
    expect(quit).toEqual(["first"])
    starts("second")
    await over

    expect(quit).toEqual(["first", "second"])
  })

  it("leave none to quit of a launch that failed, which whoever awaits the launch hears of", async () => {
    const { quit, launched } = quitting()

    await expect(launched.note(Promise.reject<string>(new Error("the app could not be started")))).rejects.toThrow("could not be started")
    await launched.quitAll()

    expect(quit).toEqual([])
  })
})
