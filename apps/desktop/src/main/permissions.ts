import type { Session, WebContents } from "electron"
import type { WindowKind } from "../shared/types"
import { showsAppPage, type AppPage } from "./windows/page"

/** A permission a frame asks for, or is checked for, reduced to what the answer depends on. */
export interface PermissionQuestion {
  permission: string
  /** Which of the app's windows the frame is in; null when it is in none of them. */
  window: WindowKind | null
  /** The frame's address; null when the question names no frame. */
  url: string | null
  isMainFrame: boolean
  /** For "media": the capture devices asked for. System audio names none. Null when the question does not say. */
  media: readonly string[] | null
}

// Besides "media": system audio can also be asked for as a display capture, and the Copy buttons write the clipboard.
const PANEL_PERMISSIONS: ReadonlySet<string> = new Set(["display-capture", "clipboard-sanitized-write"])

/**
 * Whether to grant it. Electron grants everything when nobody answers, so everything is refused here except what
 * the panel needs while it shows the app's own page: audio capture, never the camera, and the two above.
 */
export function permitted(question: PermissionQuestion, page: AppPage): boolean {
  const { permission, window, url, isMainFrame, media } = question
  if (window !== "chat" || !isMainFrame || url === null || !showsAppPage(page, url)) return false
  if (permission === "media") return media !== null && !media.includes("video")
  return PANEL_PERMISSIONS.has(permission)
}

interface PermissionDeps {
  session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">
  windows: { kindOf(contents: WebContents): WindowKind | null }
  page: AppPage
  /** Told of each refused request, so that a feature stopped by a refusal can be found in the log. */
  refused: (question: PermissionQuestion) => void
}

/** Answers every permission request and every permission check of the session with `permitted`. */
export function installPermissionHandlers({ session, windows, page, refused }: PermissionDeps): void {
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const media = "mediaTypes" in details ? (details.mediaTypes ?? null) : null
    const url = details.requestingUrl ?? null
    const question = { permission, window: windows.kindOf(contents), url, isMainFrame: details.isMainFrame, media }
    const granted = permitted(question, page)
    if (!granted) refused(question)
    callback(granted)
  })
  session.setPermissionCheckHandler((contents, permission, _origin, details) => {
    const media = details.mediaType === "audio" || details.mediaType === "video" ? [details.mediaType] : null
    const window = contents ? windows.kindOf(contents) : null
    return permitted({ permission, window, url: details.requestingUrl ?? null, isMainFrame: details.isMainFrame, media }, page)
  })
}
