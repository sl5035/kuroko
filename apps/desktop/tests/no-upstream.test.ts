import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { Llm } from "../src/main/services/llm"
import type { SecretBox } from "../src/main/services/ownKey"

const THIS_FILE = fileURLToPath(import.meta.url)
const APP_ROOT = path.resolve(path.dirname(THIS_FILE), "..")
/** Installed packages and build output are not the app's source. */
const NOT_SOURCE = new Set(["node_modules", "out", "release"])

/**
 * How upstream's app was named and how it reached upstream's servers. None of it may come back. One letter of each
 * name is bracketed so that a search of the repository for the name finds only where the code's origin is recorded.
 */
const UPSTREAM: Array<[what: string, pattern: RegExp]> = [
  ["the relay's host", /aiprimetech/i],
  ["upstream's name, which the host of its account service and update feed held too", /meeting[l]y/i],
  ["the prefix of an upstream environment variable and of the relay's shared token", /ig[p]t/i],
  ["the vendor in upstream's bundle id", /dawn[x]r/i],
  ["a relay endpoint", /\/v1\/(usage|listen)\b/],
  ["an account service endpoint", /\/api\/app\//]
]

/** Every host the app's own code names, and why. A new destination fails the test until it is added here. */
const PINNED_HOSTS: Record<string, string> = {
  "api.openai.com": "an own-key preset",
  localhost:
    "the Ollama own-key preset, the development server in the policy for the page it serves, and the scripted speech-to-text provider the end-to-end tests run on this Mac",
  "openrouter.ai": "an own-key preset",
  "www.apple.com": "the property-list DTD named in the entitlements file; nothing fetches it"
}

interface SourceFile {
  /** Its path inside the app. */
  name: string
  text: string
}

/** Every text file of the app, tests included, except this one: it has to spell out what it forbids. */
function sourceFiles(folder = APP_ROOT): SourceFile[] {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry): SourceFile[] => {
    const file = path.join(folder, entry.name)
    if (entry.isDirectory()) return NOT_SOURCE.has(entry.name) ? [] : sourceFiles(file)
    if (!entry.isFile() || file === THIS_FILE) return []
    const text = fs.readFileSync(file, "utf8")
    // A NUL byte marks an image or another binary: not source, and its metadata may hold addresses of its own.
    return text.includes("\0") ? [] : [{ name: path.relative(APP_ROOT, file), text }]
  })
}

// There is no Kuroko server: a request goes to the endpoint the user configured, or nowhere.
describe("network destinations", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("upstream's names, hosts, endpoints and shared token appear nowhere in the app's source", () => {
    const found = sourceFiles().flatMap(({ name, text }) =>
      UPSTREAM.filter(([, pattern]) => pattern.test(text)).map(([what]) => `${name}: ${what}`)
    )
    expect(found).toEqual([])
  })

  it("the app's own code names only the pinned hosts", () => {
    const hosts = new Set<string>()
    for (const { name, text } of sourceFiles()) {
      if (name.startsWith(`tests${path.sep}`)) continue
      for (const [, host] of text.matchAll(/\b(?:https?|wss?):\/\/([a-z0-9.-]+)/gi)) hosts.add(host.toLowerCase())
    }
    expect([...hosts].sort()).toEqual(Object.keys(PINNED_HOSTS).sort())
  })

  it("answers without an own key point to the own-key setup, and nothing is sent", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    // With no own key there is no key to open, so this stand-in for the Keychain is never asked.
    const box: SecretBox = { encrypt: (key) => key, decrypt: (key) => key }
    const llm = new Llm({ get: () => ({ ownKey: null }) as never }, box)
    await expect(llm.chat([{ role: "user", content: "hi" }], () => {})).rejects.toThrow(/own API key/)
    await expect(llm.vision("AAAA", "What is on screen?")).rejects.toThrow(/own API key/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
