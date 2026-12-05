import { describe, expect, it } from "vitest"
import { liveMeetingId, meetingReducer, NO_MEETING, type MeetingAction, type MeetingStanding } from "../src/renderer/lib/meetingState"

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
    const kept: MeetingAction = { type: "kept", meetingId: "m1", keep: false }
    const carriedOn = after(said("live", 1_000), kept, { type: "waiting" }, said("live", 9_000, "m2"))
    expect(carriedOn).toMatchObject({ state: "live", meetingId: "m2", since: 1_000, keep: null })
  })
})

// A core that dies says nothing of its session, and the core started in its place says nothing of having none.
describe("what a window knows once it has asked a core that is ready again", () => {
  const asked: MeetingAction = { type: "asked" }
  const waiting: MeetingAction = { type: "waiting" }
  const read = (state: "live" | "idle", at: number, meetingId: string | null = null): MeetingAction => {
    return { type: "read", state, meetingId, at }
  }

  it("is that a meeting which went with the core before it is over", () => {
    const over = after(said("live", 1_000), { type: "kept", meetingId: "m1", keep: false }, asked, read("idle", 5_000))
    expect(over).toMatchObject({ state: "idle", meetingId: null, since: null, keep: null })
    // A start that core announced and never answered is over likewise.
    expect(after(said("starting", 1_000), asked, read("idle", 5_000))).toMatchObject({ state: "idle", meetingId: null })
  })

  it("is the meeting that core has, in place of the one before, with a clock and an answer about keeping of its own", () => {
    const another = after(said("live", 1_000), { type: "kept", meetingId: "m1", keep: false }, asked, read("live", 5_000, "m2"))
    expect(another).toMatchObject({ state: "live", meetingId: "m2", since: 5_000, keep: null })
    expect(after(said("live", 1_000), said("live", 5_000, "m2"))).toMatchObject({ meetingId: "m2", since: 5_000 })
  })

  it("is what an event of that core said, when its answer comes after the event", () => {
    const overtaken = after(said("live", 1_000), asked, said("starting", 5_000, "m2"), read("idle", 5_001))
    expect(overtaken).toMatchObject({ state: "starting", meetingId: "m2", since: 5_000 })
  })

  // The shell holds such a meeting, and has the core begin a session for it only once that core is ready.
  it("is still the meeting the shell said it carries on, though that core has no session yet", () => {
    const carried = after(said("live", 1_000), waiting, asked, read("idle", 5_000))
    expect(carried).toMatchObject({ state: "live", meetingId: "m1", since: 1_000 })
    expect(meetingReducer(carried, said("starting", 5_100, "m2"))).toMatchObject({ state: "starting", meetingId: "m2", since: 1_000 })
    // The session that core began for it is the newer word, whichever way it reaches the window.
    expect(meetingReducer(carried, read("live", 5_100, "m2"))).toMatchObject({ state: "live", meetingId: "m2", since: 1_000 })
  })

  it("is that a meeting the shell carried on is over, once the shell says that it ended", () => {
    expect(after(said("live", 1_000), waiting, asked, read("idle", 5_000), { type: "ended" })).toMatchObject({
      state: "idle",
      meetingId: null,
      since: null
    })
  })

  // What the shell said of one meeting is not said of the next: that one too can go with its core.
  it("is that a later meeting is over which the shell never said it carries on", () => {
    const carriedOn = [said("live", 1_000), waiting, asked, said("live", 5_000, "m2"), said("idle", 60_000, "m2")]
    const later = after(...carriedOn, said("live", 70_000, "m3"), asked, read("idle", 90_000))
    expect(later).toMatchObject({ state: "idle", meetingId: null })
  })
})

describe("the meeting a question is asked in, which is also when answering what was heard is offered", () => {
  it("is none until a meeting is live", () => {
    expect(liveMeetingId(NO_MEETING)).toBeNull()
    expect(liveMeetingId(after({ type: "read", state: "idle", meetingId: null, at: 1_000 }))).toBeNull()
    expect(liveMeetingId(after(said("starting", 1_000)))).toBeNull()
  })

  it("is the meeting in session while the core says it is live, and none while it is paused or being finished", () => {
    const seen = [said("starting", 1_000), said("live", 1_010), said("paused", 60_000), said("live", 90_000), said("finishing", 120_000)]

    expect(seen.map((_, index) => liveMeetingId(after(...seen.slice(0, index + 1))))).toEqual([null, "m1", null, "m1", null])
    expect(liveMeetingId(after(...seen, said("idle", 120_500)))).toBeNull()
  })

  it("is the meeting already live for a window that is made in the middle of it, whoever started it", () => {
    expect(liveMeetingId(after({ type: "read", state: "live", meetingId: "m7", at: 5_000 }))).toBe("m7")
    expect(liveMeetingId(after({ type: "read", state: "paused", meetingId: "m7", at: 5_000 }))).toBeNull()
  })

  it("is the next meeting once another one is live, and never the one before it", () => {
    expect(liveMeetingId(after(said("live", 1_000, "m1"), said("idle", 2_000, "m1"), said("live", 3_000, "m2")))).toBe("m2")
  })

  it("is none once the meeting ended in the shell, or no core is started any more", () => {
    expect(liveMeetingId(after(said("live", 1_000), { type: "ended" }))).toBeNull()
  })

  // The shell carries the meeting on in the next core, which has it under the id it had when it was kept.
  it("is still the meeting the shell carries on while its core is away, until a core says where it stands", () => {
    const waiting = after(
      said("live", 1_000),
      { type: "waiting" },
      { type: "asked" },
      { type: "read", state: "idle", meetingId: null, at: 2_000 }
    )

    expect(liveMeetingId(waiting)).toBe("m1")
    expect(liveMeetingId(meetingReducer(waiting, said("live", 3_000, "m2")))).toBe("m2")
    expect(liveMeetingId(meetingReducer(waiting, said("paused", 3_000, "m1")))).toBeNull()
  })
})
