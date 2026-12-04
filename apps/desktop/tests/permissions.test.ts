import { describe, expect, it, vi } from "vitest"
import { installPermissionHandlers, permitted, type PermissionQuestion } from "../src/main/permissions"
import { appPage, showsAppPage } from "../src/main/windows/page"
import type { WindowKind } from "../src/shared/types"

const OWN_FILE = "/Applications/Kuroko.app/Contents/Resources/app.asar/out/renderer/index.html"
const INSTALLED = appPage(OWN_FILE, null)
const PANEL_URL = `file://${OWN_FILE}#/chat`
const SETTINGS_URL = `file://${OWN_FILE}#/settings`

/** The microphone, asked for by the panel on the app's own page: every case below changes one thing about it. */
const MICROPHONE: PermissionQuestion = { permission: "media", window: "chat", url: PANEL_URL, isMainFrame: true, media: ["audio"] }
const ask = (change: Partial<PermissionQuestion>, page = INSTALLED): boolean => permitted({ ...MICROPHONE, ...change }, page)

/** Every other permission Electron 44 names, and one it does not. */
const NEVER_GRANTED = [
  "ar",
  "automatic-fullscreen",
  "background-fetch",
  "background-sync",
  "captured-surface-control",
  "clipboard-read",
  "deprecated-sync-clipboard-read",
  "fileSystem",
  "fullscreen",
  "geolocation",
  "geolocation-approximate",
  "hand-tracking",
  "hid",
  "idle-detection",
  "keyboardLock",
  "local-fonts",
  "local-network",
  "local-network-access",
  "loopback-network",
  "mediaKeySystem",
  "midi",
  "midiSysex",
  "nfc",
  "notifications",
  "openExternal",
  "payment-handler",
  "periodic-background-sync",
  "persistent-storage",
  "pointerLock",
  "screen-wake-lock",
  "sensors",
  "serial",
  "smart-card",
  "speaker-selection",
  "storage-access",
  "system-wake-lock",
  "top-level-storage-access",
  "usb",
  "vr",
  "web-app-installation",
  "web-printing",
  "window-management",
  "unknown",
  "a-permission-added-later"
]

describe("what the panel is given while it shows the app's own page", () => {
  it("the microphone", () => {
    expect(ask({})).toBe(true)
  })

  // Electron asks for system audio as media that names neither a microphone nor a camera.
  it("system audio", () => {
    expect(ask({ media: [] })).toBe(true)
    expect(ask({ permission: "display-capture", media: null })).toBe(true)
  })

  it("writing to the clipboard, for its Copy buttons", () => {
    expect(ask({ permission: "clipboard-sanitized-write", media: null })).toBe(true)
  })
})

describe("what the panel is refused", () => {
  it("the camera, alone or together with the microphone", () => {
    expect(ask({ media: ["video"] })).toBe(false)
    expect(ask({ media: ["audio", "video"] })).toBe(false)
  })

  it("media that does not say which devices it is for", () => {
    expect(ask({ media: null })).toBe(false)
  })

  it.each(NEVER_GRANTED)("%s", (permission) => {
    expect(ask({ permission, media: null })).toBe(false)
  })
})

describe("who is refused everything", () => {
  const WANTED: Array<Partial<PermissionQuestion>> = [
    {},
    { media: [] },
    { permission: "display-capture", media: null },
    { permission: "clipboard-sanitized-write", media: null }
  ]
  const refusedAll = (change: Partial<PermissionQuestion>): boolean => WANTED.every((wanted) => !ask({ ...wanted, ...change }))

  it("the toolbar, which captures nothing", () => {
    expect(refusedAll({ window: "main" })).toBe(true)
  })

  // It shows what the core says of itself and opens a folder: no device, screen or clipboard comes into that.
  it("the settings window, which uses no device at all", () => {
    const settings = { window: "settings", url: SETTINGS_URL } as const
    expect(refusedAll(settings)).toBe(true)
    expect(ask({ ...settings, media: ["video"] })).toBe(false)
    expect(NEVER_GRANTED.filter((permission) => ask({ ...settings, permission, media: null }))).toEqual([])
  })

  it("web contents that are not one of the app's windows", () => {
    expect(refusedAll({ window: null })).toBe(true)
  })

  it("a frame inside the panel's page", () => {
    expect(refusedAll({ isMainFrame: false })).toBe(true)
  })

  it("a question that names no frame", () => {
    expect(refusedAll({ url: null })).toBe(true)
  })

  it.each([
    ["another file", "file:///Applications/Kuroko.app/Contents/Resources/app.asar/out/renderer/other.html#/chat"],
    ["a file of the same name elsewhere", "file:///tmp/out/renderer/index.html#/chat"],
    ["a file on another computer", `file://elsewhere.invalid${OWN_FILE}#/chat`],
    ["a web page", "https://elsewhere.invalid/index.html#/chat"],
    ["a development server, which an installed app has none of", "http://localhost:5175/#/chat"],
    ["no address at all", "about:blank"],
    ["nonsense", "not an address"]
  ])("the panel when it shows %s", (_what, url) => {
    expect(refusedAll({ url })).toBe(true)
  })
})

describe("in a run from the source tree, where the page comes from the development server", () => {
  const DEVELOPMENT = appPage(OWN_FILE, "http://localhost:5175")

  it("the panel is given the same things on the server's page", () => {
    expect(ask({ url: "http://localhost:5175/#/chat" }, DEVELOPMENT)).toBe(true)
    expect(ask({ url: "http://localhost:5175/#/chat", media: ["video"] }, DEVELOPMENT)).toBe(false)
  })

  it.each([
    ["another port", "http://localhost:5176/#/chat"],
    ["another host", "http://elsewhere.invalid:5175/#/chat"],
    ["another page of the server", "http://localhost:5175/other.html#/chat"],
    ["the built file, which a development run does not load", PANEL_URL]
  ])("and refused on %s", (_what, url) => {
    expect(ask({ url }, DEVELOPMENT)).toBe(false)
  })
})

describe("the app's own page", () => {
  it("is recognised whatever follows the #, and with a path written the way an address writes it", () => {
    const spaced = appPage("/Users/someone/My Apps/Kuroko.app/Contents/Resources/app.asar/out/renderer/index.html", null)
    expect(showsAppPage(INSTALLED, `file://${OWN_FILE}`)).toBe(true)
    expect(showsAppPage(INSTALLED, `file://${OWN_FILE}#/main`)).toBe(true)
    expect(
      showsAppPage(spaced, "file:///Users/someone/My%20Apps/Kuroko.app/Contents/Resources/app.asar/out/renderer/index.html#/chat")
    ).toBe(true)
  })
})

describe("the handlers set on the session", () => {
  type RequestHandler = (contents: unknown, permission: string, callback: (granted: boolean) => void, details: object) => void
  type CheckHandler = (contents: unknown, permission: string, origin: string, details: object) => boolean

  /** The app's windows as web contents, a session that keeps the handlers it is given, and the refusals reported. */
  function install() {
    const panel = { name: "panel" }
    const toolbar = { name: "toolbar" }
    const settings = { name: "settings" }
    const kinds = new Map<unknown, WindowKind>([
      [panel, "chat"],
      [toolbar, "main"],
      [settings, "settings"]
    ])
    const handlers = { request: null as RequestHandler | null, check: null as CheckHandler | null }
    const refused: PermissionQuestion[] = []
    installPermissionHandlers({
      session: {
        setPermissionRequestHandler: (handler: unknown) => (handlers.request = handler as RequestHandler),
        setPermissionCheckHandler: (handler: unknown) => (handlers.check = handler as CheckHandler)
      },
      windows: { kindOf: (contents) => kinds.get(contents) ?? null },
      page: INSTALLED,
      refused: (question) => refused.push(question)
    })
    const request = (contents: unknown, permission: string, details: object): boolean => {
      const answer = vi.fn()
      handlers.request?.(contents, permission, answer, { requestingUrl: PANEL_URL, isMainFrame: true, ...details })
      expect(answer).toHaveBeenCalledOnce()
      return answer.mock.calls[0][0] as boolean
    }
    const check = (contents: unknown, permission: string, details: object): boolean | undefined =>
      handlers.check?.(contents, permission, "file:///", { requestingUrl: PANEL_URL, isMainFrame: true, ...details })
    return { panel, toolbar, settings, request, check, refused }
  }

  it("grant a request for the microphone and for system audio from the panel", () => {
    const { panel, request, refused } = install()
    expect(request(panel, "media", { mediaTypes: ["audio"] })).toBe(true)
    expect(request(panel, "media", { mediaTypes: [] })).toBe(true)
    expect(request(panel, "clipboard-sanitized-write", {})).toBe(true)
    expect(refused).toEqual([])
  })

  it("refuse a request for anything else, or from anywhere else, and report it", () => {
    const { panel, toolbar, request, refused } = install()
    expect(request(panel, "media", { mediaTypes: ["audio", "video"] })).toBe(false)
    expect(request(panel, "media", {})).toBe(false)
    expect(request(panel, "geolocation", {})).toBe(false)
    expect(request(toolbar, "media", { mediaTypes: ["audio"] })).toBe(false)
    expect(request({ name: "stranger" }, "media", { mediaTypes: ["audio"] })).toBe(false)
    expect(request(panel, "media", { mediaTypes: ["audio"], isMainFrame: false })).toBe(false)
    expect(request(panel, "media", { mediaTypes: ["audio"], requestingUrl: "https://elsewhere.invalid/" })).toBe(false)
    expect(refused.map(({ permission, window }) => `${permission} ${window}`)).toEqual([
      "media chat",
      "media chat",
      "geolocation chat",
      "media main",
      "media null",
      "media chat",
      "media chat"
    ])
  })

  it("refuse the settings window everything the panel is given, as a request and as a check", () => {
    const { settings, request, check, refused } = install()
    const asked = { requestingUrl: SETTINGS_URL }
    expect(request(settings, "media", { ...asked, mediaTypes: ["audio"] })).toBe(false)
    expect(request(settings, "media", { ...asked, mediaTypes: [] })).toBe(false)
    expect(request(settings, "display-capture", asked)).toBe(false)
    expect(request(settings, "clipboard-sanitized-write", asked)).toBe(false)
    expect(check(settings, "media", { ...asked, mediaType: "audio" })).toBe(false)
    expect(check(settings, "clipboard-sanitized-write", asked)).toBe(false)
    expect(refused.map(({ permission, window }) => `${permission} ${window}`)).toEqual([
      "media settings",
      "media settings",
      "display-capture settings",
      "clipboard-sanitized-write settings"
    ])
  })

  // The panel reads the names of the microphones, which Chromium shows only to a page that passes this check.
  it("answer a check the way they answer a request", () => {
    const { panel, toolbar, check } = install()
    expect(check(panel, "media", { mediaType: "audio" })).toBe(true)
    expect(check(panel, "media", { mediaType: "video" })).toBe(false)
    expect(check(panel, "media", { mediaType: "unknown" })).toBe(false)
    expect(check(panel, "clipboard-sanitized-write", {})).toBe(true)
    expect(check(panel, "notifications", {})).toBe(false)
    expect(check(toolbar, "media", { mediaType: "audio" })).toBe(false)
    expect(check(null, "media", { mediaType: "audio" })).toBe(false)
    expect(check(panel, "media", { mediaType: "audio", requestingUrl: undefined })).toBe(false)
  })
})
