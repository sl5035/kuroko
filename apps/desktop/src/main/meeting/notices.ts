import type { MeetingNotice } from "../../shared/meeting"
import type { CaptureManagerStatus } from "../capture/manager"

/** What a window is told of something the capture said of itself, or null for what the core tells of instead. */
export function captureNotice(said: CaptureManagerStatus): MeetingNotice | null {
  switch (said.status) {
    case "opened":
      return { code: "source_opened", source: said.source }
    case "failed":
      return { code: "source_failed", source: said.source, failure: said.code, reopening: said.reopening }
    case "swapped":
      return { code: "source_swapped", source: said.source, fellBack: said.fellBack }
    case "waiting":
      return { code: "source_waiting", source: said.source }
    case "silent":
      return { code: "source_silent", source: said.source }
    case "heard":
      return { code: "source_heard", source: said.source }
    case "starting":
      return { code: "capture_starting" }
    case "started":
      return { code: "capture_running" }
    case "restarting":
      return { code: "capture_restarting" }
    case "stopped":
      // A capture that was asked to stop ends with its meeting's pause or end, which the core tells of.
      return said.reason === "asked" ? null : { code: "capture_ended", reason: said.reason }
  }
}
