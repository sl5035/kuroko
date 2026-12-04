import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SettingsStore } from "../src/main/services/settings"
import { DEFAULT_PROMPT, DEFAULT_SHORTCUTS } from "../src/shared/types"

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
    expect(store.get().outputLanguage).toBe("en")
    store.update({ outputLanguage: "ru", stealth: false })
    const reloaded = new SettingsStore(file)
    expect(reloaded.get().outputLanguage).toBe("ru")
    expect(reloaded.get().stealth).toBe(false)
  })

  it("tightens an existing settings file without requiring an update", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ outputLanguage: "fr" }), { mode: 0o644 })
    fs.chmodSync(path.dirname(file), 0o755)
    const store = new SettingsStore(file)
    expect(store.get().outputLanguage).toBe("fr")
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
      outputLanguage: "fr"
    }
    fs.writeFileSync(file, JSON.stringify(saved))
    const store = new SettingsStore(file)
    expect(store.get()).toMatchObject({ outputLanguage: "fr", shortcuts: { listen: "Alt+L" } })
    const gone = /existing-device-id|fixture-token|fixture@example\.invalid|transcriptionEngine|dashboard/
    expect(JSON.stringify(store.get())).not.toMatch(gone)
    expect(JSON.stringify(store.view())).not.toMatch(gone)
    store.update({ outputLanguage: "de" })
    expect(fs.readFileSync(file, "utf8")).not.toMatch(gone)
  })
  it("normalizes malformed saved native boolean settings", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ autoLaunch: "yes", stealth: null }))
    const store = new SettingsStore(file)
    expect(store.get().autoLaunch).toBe(false)
    expect(store.get().stealth).toBe(true)
  })

  it("never ends up without a prompt or with a dangling active id", () => {
    const store = new SettingsStore(tmpFile())
    store.update({ prompts: [], activePromptId: "nope" })
    expect(store.get().prompts).toEqual([DEFAULT_PROMPT])
    expect(store.get().activePromptId).toBe(DEFAULT_PROMPT.id)
    store.update({
      prompts: [
        { id: "a", title: "A", content: "x" },
        { id: "b", title: "B", content: "y" }
      ],
      activePromptId: "b"
    })
    expect(store.activePrompt().id).toBe("b")
    store.update({ prompts: [{ id: "a", title: "A", content: "x" }] })
    expect(store.activePrompt().id).toBe("a")
  })

  it("survives a corrupt file", () => {
    const file = tmpFile()
    fs.writeFileSync(file, "{not json")
    const store = new SettingsStore(file)
    expect(store.get().outputLanguage).toBe("en")
  })

  it("recovers when every saved prompt is malformed", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ prompts: [null, { id: 5 }, { content: false }], activePromptId: "missing" }))
    const store = new SettingsStore(file)
    expect(store.activePrompt()).toEqual(DEFAULT_PROMPT)
  })

  it("notifies listeners", () => {
    const store = new SettingsStore(tmpFile())
    const seen: string[] = []
    const off = store.onChange((s) => seen.push(s.outputLanguage))
    store.update({ outputLanguage: "fr" })
    off()
    store.update({ outputLanguage: "de" })
    expect(seen).toEqual(["fr"])
  })
})

describe("prompt migration", () => {
  it("upgrades a saved copy of any earlier default, keeps custom prompts", async () => {
    const { LEGACY_DEFAULT_SYSTEM_PROMPTS, DEFAULT_SYSTEM_PROMPT } = await import("../src/shared/types")
    expect(LEGACY_DEFAULT_SYSTEM_PROMPTS).toHaveLength(3)
    for (const old of LEGACY_DEFAULT_SYSTEM_PROMPTS) {
      const file = tmpFile()
      fs.writeFileSync(
        file,
        JSON.stringify({
          prompts: [
            // CRLF line endings must not defeat the comparison.
            { id: "default", title: "Meeting assistant", content: old.replace(/\n/g, "\r\n") },
            { id: "mine", title: "Mine", content: "Answer like a pirate." }
          ],
          activePromptId: "default"
        })
      )
      const prompts = new SettingsStore(file).get().prompts
      expect(prompts[0].content).toBe(DEFAULT_SYSTEM_PROMPT)
      expect(prompts[1].content).toBe("Answer like a pirate.")
    }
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

  it("unbinds shortcuts still on the old Ctrl+Alt defaults, keeping custom keys", () => {
    const file = tmpFile()
    fs.writeFileSync(
      file,
      JSON.stringify({
        shortcuts: {
          toggleAll: "CommandOrControl+Alt+B",
          chat: "CommandOrControl+Alt+C",
          listen: "Shift+F9",
          moveLeft: "CommandOrControl+Alt+Left"
        }
      })
    )
    expect(unbound(new SettingsStore(file).get().shortcuts)).toEqual([["listen", "Shift+F9"]])
  })

  it("keeps a key the user binds, even one that used to be a default, across a reload", () => {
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

  it("unbinds shortcuts still on the plain Ctrl defaults, keeping custom keys", () => {
    const file = tmpFile()
    fs.writeFileSync(
      file,
      JSON.stringify({
        __v: 3,
        shortcuts: {
          showToolbar: "CommandOrControl+Space",
          toggleAll: "CommandOrControl+B",
          listen: "CommandOrControl+L",
          chat: "CommandOrControl+Shift+C",
          screenshot: "CommandOrControl+Enter",
          dashboard: "CommandOrControl+D",
          moveLeft: "CommandOrControl+Left",
          moveRight: "CommandOrControl+Right",
          moveUp: "Alt+Up",
          moveDown: "CommandOrControl+Down"
        }
      })
    )
    expect(unbound(new SettingsStore(file).get().shortcuts)).toEqual([["moveUp", "Alt+Up"]])

    const retired = tmpFile()
    fs.writeFileSync(retired, JSON.stringify({ shortcuts: { chat: "CommandOrControl+C" } }))
    expect(new SettingsStore(retired).get().shortcuts.chat).toBe("")
  })
})

describe("logger", () => {
  it("writes lines and redacts secrets", async () => {
    const { Logger, redact } = await import("../src/main/services/logger")
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-log-"))
    dirs.push(dir)
    const file = path.join(dir, "app.log")
    const logger = new Logger(file, "debug", false)
    logger.info("audio", "capture started", { opened: ["microphone", "system"] })
    logger.error("chat", "failed", new Error("boom"))
    await new Promise((r) => setTimeout(r, 60))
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
    await vi.waitFor(() => expect(fs.statSync(file).mode & 0o777).toBe(0o600))
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700)

    // One line past the 5 MB limit: the full file becomes shell.log.1 at once, and a new shell.log is started.
    logger.info("app", "x".repeat(5 * 1024 * 1024))
    expect(fs.existsSync(`${file}.1`)).toBe(true)
    logger.info("app", "after the rotation")
    await vi.waitFor(() => expect(fs.readFileSync(file, "utf8")).toContain("after the rotation"))
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })
})

describe("auto-answer", () => {
  it("is off for a new install, and turned off once for settings saved before 1.2.5", () => {
    const file = tmpFile()
    expect(new SettingsStore(file).get().autoAnswer).toBe("off")
    fs.writeFileSync(file, JSON.stringify({ autoAnswer: "questions", __v: 2 }))
    expect(new SettingsStore(file).get().autoAnswer).toBe("off")
  })

  it("keeps the user's choice made after that", () => {
    const file = tmpFile()
    fs.writeFileSync(file, JSON.stringify({ autoAnswer: "questions", __v: 2 }))
    const store = new SettingsStore(file)
    store.update({ autoAnswer: "always" })
    expect(new SettingsStore(file).get().autoAnswer).toBe("always")
  })

  it("is available only with the user's own key", async () => {
    const { autoAnswerAllowed } = await import("../src/shared/types")
    expect(autoAnswerAllowed({ ownKey: { baseUrl: "http://localhost:11434/v1", model: "llama3.2", key: "" } })).toBe(true)
    expect(autoAnswerAllowed({ ownKey: { baseUrl: "http://localhost:11434/v1", model: "llama3.2", hasKey: false } })).toBe(true)
    expect(autoAnswerAllowed({ ownKey: null })).toBe(false)
    // A window asks before its settings have loaded.
    expect(autoAnswerAllowed(null)).toBe(false)
  })
})
