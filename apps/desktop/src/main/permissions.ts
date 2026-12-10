import type { Session, WebContents, WebFrameMain } from "electron"
import type { WindowKind } from "../shared/types"
import { showsAppPage, type AppPage } from "./windows/page"

/** A permission a frame asks for, or is checked for, reduced to what the answer depends on. */
export interface PermissionQuestion {
  permission: string
  /** Which of the app's windows the frame is in, the one that captures audio included; null when it is in none of them. */
  window: WindowKind | "capture" | null
  /** The frame's address; null when the question names no frame. */
  url: string | null
  isMainFrame: boolean
  /**
   * The devices asked for: the microphone ("audio") and the camera ("video") for "media", the display's sound ("audio") and
   * picture ("video") for "display-capture"; null when the question does not say.
   */
  media: readonly string[] | null
}

/** The app's two pages: the one every window on screen shows, and the one audio is captured on. */
export interface AppPages {
  app: AppPage
  capture: AppPage
}

/**
 * Whether to grant it. Electron grants everything when nobody answers, so everything is refused here but two things.
 * The capture window, on the capture page, is given audio: the microphone, never the camera, and system audio, which
 * is asked for as a display capture. The panel's Copy buttons write the clipboard.
 */
export function permitted(question: PermissionQuestion, pages: AppPages): boolean {
  const { permission, window, url, isMainFrame, media } = question
  if (!isMainFrame || url === null) return false
  if (window === "capture" && showsAppPage(pages.capture, url)) {
    return permission === "media" ? media !== null && media.includes("audio") && !media.includes("video") : permission === "display-capture"
  }
  return window === "chat" && permission === "clipboard-sanitized-write" && showsAppPage(pages.app, url)
}

interface PermissionDeps {
  session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler" | "setDisplayMediaRequestHandler">
  windows: { kindOf(contents: WebContents): WindowKind | null; isCapture(contents: WebContents): boolean }
  /** The web contents a frame is in, as Electron's `webContents.fromFrame` finds them. */
  contentsOf(frame: WebFrameMain): WebContents | undefined
  pages: AppPages
  /** Told of each refused request, so that a feature stopped by a refusal can be found in the log. */
  refused: (question: PermissionQuestion) => void
  /** Told of each granted request, so that the log shows when a source that does not open was not held back here. */
  granted: (question: PermissionQuestion) => void
}

/**
 * Answers every permission request and every permission check of the session with `permitted`, and a request to
 * capture the display with system audio for a frame that is permitted it and with nothing for any other.
 */
export function installPermissionHandlers({ session, windows, contentsOf, pages, refused, granted }: PermissionDeps): void {
  const windowOf = (contents: WebContents | null | undefined): PermissionQuestion["window"] => {
    if (!contents) return null
    return windows.isCapture(contents) ? "capture" : windows.kindOf(contents)
  }
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const media = "mediaTypes" in details ? (details.mediaTypes ?? null) : null
    const url = details.requestingUrl ?? null
    const question = { permission, window: windowOf(contents), url, isMainFrame: details.isMainFrame, media }
    const allowed = permitted(question, pages)
    if (allowed) granted(question)
    else refused(question)
    callback(allowed)
  })
  session.setPermissionCheckHandler((contents, permission, _origin, details) => {
    const media = details.mediaType === "audio" || details.mediaType === "video" ? [details.mediaType] : null
    const question = { permission, window: windowOf(contents), url: details.requestingUrl ?? null, isMainFrame: details.isMainFrame, media }
    return permitted(question, pages)
  })
  session.setDisplayMediaRequestHandler(
    (request, callback) => {
      // A frame that has gone is in no window, and nothing of it may be read.
      const frame = request.frame && !request.frame.isDestroyed() ? request.frame : null
      const contents = frame ? contentsOf(frame) : null
      const isMainFrame = frame !== null && frame === contents?.mainFrame
      const question = { permission: "display-capture", window: windowOf(contents), url: frame?.url ?? null, isMainFrame, media: null }
      if (frame === null || !permitted(question, pages)) {
        refused(question)
        callback(null)
        return
      }
      // No picker is shown. The audio is what the Mac plays: a CoreAudio tap, which macOS 13 and later have and which
      // needs NSAudioCaptureUsageDescription in the app's Info.plist. The video is the frame's own window, which nothing uses.
      granted(question)
      callback({ video: frame, audio: "loopback" })
    },
    { useSystemPicker: false }
  )
}
