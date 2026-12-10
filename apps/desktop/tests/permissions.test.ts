import { describe, expect, it, vi } from "vitest"
import { installPermissionHandlers, permitted, type AppPages, type PermissionQuestion } from "../src/main/permissions"
import { appPage, capturePage, showsAppPage } from "../src/main/windows/page"
import type { WindowKind } from "../src/shared/types"

const OWN_FILE = "/Applications/Kuroko.app/Contents/Resources/app.asar/out/renderer/index.html"
const CAPTURE_FILE = "/Applications/Kuroko.app/Contents/Resources/app.asar/out/renderer/capture.html"
const INSTALLED: AppPages = { app: appPage(OWN_FILE, null), capture: capturePage(CAPTURE_FILE, null) }
const PANEL_URL = `file://${OWN_FILE}#/chat`
const SETTINGS_URL = `file://${OWN_FILE}#/settings`
const CAPTURE_URL = `file://${CAPTURE_FILE}`

/** The microphone, asked for by the capture window on the capture page: every case below changes one thing about it. */
const MICROPHONE: PermissionQuestion = { permission: "media", window: "capture", url: CAPTURE_URL, isMainFrame: true, media: ["audio"] }
const ask = (change: Partial<PermissionQuestion>, pages = INSTALLED): boolean => permitted({ ...MICROPHONE, ...change }, pages)
/** Writing the clipboard, asked for by the panel on the app's own page. */
const COPY: Partial<PermissionQuestion> = { permission: "clipboard-sanitized-write", window: "chat", url: PANEL_URL, media: null }

/** Every other permission Electron 45 names, and one it does not. */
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

describe("what the capture window is given while it shows the capture page", () => {
  it("the microphone", () => {
    expect(ask({})).toBe(true)
  })

  // Electron asks for system audio as a display capture, of the display's sound and its picture.
  it("system audio", () => {
    expect(ask({ permission: "display-capture", media: ["audio", "video"] })).toBe(true)
    expect(ask({ permission: "display-capture", media: null })).toBe(true)
  })

  // However it is asked for, the capture is answered with the Mac's sound and the window's own picture, and nothing more.
  it("a display capture, whatever devices it names", () => {
    for (const media of [["audio"], ["video"], []]) expect(ask({ permission: "display-capture", media })).toBe(true)
  })
})

describe("what the capture window is refused", () => {
  it("the camera, alone or together with the microphone", () => {
    expect(ask({ media: ["video"] })).toBe(false)
    expect(ask({ media: ["audio", "video"] })).toBe(false)
  })

  it("media that does not say which devices it is for", () => {
    expect(ask({ media: null })).toBe(false)
  })

  // Media names the microphone or the camera: a request that names neither is for nothing the page uses.
  it("media that names no device", () => {
    expect(ask({ media: [] })).toBe(false)
  })

  // It draws nothing, so it has nothing to copy.
  it("writing to the clipboard", () => {
    expect(ask({ permission: "clipboard-sanitized-write", media: null })).toBe(false)
  })

  it.each(NEVER_GRANTED)("%s", (permission) => {
    expect(ask({ permission, media: null })).toBe(false)
  })
})

describe("what the panel is given while it shows the app's own page", () => {
  it("writing to the clipboard, for its Copy buttons", () => {
    expect(ask(COPY)).toBe(true)
  })
})

// Audio is captured in a window of its own, so no window the user looks at has a device.
describe("what the panel is refused", () => {
  const panel = { window: "chat", url: PANEL_URL } as const

  it("the microphone", () => {
    expect(ask(panel)).toBe(false)
  })

  it("system audio", () => {
    expect(ask({ ...panel, permission: "display-capture", media: ["audio", "video"] })).toBe(false)
    expect(ask({ ...panel, permission: "display-capture", media: null })).toBe(false)
  })

  it("the camera", () => {
    expect(ask({ ...panel, media: ["video"] })).toBe(false)
  })

  it("media that names no device", () => {
    expect(ask({ ...panel, media: [] })).toBe(false)
  })

  it.each(NEVER_GRANTED)("%s", (permission) => {
    expect(ask({ ...panel, permission, media: null })).toBe(false)
  })
})

describe("who is refused everything", () => {
  /** What the capture window is given, and then what the panel is: each asked as the window that is given it, on its page. */
  const AUDIO: Array<Partial<PermissionQuestion>> = [
    {},
    { permission: "display-capture", media: ["audio", "video"] },
    { permission: "display-capture", media: null }
  ]
  // Media that names no device is how an Electron before 45 asked for system audio, and no window is given it.
  const refusedAudio = (change: Partial<PermissionQuestion>): boolean =>
    [...AUDIO, { media: [] }].every((wanted) => !ask({ ...wanted, ...change }))
  const refusedAll = (change: Partial<PermissionQuestion>): boolean => refusedAudio(change) && !ask({ ...COPY, ...change })

  it("the toolbar, which captures nothing", () => {
    expect(refusedAll({ window: "main" })).toBe(true)
    expect(refusedAll({ window: "main", url: `file://${OWN_FILE}#/main` })).toBe(true)
  })

  // It shows what the core says of itself and opens a folder: no device, screen or clipboard comes into that.
  it("the settings window, which uses no device at all", () => {
    const settings = { window: "settings", url: SETTINGS_URL } as const
    expect(refusedAll(settings)).toBe(true)
    expect(refusedAll({ window: "settings" })).toBe(true)
    expect(ask({ ...settings, media: ["video"] })).toBe(false)
    expect(NEVER_GRANTED.filter((permission) => ask({ ...settings, permission, media: null }))).toEqual([])
  })

  it("web contents that are not one of the app's windows", () => {
    expect(refusedAll({ window: null })).toBe(true)
    expect(refusedAll({ window: null, url: PANEL_URL })).toBe(true)
  })

  it("a frame inside the capture page, and one inside the panel's", () => {
    expect(refusedAll({ isMainFrame: false })).toBe(true)
  })

  it("a question that names no frame", () => {
    expect(refusedAll({ url: null })).toBe(true)
  })

  const ELSEWHERE = [
    ["another file", "file:///Applications/Kuroko.app/Contents/Resources/app.asar/out/renderer/other.html"],
    ["a file of the same name elsewhere", "file:///tmp/out/renderer/capture.html"],
    ["a file on another computer", `file://elsewhere.invalid${CAPTURE_FILE}`],
    ["a web page", "https://elsewhere.invalid/capture.html"],
    ["a development server, which an installed app has none of", "http://localhost:5175/capture.html"],
    ["no address at all", "about:blank"],
    ["nonsense", "not an address"]
  ]

  it.each([["the page the windows on screen show", PANEL_URL], ...ELSEWHERE])("the capture window when it shows %s", (_what, url) => {
    expect(refusedAudio({ url })).toBe(true)
  })

  it.each([["the capture page", CAPTURE_URL], ...ELSEWHERE])("the panel when it shows %s", (_what, url) => {
    expect(ask({ ...COPY, url })).toBe(false)
  })
})

describe("in a run from the source tree, where the pages come from the development server", () => {
  const SERVER = "http://localhost:5175"
  const DEVELOPMENT: AppPages = { app: appPage(OWN_FILE, SERVER), capture: capturePage(CAPTURE_FILE, SERVER) }
  const SERVED_CAPTURE = `${SERVER}/capture.html`

  it("the capture window is given the same things on the server's copy of the capture page", () => {
    expect(ask({ url: SERVED_CAPTURE }, DEVELOPMENT)).toBe(true)
    expect(ask({ url: SERVED_CAPTURE, permission: "display-capture", media: ["audio", "video"] }, DEVELOPMENT)).toBe(true)
    expect(ask({ url: SERVED_CAPTURE, media: ["video"] }, DEVELOPMENT)).toBe(false)
  })

  it("and the panel on the server's copy of the app's page", () => {
    expect(ask({ ...COPY, url: `${SERVER}/#/chat` }, DEVELOPMENT)).toBe(true)
    expect(ask({ ...COPY, url: SERVED_CAPTURE }, DEVELOPMENT)).toBe(false)
  })

  it.each([
    ["another port", "http://localhost:5176/capture.html"],
    ["another host", "http://elsewhere.invalid:5175/capture.html"],
    ["another page of the server", `${SERVER}/other.html`],
    ["the page the windows on screen show", `${SERVER}/#/chat`],
    ["the built file, which a development run does not load", CAPTURE_URL]
  ])("and the capture window is refused on %s", (_what, url) => {
    expect(ask({ url }, DEVELOPMENT)).toBe(false)
  })
})

describe("the app's own page", () => {
  it("is recognised whatever follows the #, and with a path written the way an address writes it", () => {
    const spaced = appPage("/Users/someone/My Apps/Kuroko.app/Contents/Resources/app.asar/out/renderer/index.html", null)
    expect(showsAppPage(INSTALLED.app, `file://${OWN_FILE}`)).toBe(true)
    expect(showsAppPage(INSTALLED.app, `file://${OWN_FILE}#/main`)).toBe(true)
    expect(
      showsAppPage(spaced, "file:///Users/someone/My%20Apps/Kuroko.app/Contents/Resources/app.asar/out/renderer/index.html#/chat")
    ).toBe(true)
  })
})

describe("the capture page", () => {
  it("is the app's own file in an installed app, and the development server's copy of it by the file's name", () => {
    expect(capturePage(CAPTURE_FILE, null)).toEqual({ file: CAPTURE_FILE })
    expect(capturePage(CAPTURE_FILE, "http://localhost:5175")).toEqual({ url: "http://localhost:5175/capture.html" })
    expect(capturePage(CAPTURE_FILE, "http://localhost:5175/")).toEqual({ url: "http://localhost:5175/capture.html" })
  })

  it("is another page than the one the windows on screen show", () => {
    expect(showsAppPage(INSTALLED.capture, CAPTURE_URL)).toBe(true)
    expect(showsAppPage(INSTALLED.capture, PANEL_URL)).toBe(false)
    expect(showsAppPage(INSTALLED.app, CAPTURE_URL)).toBe(false)
  })
})

describe("the handlers set on the session", () => {
  type RequestHandler = (contents: unknown, permission: string, callback: (granted: boolean) => void, details: object) => void
  type CheckHandler = (contents: unknown, permission: string, origin: string, details: object) => boolean
  type DisplayHandler = (request: { frame: unknown }, callback: (streams: unknown) => void) => void

  /** A frame as Electron hands one over. Its address cannot be read once it has gone: reading it then throws. */
  function frameAt(url: string) {
    const frame = {
      destroyed: false,
      isDestroyed: () => frame.destroyed,
      get url(): string {
        if (frame.destroyed) throw new Error("Render frame was disposed before WebFrameMain could be accessed")
        return url
      }
    }
    return frame
  }

  /** The app's windows as web contents, a session that keeps the handlers it is given, and what is reported of each request. */
  function install() {
    const captureFrame = frameAt(CAPTURE_URL)
    const panelFrame = frameAt(PANEL_URL)
    const capture = { name: "capture", mainFrame: captureFrame }
    const panel = { name: "panel", mainFrame: panelFrame }
    const toolbar = { name: "toolbar" }
    const settings = { name: "settings" }
    const kinds = new Map<unknown, WindowKind>([
      [panel, "chat"],
      [toolbar, "main"],
      [settings, "settings"]
    ])
    /** Which web contents each frame is in, as Electron knows it. */
    const frames = new Map<unknown, unknown>([
      [captureFrame, capture],
      [panelFrame, panel]
    ])
    const handlers = { request: null as RequestHandler | null, check: null as CheckHandler | null, display: null as DisplayHandler | null }
    const displayOptions: unknown[] = []
    const refused: PermissionQuestion[] = []
    const granted: PermissionQuestion[] = []
    installPermissionHandlers({
      session: {
        setPermissionRequestHandler: (handler: unknown) => (handlers.request = handler as RequestHandler),
        setPermissionCheckHandler: (handler: unknown) => (handlers.check = handler as CheckHandler),
        setDisplayMediaRequestHandler: (handler: unknown, options: unknown) => {
          handlers.display = handler as DisplayHandler
          displayOptions.push(options)
        }
      },
      windows: { kindOf: (contents) => kinds.get(contents) ?? null, isCapture: (contents) => (contents as unknown) === capture },
      contentsOf: (frame) => frames.get(frame) as never,
      pages: INSTALLED,
      refused: (question) => refused.push(question),
      granted: (question) => granted.push(question)
    })
    const request = (contents: unknown, permission: string, details: object): boolean => {
      const answer = vi.fn()
      handlers.request?.(contents, permission, answer, { requestingUrl: CAPTURE_URL, isMainFrame: true, ...details })
      expect(answer).toHaveBeenCalledOnce()
      return answer.mock.calls[0][0] as boolean
    }
    const check = (contents: unknown, permission: string, details: object): boolean | undefined =>
      handlers.check?.(contents, permission, "file:///", { requestingUrl: CAPTURE_URL, isMainFrame: true, ...details })
    /** What a request to capture the display, made by `frame`, is answered with. */
    const display = (frame: unknown): unknown => {
      const answer = vi.fn()
      handlers.display?.({ frame }, answer)
      expect(answer).toHaveBeenCalledOnce()
      return answer.mock.calls[0][0]
    }
    const named = (questions: PermissionQuestion[]): string[] => questions.map(({ permission, window }) => `${permission} ${window}`)
    /** The requests reported as refused, and the ones reported as granted. */
    const said = (): string[] => named(refused)
    const given = (): string[] => named(granted)
    return { capture, captureFrame, panel, panelFrame, toolbar, settings, frames, request, check, display, displayOptions, said, given }
  }

  it("grant a request for the microphone and for system audio from the capture window, and report each grant", () => {
    const { capture, request, said, given } = install()
    expect(request(capture, "media", { mediaTypes: ["audio"] })).toBe(true)
    expect(request(capture, "display-capture", { mediaTypes: ["audio", "video"] })).toBe(true)
    expect(request(capture, "display-capture", {})).toBe(true)
    expect(said()).toEqual([])
    expect(given()).toEqual(["media capture", "display-capture capture", "display-capture capture"])
  })

  it("grant the panel's request to write the clipboard, and nothing else of the panel's", () => {
    const { panel, request, said, given } = install()
    const asked = { requestingUrl: PANEL_URL }
    expect(request(panel, "clipboard-sanitized-write", asked)).toBe(true)
    expect(request(panel, "media", { ...asked, mediaTypes: ["audio"] })).toBe(false)
    expect(request(panel, "display-capture", { ...asked, mediaTypes: ["audio", "video"] })).toBe(false)
    expect(request(panel, "display-capture", asked)).toBe(false)
    expect(said()).toEqual(["media chat", "display-capture chat", "display-capture chat"])
    expect(given()).toEqual(["clipboard-sanitized-write chat"])
  })

  it("refuse a request for anything else, or from anywhere else, and report it", () => {
    const { capture, toolbar, request, said, given } = install()
    expect(request(capture, "media", { mediaTypes: ["audio", "video"] })).toBe(false)
    expect(request(capture, "media", { mediaTypes: [] })).toBe(false)
    expect(request(capture, "media", {})).toBe(false)
    expect(request(capture, "geolocation", {})).toBe(false)
    expect(request(capture, "clipboard-sanitized-write", {})).toBe(false)
    expect(request(toolbar, "media", { mediaTypes: ["audio"] })).toBe(false)
    expect(request({ name: "stranger" }, "media", { mediaTypes: ["audio"] })).toBe(false)
    expect(request(capture, "media", { mediaTypes: ["audio"], isMainFrame: false })).toBe(false)
    expect(request(capture, "media", { mediaTypes: ["audio"], requestingUrl: PANEL_URL })).toBe(false)
    expect(request(capture, "media", { mediaTypes: ["audio"], requestingUrl: "https://elsewhere.invalid/" })).toBe(false)
    expect(said()).toEqual([
      "media capture",
      "media capture",
      "media capture",
      "geolocation capture",
      "clipboard-sanitized-write capture",
      "media main",
      "media null",
      "media capture",
      "media capture",
      "media capture"
    ])
    expect(given()).toEqual([])
  })

  it("refuse the settings window everything another window is given, as a request and as a check", () => {
    const { settings, request, check, said } = install()
    for (const asked of [{ requestingUrl: SETTINGS_URL }, { requestingUrl: CAPTURE_URL }]) {
      expect(request(settings, "media", { ...asked, mediaTypes: ["audio"] })).toBe(false)
      expect(request(settings, "display-capture", { ...asked, mediaTypes: ["audio", "video"] })).toBe(false)
      expect(request(settings, "display-capture", asked)).toBe(false)
      expect(request(settings, "clipboard-sanitized-write", asked)).toBe(false)
      expect(check(settings, "media", { ...asked, mediaType: "audio" })).toBe(false)
      expect(check(settings, "clipboard-sanitized-write", asked)).toBe(false)
    }
    const each = ["media settings", "display-capture settings", "display-capture settings", "clipboard-sanitized-write settings"]
    expect(said()).toEqual([...each, ...each])
  })

  // The capture page reads the names of the microphones, which Chromium shows only to a page that passes this check.
  it("answer a check the way they answer a request", () => {
    const { capture, panel, toolbar, check, said, given } = install()
    expect(check(capture, "media", { mediaType: "audio" })).toBe(true)
    expect(check(capture, "media", { mediaType: "video" })).toBe(false)
    expect(check(capture, "media", { mediaType: "unknown" })).toBe(false)
    expect(check(capture, "display-capture", {})).toBe(true)
    expect(check(capture, "clipboard-sanitized-write", {})).toBe(false)
    expect(check(capture, "notifications", {})).toBe(false)
    expect(check(panel, "clipboard-sanitized-write", { requestingUrl: PANEL_URL })).toBe(true)
    expect(check(panel, "media", { mediaType: "audio", requestingUrl: PANEL_URL })).toBe(false)
    expect(check(panel, "media", { mediaType: "audio" })).toBe(false)
    expect(check(toolbar, "media", { mediaType: "audio" })).toBe(false)
    expect(check(null, "media", { mediaType: "audio" })).toBe(false)
    expect(check(capture, "media", { mediaType: "audio", requestingUrl: undefined })).toBe(false)
    // A page is checked over and over, for the same thing: only what it asks for is reported.
    expect(said()).toEqual([])
    expect(given()).toEqual([])
  })

  describe("for a request to capture the display", () => {
    // The video is the frame's own window, which the page lets go of at once: the audio is what was asked for.
    it("give the capture window what the Mac plays, with no picker shown, and report it", () => {
      const { captureFrame, display, displayOptions, said, given } = install()
      expect(display(captureFrame)).toEqual({ video: captureFrame, audio: "loopback" })
      expect(displayOptions).toEqual([{ useSystemPicker: false }])
      expect(said()).toEqual([])
      expect(given()).toEqual(["display-capture capture"])
    })

    it("give the panel nothing, and report it", () => {
      const { panelFrame, display, said, given } = install()
      expect(display(panelFrame)).toBeNull()
      expect(said()).toEqual(["display-capture chat"])
      expect(given()).toEqual([])
    })

    it("give nothing to a frame inside the capture window, nor to the capture window on another page", () => {
      const { capture, frames, display, said } = install()
      const inner = frameAt(CAPTURE_URL)
      frames.set(inner, capture)
      expect(display(inner)).toBeNull()
      capture.mainFrame = frameAt(PANEL_URL)
      frames.set(capture.mainFrame, capture)
      expect(display(capture.mainFrame)).toBeNull()
      expect(said()).toEqual(["display-capture capture", "display-capture capture"])
    })

    it("give nothing to a frame of no window of the app's, nor to a request that names no frame", () => {
      const { display, said } = install()
      expect(display(frameAt(CAPTURE_URL))).toBeNull()
      expect(display(null)).toBeNull()
      expect(said()).toEqual(["display-capture null", "display-capture null"])
    })

    // Electron throws when a frame that has gone is read, and again when it is given as a stream.
    it("give nothing to a frame that has gone, without reading it", () => {
      const { captureFrame, display, said } = install()
      captureFrame.destroyed = true
      expect(display(captureFrame)).toBeNull()
      expect(said()).toEqual(["display-capture null"])
    })
  })
})
