import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { SettingsStore } from "../src/main/services/settings"
import { DEFAULT_SETTINGS, DEFAULT_SHORTCUTS } from "../src/shared/types"

const dirs: string[] = []
function tmpFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-settings-"))
  dirs.push(dir)
  return path.join(dir, "settings.json")
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe("SettingsStore", () => {
  it("starts from defaults and persists updates", () => {
    const file = tmpFile()
    const store = new SettingsStore(file)
    expect(store.get()).toEqual(DEFAULT_SETTINGS)
    store.update({ audioSource: "system", stealth: false })
    const reloaded = new SettingsStore(file)
    expect(reloaded.get().audioSource).toBe("system")
    expect(reloaded.get().stealth).toBe(false)
  })

  it("tightens an existing settings file without requiring an update", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ audioSource: "system" }), { mode: 0o644 })
    fs.chmodSync(path.dirname(file), 0o755)
    const store = new SettingsStore(file)
    expect(store.get().audioSource).toBe("system")
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)
  })
  // An earlier build kept an account token and a device id here; a window must never be handed either.
  it("drops what an earlier build saved for its account, device id and web dashboard", () => {
    const file = tmpFile()
    const saved = {
      deviceId: "existing-device-id",
      cloud: { token: "fixture-token", email: "fixture@example.invalid" },
      transcriptionEngine: "cloud",
      shortcuts: { dashboard: "Alt+D", listen: "Alt+L" },
      audioSource: "system"
    }
    fs.writeFileSync(file, JSON.stringify(saved))
    const store = new SettingsStore(file)
    expect(store.get()).toMatchObject({ audioSource: "system", shortcuts: { listen: "Alt+L" } })
    const gone = /existing-device-id|fixture-token|fixture@example\.invalid|transcriptionEngine|dashboard/
    expect(JSON.stringify(store.get())).not.toMatch(gone)
    expect(JSON.stringify(store.view())).not.toMatch(gone)
    store.update({ audioSource: "both" })
    expect(fs.readFileSync(file, "utf8")).not.toMatch(gone)
  })
  // Nothing in the app could set these, so they held whatever was written into the file.
  it("drops an answer language, an answer length and prompts that an earlier build kept", () => {
    const file = tmpFile()
    const saved = {
      outputLanguage: "ru",
      answerLength: "short",
      prompts: [{ id: "mine", title: "Mine", content: "Answer like a pirate.", notes: "Planted notes." }],
      activePromptId: "mine",
      audioSource: "system"
    }
    fs.writeFileSync(file, JSON.stringify(saved))
    const store = new SettingsStore(file)
    expect(store.get()).toEqual({ ...DEFAULT_SETTINGS, audioSource: "system" })
    store.update({ audioSource: "both" })
    expect(fs.readFileSync(file, "utf8")).not.toMatch(/outputLanguage|answerLength|prompts|activePromptId|pirate|Planted/)
  })
  it("normalizes malformed saved native boolean settings", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ autoLaunch: "yes", stealth: null }))
    const store = new SettingsStore(file)
    expect(store.get().autoLaunch).toBe(false)
    expect(store.get().stealth).toBe(true)
  })

  // Until the guide was finished or skipped it opens with the app: only a saved true says that it was.
  it("keeps that the setup guide was finished across a restart, and takes anything but a saved true for not finished", () => {
    const file = tmpFile()
    const store = new SettingsStore(file)
    expect(store.get().setupFinished).toBe(false)
    store.update({ setupFinished: true })
    expect(new SettingsStore(file).get().setupFinished).toBe(true)

    for (const saved of ["yes", 1, null, {}]) {
      fs.writeFileSync(file, JSON.stringify({ setupFinished: saved }))
      expect(new SettingsStore(file).get().setupFinished).toBe(false)
    }
  })

  it("takes the default for a saved value its setting cannot hold", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ audioSource: 42, audioDeviceId: { id: "usb" } }))
    expect(new SettingsStore(file).get()).toEqual(DEFAULT_SETTINGS)
  })

  // An earlier build kept the key of its own answers in this file, sealed. Nothing reads it any more, so it goes.
  it("erases at once what an earlier build saved and this one does not keep, the key it sealed there among it", () => {
    const file = tmpFile()
    const saved = {
      audioSource: "system",
      autoAnswer: "questions",
      ownKey: { baseUrl: "https://models.invalid/v1", model: "any", key: "enc:c2VhbGVkLW1hZGUtdXAta2V5" },
      __v: 4
    }
    fs.writeFileSync(file, JSON.stringify(saved))

    const store = new SettingsStore(file)

    expect(store.get()).toEqual({ ...DEFAULT_SETTINGS, audioSource: "system" })
    const written = fs.readFileSync(file, "utf8")
    expect(written).not.toMatch(/ownKey|autoAnswer|models\.invalid|c2VhbGVk/)
    expect(JSON.parse(written)).toMatchObject({ audioSource: "system" })
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it("leaves a file alone that holds only what it keeps, until a setting changes", () => {
    const file = tmpFile()
    const store = new SettingsStore(file)
    store.update({ audioSource: "system" })
    const written = fs.readFileSync(file, "utf8")
    fs.writeFileSync(file, `${written}\n`)

    expect(new SettingsStore(file).get().audioSource).toBe("system")

    expect(fs.readFileSync(file, "utf8")).toBe(`${written}\n`)
  })

  it("survives a corrupt file", () => {
    const file = tmpFile()
    fs.writeFileSync(file, "{not json")
    const store = new SettingsStore(file)
    expect(store.get()).toEqual(DEFAULT_SETTINGS)
  })

  it("notifies listeners", () => {
    const store = new SettingsStore(tmpFile())
    const seen: string[] = []
    const off = store.onChange((s) => seen.push(s.audioSource))
    store.update({ audioSource: "system" })
    off()
    store.update({ audioSource: "microphone" })
    expect(seen).toEqual(["system"])
  })
})

describe("shortcuts", () => {
  const unbound = (keys: object) => Object.entries(keys).filter(([, key]) => key !== "")

  it("binds no keys by default and keeps the ones a user set", () => {
    const store = new SettingsStore(tmpFile())
    expect(unbound(store.get().shortcuts)).toEqual([])
    store.update({ shortcuts: { chat: "Alt+X" } as never })
    expect(store.get().shortcuts.chat).toBe("Alt+X")
    expect(store.get().shortcuts.listen).toBe("")
  })

  it("keeps the keys a user binds across a reload", () => {
    const file = tmpFile()
    const store = new SettingsStore(file)
    store.update({ shortcuts: { ...DEFAULT_SHORTCUTS, toggleAll: "CommandOrControl+B", moveUp: "CommandOrControl+Up" } })
    expect(unbound(store.get().shortcuts)).toEqual([
      ["toggleAll", "CommandOrControl+B"],
      ["moveUp", "CommandOrControl+Up"]
    ])
    expect(unbound(new SettingsStore(file).get().shortcuts)).toEqual([
      ["toggleAll", "CommandOrControl+B"],
      ["moveUp", "CommandOrControl+Up"]
    ])
  })
})

/** Gives the event loop its turns until the log's stream has written what `there` looks for: no look waits on a clock. */
async function written(there: () => boolean): Promise<void> {
  while (!there()) await new Promise((resolve) => setImmediate(resolve))
}

function holds(file: string, text: string): boolean {
  return fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(text)
}

describe("logger", () => {
  it("writes lines and redacts secrets", async () => {
    const { Logger, redact } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "app.log")
    const logger = new Logger(file, "debug", false)
    logger.info("audio", "capture started", { opened: ["microphone", "system"] })
    logger.error("chat", "failed", new Error("boom"))
    await written(() => holds(file, "[chat] failed"))
    const text = fs.readFileSync(file, "utf8")
    expect(text).toContain("[audio] capture started")
    expect(text).toContain('"opened":["microphone","system"]')
    expect(text).toContain("ERROR [chat] failed Error: boom")

    expect(redact("Authorization: Bearer FixtureFixtureFixtureFixtureTail0")).not.toContain("Tail0")
    expect(redact("key=sk-or-v1-0123456789abcdef01234567")).toBe("key=sk-or-v1-01…")
    expect(redact("nothing secret here")).toBe("nothing secret here")
  })

  it("keeps the folder it creates and the log file readable only by the user, also after the log rotates", async () => {
    const { Logger } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "logs", "shell.log")
    const logger = new Logger(file, "info", false)
    logger.info("app", "starting")
    await written(() => holds(file, "starting"))
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)

    // One line past the 5 MB limit: the full file becomes shell.log.1 at once, and a new shell.log is started.
    logger.info("app", "x".repeat(5 * 1024 * 1024))
    expect(fs.existsSync(`${file}.1`)).toBe(true)
    logger.info("app", "after the rotation")
    await written(() => holds(file, "after the rotation"))
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  // A window's text is written as it came: a line break in it would begin a line that reads as one of the shell's own.
  it("writes each call as one line, a line break in its scope, its message or its data written as \\r or \\n", async () => {
    const { Logger } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "shell.log")
    const logger = new Logger(file, "info", false)
    const forged = "\n2026-12-08T14:00:00.000Z INFO  [app] quokka-word"

    logger.warn("renderer:chat", `Uncaught Error: made up${forged} (index.js:12)`)
    logger.info("ui:settings", "said", `made up\r${forged}`)
    logger.error("app", "start-up failed", new Error(`made up${forged}`))
    logger.info(`ui:settings${forged}`, "said")
    logger.info("app", "written")
    await written(() => holds(file, "[app] written"))

    const lines = fs.readFileSync(file, "utf8").split("\n")
    expect(lines.map((line) => line.replace(/^\S+ /, ""))).toEqual([
      "WARN  [renderer:chat] Uncaught Error: made up\\n2026-12-08T14:00:00.000Z INFO  [app] quokka-word (index.js:12)",
      "INFO  [ui:settings] said made up\\r\\n2026-12-08T14:00:00.000Z INFO  [app] quokka-word",
      "ERROR [app] start-up failed Error: made up\\n2026-12-08T14:00:00.000Z INFO  [app] quokka-word",
      "INFO  [ui:settings\\n2026-12-08T14:00:00.000Z INFO  [app] quokka-word] said",
      "INFO  [app] written",
      ""
    ])
  })

  // Read before the break is escaped: a token after "Bearer" and a line break is still a token.
  it("cuts short a token that follows Bearer and a line break", async () => {
    const { Logger } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "shell.log")
    const logger = new Logger(file, "info", false)

    logger.info("app", "header", "Authorization: Bearer\nFixtureFixtureFixtureFixtureTail0")
    await written(() => holds(file, "[app] header"))

    expect(fs.readFileSync(file, "utf8")).toMatch(/\[app\] header Authorization: Bearer\\nFixtur…\n$/)
  })

  // A scope read from the text alone could pass for one of the shell's own, whose lines an export keeps.
  it("writes what reaches the console under console: and the scope its text begins with, else console:main", async () => {
    const { Logger, captureConsole } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "shell.log")
    const logger = new Logger(file, "info", false)
    const printed: unknown[] = []
    const print = (...args: unknown[]): void => void printed.push(args[0])
    const target = { log: print, info: print, warn: print, error: print }

    captureConsole(logger, target)
    target.log("[app] quokka-word")
    target.warn("[settings]", new Error("made up"))
    target.error({ said: "quokka-word" })
    target.info("written")
    await written(() => holds(file, "written"))

    const lines = fs.readFileSync(file, "utf8").split("\n")
    expect(lines.map((line) => line.replace(/^\S+ /, ""))).toEqual([
      "INFO  [console:app] quokka-word",
      "WARN  [console:settings] Error: made up",
      'ERROR [console:main] {"said":"quokka-word"}',
      "INFO  [console:main] written",
      ""
    ])
    expect(printed).toEqual(["[app] quokka-word", "[settings]", { said: "quokka-word" }, "written"])
  })

  // A device's id marks this Mac wherever the log goes.
  it("logs each change of settings with whether a microphone was chosen, never its id", async () => {
    const { Logger, logSettingsChanges } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "shell.log")
    const logger = new Logger(file, "info", false)
    const settings = new SettingsStore(tmpFile())

    logSettingsChanges(logger, settings)
    settings.update({ audioDeviceId: "abc123def", audioSource: "both", stealth: true })
    settings.update({ audioDeviceId: "" })
    logger.info("app", "written")
    await written(() => holds(file, "[app] written"))

    const text = fs.readFileSync(file, "utf8")
    expect(text.split("\n").map((line) => line.replace(/^\S+ /, ""))).toEqual([
      'INFO  [settings] changed {"source":"both","microphone":"chosen","stealth":true}',
      'INFO  [settings] changed {"source":"both","microphone":"default","stealth":true}',
      "INFO  [app] written",
      ""
    ])
    expect(text).not.toContain("abc123def")
  })
})
