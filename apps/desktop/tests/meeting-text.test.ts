import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { meetingError, meetingNoticeText, sessionNoticeText, sourceNoticeText } from "../src/renderer/lib/meetingText"
import type { CaptureFailure } from "../src/shared/capture"
import type { MeetingEnd } from "../src/shared/meeting"

const FAILURES: CaptureFailure[] = ["denied", "not_found", "unreadable", "no_audio", "failed"]
/** Every way a meeting ends in the shell: the compiler asks here for one the type gains. */
const MEETING_ENDS = Object.keys({
  core_away: true,
  core_stopped: true,
  core_silent: true,
  not_carried_on: true
} satisfies Record<MeetingEnd, true>) as MeetingEnd[]

describe("what the user is told when a source of the capture cannot be opened", () => {
  const failed = (source: "microphone" | "system", failure: CaptureFailure, reopening: boolean): string | null =>
    sourceNoticeText({ code: "source_failed", source, failure, reopening })
  const GENERIC = "The microphone could not be opened. Check that it is connected, then pause and resume to try again."

  // No window lists the microphones any more, so there is none to pick instead: the source menu offers the default one.
  it("a microphone picked earlier that is gone: go back to the default one in the source menu", () => {
    expect(failed("microphone", "not_found", false)).toBe(
      "The microphone picked earlier was not found. Choose the default one in the source menu."
    )
  })

  // It was there a moment ago, so its connection is what to check: the source menu has nothing to do with it.
  it("a microphone that ran and is not found when it is opened again: nothing of one picked earlier", () => {
    expect(failed("microphone", "not_found", true)).toBe(GENERIC)
  })

  it("a microphone macOS will not let Kuroko use, or no longer lets it use: where to allow it", () => {
    for (const reopening of [false, true]) {
      expect(failed("microphone", "denied", reopening)).toMatch(/^Microphone access was denied\. Allow Kuroko in System Settings/)
    }
  })

  it("any other failure of the microphone: that it could not be opened, and what to do", () => {
    for (const failure of ["unreadable", "no_audio", "failed"] as const) {
      for (const reopening of [false, true]) expect(failed("microphone", failure, reopening)).toBe(GENERIC)
    }
  })

  it("system audio that does not open, whatever went wrong: the permission it needs, and no way round it that needs a microphone to be picked", () => {
    for (const failure of FAILURES) {
      expect(failed("system", failure, false)).toBe(
        "System audio needs macOS 13 or newer and Screen & System Audio Recording permission for Kuroko (System Settings → Privacy & Security)."
      )
    }
  })

  // It was open, so it had its permission. A capture that is started again says so, should that be gone meanwhile.
  it("system audio that was open and cannot be opened again, whatever went wrong: that it was lost, and what opens it again", () => {
    for (const failure of FAILURES) {
      expect(failed("system", failure, true)).toBe(
        "System audio was lost, so nothing the others say is heard. Pause and resume to open it again."
      )
    }
  })
})

describe("what the user is told of a source that runs", () => {
  it("that the microphone they picked is gone, when the default one is open in its place", () => {
    expect(sourceNoticeText({ code: "source_swapped", source: "microphone", fellBack: true })).toBe(
      "The microphone you picked is gone, so Kuroko is using the default one."
    )
  })

  it("that it sends no sound, with what to check, for either source", () => {
    expect(sourceNoticeText({ code: "source_silent", source: "microphone" })).toBe(
      "The microphone isn't sending any sound. Check that it isn't muted."
    )
    expect(sourceNoticeText({ code: "source_silent", source: "system" })).toMatch(/^No sound is coming from this Mac's audio\./)
  })

  // Null takes back what was said of the source before.
  it("nothing more once it opened, is heard again, or was swapped for the same microphone in place", () => {
    for (const source of ["microphone", "system"] as const) {
      expect(sourceNoticeText({ code: "source_opened", source })).toBeNull()
      expect(sourceNoticeText({ code: "source_heard", source })).toBeNull()
      expect(sourceNoticeText({ code: "source_swapped", source, fellBack: false })).toBeNull()
    }
  })
})

describe("what the user is told of a meeting the shell has something to say of", () => {
  it("why it ended without the core, and that its lines so far are saved when it was to be kept", () => {
    const kept = (reason: MeetingEnd): string => meetingNoticeText({ code: "meeting_ended", kept: true, reason })
    expect(kept("core_away")).toBe("The meeting ended while Kuroko's core was not running. Its lines so far are saved.")
    expect(kept("core_stopped")).toBe("The meeting ended because Kuroko's core is not running. Its lines so far are saved.")
    expect(kept("core_silent")).toBe("The meeting ended because Kuroko's core did not answer. Its lines so far are saved.")
    expect(kept("not_carried_on")).toBe("The meeting ended because Kuroko's core could not carry it on. Its lines so far are saved.")
  })

  // Only a core erases what it stored of a meeting that is not kept: as it stops or finishes, or when it next starts.
  it("of one that was not kept, when what was stored of it is erased, and that nothing is saved only where a core had started since", () => {
    const unkept = (reason: MeetingEnd): string => meetingNoticeText({ code: "meeting_ended", kept: false, reason })
    expect(unkept("core_away")).toBe(
      "The meeting ended while Kuroko's core was not running. It was not kept: what was stored of it is erased when the core starts again."
    )
    expect(unkept("core_stopped")).toBe(
      "The meeting ended because Kuroko's core is not running. It was not kept, but what was stored of it is erased only when the core next starts: quit Kuroko and start it again."
    )
    expect(unkept("core_silent")).toBe(
      "The meeting ended because Kuroko's core did not answer. It was not kept: what was stored of it is erased once the core answers, or when it next starts."
    )
    // A core that would not carry the meeting on had started, which erased it.
    expect(unkept("not_carried_on")).toBe(
      "The meeting ended because Kuroko's core could not carry it on. It was not kept, so nothing of it is saved."
    )
    for (const reason of MEETING_ENDS.filter((end) => end !== "not_carried_on")) {
      expect(unkept(reason)).not.toMatch(/nothing of it is saved/)
    }
  })

  it("that it carries on once the core is back, and that a capture that ended paused it", () => {
    expect(meetingNoticeText({ code: "core_lost" })).toBe("Kuroko's core stopped. The meeting carries on once it is running again.")
    expect(meetingNoticeText({ code: "capture_restarting" })).toBe("The audio capture stopped by itself. Kuroko is starting it again.")
    expect(meetingNoticeText({ code: "capture_ended", reason: "no_source" })).toMatch(/so the meeting is paused\. Resume to try again\.$/)
    expect(meetingNoticeText({ code: "capture_ended", reason: "window_failed" })).toMatch(
      /so the meeting is paused\. Resume to try again\.$/
    )
  })

  it("that nothing is heard of a meeting the core would not pause, and what to do if that goes on", () => {
    expect(meetingNoticeText({ code: "pause_refused" })).toBe(
      "Nothing is being heard, but the meeting could not be paused. Kuroko keeps trying. Stop the meeting if this goes on."
    )
  })
})

describe("what the user is told of the core's speech-to-text streams", () => {
  it("that the connection was lost and is being made again, while a stream is opened again", () => {
    expect(sessionNoticeText("stt_reconnecting")).toBe("The connection to speech-to-text was lost. Kuroko is connecting again.")
  })

  // The core pauses the session for both, which closes the streams a provider bills for.
  it("why the meeting is paused, and what to do, when a stream failed for good or the provider refused the key", () => {
    expect(sessionNoticeText("stt_failed")).toBe("Speech-to-text kept failing, so the meeting is paused. Resume to try again.")
    expect(sessionNoticeText("stt_auth")).toBe(
      "The speech-to-text provider refused the key, so the meeting is paused. Check the key, then resume."
    )
  })

  // The core pauses the session for that too: its streams were opened with the key that is gone.
  it("that the key was removed or replaced, and that a resume goes on with the one saved now", () => {
    expect(sessionNoticeText("stt_key_changed")).toBe(
      "The speech-to-text key was removed or replaced, so the meeting is paused. Resume to go on with the key that is saved now."
    )
  })
})

describe("what the user is told of a control the shell refused", () => {
  it("that speech-to-text has no key, that the core is not running, or the code of anything else", () => {
    expect(meetingError({ code: "not_configured" })).toBe("Listening needs a speech-to-text key, and none is set up yet.")
    expect(meetingError({ code: "unavailable" })).toBe("Kuroko's core is not running right now. Try again in a moment.")
    expect(meetingError({ code: "conflict" })).toBe("Kuroko couldn't do that (conflict). Try again in a moment.")
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a message in that list is one a translation can replace.
describe("every one of those texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      ...FAILURES.flatMap((failure) =>
        (["microphone", "system"] as const).flatMap((source) =>
          [false, true].map((reopening) => sourceNoticeText({ code: "source_failed", source, failure, reopening }))
        )
      ),
      sourceNoticeText({ code: "source_swapped", source: "microphone", fellBack: true }),
      sourceNoticeText({ code: "source_silent", source: "microphone" }),
      sourceNoticeText({ code: "source_silent", source: "system" }),
      ...MEETING_ENDS.flatMap((reason) => [true, false].map((kept) => meetingNoticeText({ code: "meeting_ended", kept, reason }))),
      meetingNoticeText({ code: "core_lost" }),
      meetingNoticeText({ code: "capture_restarting" }),
      meetingNoticeText({ code: "capture_ended", reason: "no_source" }),
      meetingNoticeText({ code: "capture_ended", reason: "window_failed" }),
      meetingNoticeText({ code: "pause_refused" }),
      meetingError({ code: "not_configured" }),
      meetingError({ code: "unavailable" }),
      sessionNoticeText("stt_reconnecting"),
      sessionNoticeText("stt_failed"),
      sessionNoticeText("stt_auth"),
      sessionNoticeText("stt_key_changed")
    ]
    for (const text of told) expect(listed).toContain(text)
    expect(listed).toContain("Kuroko couldn't do that ({code}). Try again in a moment.")
  })
})
