import { describe, expect, it } from "vitest"
import { NO_NOTICES, noticeLine, noticesReducer, type NoticeAction } from "../src/renderer/lib/meetingNotices"
import type { MeetingNotice } from "../src/shared/meeting"

const shell = (notice: MeetingNotice): NoticeAction => ({ type: "shell", notice })
const stream = (
  code: "stt_reconnecting" | "stt_recovered" | "stt_failed" | "stt_auth" | "stt_key_changed" | "audio_gap",
  channel: "microphone" | "system"
) => ({ type: "session", code, channel }) satisfies NoticeAction

/** The line a window shows once it has heard all of this, in this order. */
function lineAfter(...heard: NoticeAction[]): string | null {
  return noticeLine(heard.reduce(noticesReducer, NO_NOTICES))
}

const microphoneDenied = shell({ code: "source_failed", source: "microphone", failure: "denied", reopening: false })
const microphoneLost = shell({ code: "source_failed", source: "microphone", failure: "not_found", reopening: true })
const microphoneSilent = shell({ code: "source_silent", source: "microphone" })
const systemFailed = shell({ code: "source_failed", source: "system", failure: "denied", reopening: false })
const systemLost = shell({ code: "source_failed", source: "system", failure: "denied", reopening: true })
const systemSilent = shell({ code: "source_silent", source: "system" })
const noSource = shell({ code: "capture_ended", reason: "no_source" })
const restarting = shell({ code: "capture_restarting" })

const MICROPHONE_DENIED = /^Microphone access was denied\./
const MICROPHONE_LOST = /^The microphone could not be opened\./
const MICROPHONE_SILENT = /^The microphone isn't sending any sound\./
const MICROPHONE_WAITING = /^The microphone has not started yet,/
const SYSTEM_FAILED = /^System audio needs macOS 13 or newer/
const SYSTEM_LOST = /^System audio was lost,/
const SYSTEM_SILENT = /^No sound is coming from this Mac's audio\./
const SYSTEM_WAITING = /^System audio has not started yet,/
const NO_SOURCE = /^No audio source could be opened, so the meeting is paused\./
const RESTARTING = /^The audio capture stopped by itself\./
const RECONNECTING = /^The connection to speech-to-text was lost\./

describe("what the sources of the capture say", () => {
  it("is nothing while nothing was said", () => {
    expect(lineAfter()).toBeNull()
  })

  it("is shown until that source opens, is heard again, or is swapped in place for the same one", () => {
    expect(lineAfter(microphoneDenied)).toMatch(MICROPHONE_DENIED)
    expect(lineAfter(microphoneDenied, shell({ code: "source_opened", source: "microphone" }))).toBeNull()
    expect(lineAfter(microphoneSilent, shell({ code: "source_heard", source: "microphone" }))).toBeNull()
    expect(lineAfter(microphoneSilent, shell({ code: "source_swapped", source: "microphone", fellBack: false }))).toBeNull()
    expect(lineAfter(shell({ code: "source_swapped", source: "microphone", fellBack: true }))).toMatch(
      /^The microphone you picked is gone,/
    )
  })

  it("is kept for each source, so that one source's recovery never hides what the other said", () => {
    expect(lineAfter(systemFailed, microphoneSilent, shell({ code: "source_heard", source: "microphone" }))).toMatch(SYSTEM_FAILED)
    expect(lineAfter(microphoneSilent, shell({ code: "source_opened", source: "system" }))).toMatch(MICROPHONE_SILENT)
    expect(
      lineAfter(microphoneSilent, shell({ code: "source_opened", source: "system" }), shell({ code: "source_heard", source: "microphone" }))
    ).toBeNull()
  })

  // Without system audio nothing the other side says is heard.
  it("puts system audio that failed, or is still waited for, before anything of the microphone", () => {
    expect(lineAfter(microphoneDenied, systemFailed)).toMatch(SYSTEM_FAILED)
    expect(lineAfter(systemFailed, microphoneDenied)).toMatch(SYSTEM_FAILED)
    expect(lineAfter(microphoneSilent, shell({ code: "source_waiting", source: "system" }))).toMatch(SYSTEM_WAITING)
  })

  // System audio is silent whenever nothing plays: that line must not hide a microphone that hears nothing of the user.
  it("puts whatever there is to say of the microphone before system audio that is merely silent", () => {
    expect(lineAfter(systemSilent)).toMatch(SYSTEM_SILENT)
    expect(lineAfter(systemSilent, microphoneDenied)).toMatch(MICROPHONE_DENIED)
    expect(lineAfter(microphoneSilent, systemSilent)).toMatch(MICROPHONE_SILENT)
    expect(lineAfter(systemSilent, shell({ code: "source_waiting", source: "microphone" }))).toMatch(MICROPHONE_WAITING)
    expect(lineAfter(systemSilent, shell({ code: "source_swapped", source: "microphone", fellBack: true }))).toMatch(
      /^The microphone you picked is gone,/
    )
    expect(lineAfter(systemSilent, microphoneSilent, shell({ code: "source_heard", source: "microphone" }))).toMatch(SYSTEM_SILENT)
  })

  // A track that ended goes on sending silence, so a source that was lost is said to be silent a while later.
  it("is still that a source failed, or is waited for, when that source is then said to be silent", () => {
    expect(lineAfter(systemLost, systemSilent)).toMatch(SYSTEM_LOST)
    expect(lineAfter(microphoneLost, microphoneSilent)).toMatch(MICROPHONE_LOST)
    expect(lineAfter(shell({ code: "source_waiting", source: "system" }), systemSilent)).toMatch(SYSTEM_WAITING)
    // System audio that was lost is not merely silent: it still comes before the microphone.
    expect(lineAfter(systemLost, systemSilent, microphoneSilent)).toMatch(SYSTEM_LOST)
  })

  it("is that a source failed when it was said to be silent before, until it is heard again", () => {
    expect(lineAfter(systemSilent, systemLost)).toMatch(SYSTEM_LOST)
    expect(lineAfter(microphoneSilent, microphoneLost)).toMatch(MICROPHONE_LOST)
    expect(lineAfter(microphoneSilent, microphoneLost, shell({ code: "source_heard", source: "microphone" }))).toBeNull()
  })

  it("is that a source is silent when that is said once the source opened again, or of the other source", () => {
    expect(lineAfter(systemLost, shell({ code: "source_swapped", source: "system", fellBack: false }), systemSilent)).toMatch(SYSTEM_SILENT)
    expect(lineAfter(systemLost, shell({ code: "capture_starting" }), systemSilent)).toMatch(SYSTEM_SILENT)
    expect(lineAfter(systemLost, microphoneSilent, shell({ code: "source_opened", source: "system" }))).toMatch(MICROPHONE_SILENT)
  })

  // A capture reports each source it is started on, and nothing of one it was started without.
  it("is forgotten when a capture starts: a source the new capture was started without says nothing more", () => {
    expect(lineAfter(systemSilent, microphoneDenied, shell({ code: "capture_starting" }))).toBeNull()
    expect(lineAfter(systemSilent, shell({ code: "capture_starting" }), microphoneSilent)).toMatch(MICROPHONE_SILENT)
    expect(lineAfter(microphoneDenied, shell({ code: "capture_starting" }), systemSilent)).toMatch(SYSTEM_SILENT)
  })
})

describe("what is said of the meeting as a whole", () => {
  it("comes before what a channel's stream says, which comes before what a source says", () => {
    expect(lineAfter(microphoneSilent, stream("stt_reconnecting", "system"))).toMatch(RECONNECTING)
    expect(lineAfter(microphoneSilent, stream("stt_reconnecting", "system"), shell({ code: "core_lost" }))).toMatch(
      /^Kuroko's core stopped\./
    )
    expect(lineAfter(microphoneSilent, shell({ code: "capture_ended", reason: "window_failed" }))).toMatch(
      /^The audio capture kept stopping,/
    )
  })

  // Each source said why it did not open, and only that tells the user what to do about it.
  it("gives way to why no source could be opened, in the source's own words", () => {
    expect(lineAfter(microphoneDenied, noSource)).toMatch(MICROPHONE_DENIED)
    expect(lineAfter(shell({ code: "source_failed", source: "microphone", failure: "not_found", reopening: false }), noSource)).toMatch(
      /^The microphone picked earlier was not found\./
    )
    expect(lineAfter(microphoneDenied, systemFailed, noSource)).toMatch(SYSTEM_FAILED)
    expect(lineAfter(noSource)).toMatch(NO_SOURCE)
  })

  it("is over once the session is live again", () => {
    expect(lineAfter(noSource, { type: "live" })).toBeNull()
    expect(lineAfter(stream("stt_failed", "system"), { type: "live" })).toBeNull()
    expect(lineAfter(shell({ code: "core_lost" }), microphoneSilent, { type: "live" })).toMatch(MICROPHONE_SILENT)
  })

  it("is taken back when it was that the capture is being started again, once the capture runs", () => {
    expect(lineAfter(restarting)).toMatch(RESTARTING)
    expect(lineAfter(restarting, shell({ code: "capture_running" }))).toBeNull()
    expect(lineAfter(restarting, shell({ code: "capture_running" }), microphoneSilent)).toMatch(MICROPHONE_SILENT)
    expect(lineAfter(restarting, shell({ code: "capture_starting" }))).toMatch(RESTARTING)
  })

  it("is taken back when it was that the meeting could not be paused, once the core says that it is", () => {
    const refused = shell({ code: "pause_refused" })
    expect(lineAfter(microphoneSilent, refused)).toMatch(/^Nothing is being heard, but the meeting could not be paused\./)
    expect(lineAfter(microphoneSilent, refused, { type: "paused" })).toMatch(MICROPHONE_SILENT)
    // And nothing else is: why the meeting is paused is still to be read.
    expect(lineAfter(noSource, { type: "paused" })).toMatch(NO_SOURCE)
    expect(lineAfter(stream("stt_failed", "system"), { type: "paused" })).toMatch(/^Speech-to-text kept failing,/)
  })

  it("stays when the capture runs and it was anything else", () => {
    expect(lineAfter(shell({ code: "core_lost" }), shell({ code: "capture_running" }))).toMatch(/^Kuroko's core stopped\./)
    expect(lineAfter(stream("stt_auth", "microphone"), shell({ code: "capture_running" }))).toMatch(/refused the key/)
  })

  // An idle toolbar has no Resume, and no capture that could be starting again.
  it("is forgotten once no meeting is in session, with what the sources and the streams said", () => {
    for (const said of [restarting, noSource, shell({ code: "capture_ended", reason: "window_failed" }), shell({ code: "core_lost" })]) {
      expect(lineAfter(said, { type: "idle" })).toBeNull()
    }
    expect(lineAfter(stream("stt_failed", "system"), { type: "idle" })).toBeNull()
    expect(lineAfter(stream("stt_auth", "system"), { type: "idle" })).toBeNull()
    expect(lineAfter(microphoneDenied, stream("stt_reconnecting", "system"), { type: "idle" })).toBeNull()
  })

  it("is kept once no meeting is in session when it is how the meeting ended in the shell, until the next one is live", () => {
    const ended = shell({ code: "meeting_ended", kept: true, reason: "core_stopped" })
    expect(lineAfter(microphoneSilent, ended, { type: "idle" })).toMatch(/^The meeting ended because Kuroko's core is not running\./)
    expect(lineAfter(ended, { type: "idle" }, { type: "live" })).toBeNull()
  })
})

describe("what the core says of a channel's stream", () => {
  it("is shown while either channel's stream is being connected again", () => {
    expect(lineAfter(stream("stt_reconnecting", "microphone"), stream("stt_reconnecting", "system"))).toMatch(RECONNECTING)
    expect(
      lineAfter(stream("stt_reconnecting", "microphone"), stream("stt_reconnecting", "system"), stream("stt_recovered", "microphone"))
    ).toMatch(RECONNECTING)
    expect(lineAfter(stream("stt_reconnecting", "system"), stream("stt_recovered", "system"))).toBeNull()
  })

  it("is said of the meeting as a whole when the stream failed for good, or its key was refused", () => {
    expect(lineAfter(stream("stt_failed", "system"))).toMatch(/^Speech-to-text kept failing,/)
    expect(lineAfter(stream("stt_auth", "microphone"))).toMatch(/^The speech-to-text provider refused the key,/)
  })

  // The core says it of each channel, then that the session is paused.
  it("is said of the meeting as a whole when its key was removed or replaced, until the meeting is live again", () => {
    const keyChanged = [stream("stt_key_changed", "microphone"), stream("stt_key_changed", "system"), { type: "paused" }] as const

    expect(lineAfter(...keyChanged)).toMatch(/^The speech-to-text key was removed or replaced,/)
    expect(lineAfter(...keyChanged, { type: "live" })).toBeNull()
    expect(lineAfter(...keyChanged, { type: "idle" })).toBeNull()
  })

  // A gap is counted where the capture is shown, and is nothing a user can act on.
  it("changes nothing when it is a gap in the audio", () => {
    expect(lineAfter(stream("audio_gap", "system"))).toBeNull()
    expect(lineAfter(microphoneSilent, stream("audio_gap", "microphone"))).toMatch(MICROPHONE_SILENT)
  })
})
