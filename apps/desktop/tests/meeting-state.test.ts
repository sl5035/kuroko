import { describe, expect, it } from "vitest"
import { meetingReducer, NO_MEETING, type MeetingAction, type MeetingStanding } from "../src/renderer/lib/meetingState"

/** Where a window stands once it has heard all of `actions`, oldest first. */
function after(...actions: MeetingAction[]): MeetingStanding {
  return actions.reduce(meetingReducer, NO_MEETING)
}

const said = (state: "starting" | "live" | "paused" | "finishing" | "idle", at: number, meetingId = "m1"): MeetingAction => {
  return { type: "said", state, meetingId, at }
}

describe("where the meeting stands for a window", () => {
  it("is idle until the core says otherwise", () => {
    expect(NO_MEETING).toMatchObject({ state: "idle", meetingId: null, since: null, keep: null, refusal: null })
    expect(after({ type: "read", state: "idle", meetingId: null, at: 1_000 })).toMatchObject({
      state: "idle",
      meetingId: null,
      since: null
    })
  })

  it("follows what the core says of its session, from the start to the end of a meeting", () => {
    const seen = [said("starting", 1_000), said("live", 1_010), said("paused", 60_000), said("live", 90_000), said("finishing", 120_000)]
    expect(seen.map((_, index) => after(...seen.slice(0, index + 1)).state)).toEqual(["starting", "live", "paused", "live", "finishing"])
    // The clock counts from when the window first saw the meeting, through a pause.
    expect(after(...seen)).toMatchObject({ meetingId: "m1", since: 1_000 })
    expect(after(...seen, said("idle", 120_500))).toMatchObject({ state: "idle", meetingId: null, since: null, keep: null })
  })

  it("is the meeting already under way for a window that is made in the middle of one", () => {
    expect(after({ type: "read", state: "paused", meetingId: "m7", at: 5_000 })).toMatchObject({
      state: "paused",
      meetingId: "m7",
      since: 5_000
    })
  })

  // The answer to the window's first question can reach it after an event the core sent later.
  it("is what an event said, when the answer to the first question comes after it", () => {
    const overtaken = after(said("live", 1_000), { type: "read", state: "idle", meetingId: null, at: 1_001 })
    expect(overtaken).toMatchObject({ state: "live", meetingId: "m1", since: 1_000 })
    const ended = after(said("idle", 1_000), { type: "read", state: "live", meetingId: "m1", at: 1_001 })
    expect(ended).toMatchObject({ state: "idle", meetingId: null })
  })

  it("is over when the shell says the meeting ended without the core", () => {
    expect(after(said("live", 1_000), { type: "ended" })).toMatchObject({ state: "idle", meetingId: null, since: null })
  })
})

describe("a start the core refused", () => {
  const refused: MeetingAction = { type: "startRefused", error: { code: "not_configured" } }

  it("leaves no meeting, and is kept with its code for the window to say why", () => {
    expect(after({ type: "startAsked" }, refused)).toMatchObject({ state: "idle", meetingId: null, refusal: { code: "not_configured" } })
  })

  it("is forgotten when another start is asked for, when it is dismissed, and when a meeting runs", () => {
    expect(after(refused, { type: "startAsked" }).refusal).toBeNull()
    expect(after(refused, { type: "refusalDismissed" }).refusal).toBeNull()
    expect(after(refused, said("starting", 2_000)).refusal).toBeNull()
  })

  it("stays through what the core says of a session that is idle", () => {
    expect(after(refused, said("idle", 2_000)).refusal).toEqual({ code: "not_configured" })
    expect(after(refused, { type: "read", state: "idle", meetingId: null, at: 2_000 }).refusal).toEqual({ code: "not_configured" })
  })
})

describe("whether the meeting in session is kept", () => {
  it("is not known until the core has said, and then is what the core said of that meeting", () => {
    expect(after(said("live", 1_000)).keep).toBeNull()
    expect(after(said("live", 1_000), { type: "kept", meetingId: "m1", keep: false }).keep).toBe(false)
    expect(after(said("live", 1_000), { type: "kept", meetingId: "m1", keep: true }, said("paused", 2_000)).keep).toBe(true)
  })

  it("is not taken from an answer about another meeting", () => {
    expect(after(said("live", 1_000), { type: "kept", meetingId: "m0", keep: false }).keep).toBeNull()
    expect(after({ type: "kept", meetingId: "m1", keep: false }).keep).toBeNull()
  })

  // A meeting that was not kept is begun again under another id once its core is back: the clock runs on.
  it("is asked afresh for a meeting that is carried on under another id, whose clock runs on", () => {
    const carriedOn = after(said("live", 1_000), { type: "kept", meetingId: "m1", keep: false }, said("live", 9_000, "m2"))
    expect(carriedOn).toMatchObject({ state: "live", meetingId: "m2", since: 1_000, keep: null })
  })
})
