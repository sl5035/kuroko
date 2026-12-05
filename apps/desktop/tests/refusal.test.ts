import type { EventParams } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { NO_REFUSAL, refusalReducer, type RefusalAction } from "../src/renderer/lib/refusal"

const NOTHING_HEARD = "Kuroko heard nothing from the other side."
const NO_ADDRESS = "Kuroko has no address for that source."

/** What a window says of the last request that was not done after all of this, oldest first. */
const saidAfter = (...actions: RefusalAction[]): string | null => actions.reduce(refusalReducer, NO_REFUSAL).last?.words ?? null
const live = (meetingId: string | null): RefusalAction => ({ type: "live", meetingId })
const asked: RefusalAction = { type: "asked" }
/** A press on Answer in a meeting, which the core refused. */
const answerRefused = (heardIn = "m1"): RefusalAction => ({ type: "refused", refusal: { words: NOTHING_HEARD, heardIn } })
/** Any other request that was not done. */
const refused: RefusalAction = { type: "refused", refusal: { words: NO_ADDRESS, heardIn: null } }
/** A finished line of the other side in the meeting, or what `over` makes of it. */
const line = (over: Partial<EventParams<"session.transcript">> = {}): RefusalAction => ({
  type: "said",
  line: { meetingId: "m1", seq: 1, channel: "system", text: "who owns it", final: true, startMs: 0, endMs: 900, echo: false, ...over }
})

describe("what is said of a press on Answer that the core refused", () => {
  it("is said while the meeting it was pressed in is live and the other side has said no line since", () => {
    expect(saidAfter(live("m1"), asked, answerRefused())).toBe(NOTHING_HEARD)
    expect(saidAfter(live("m1"), asked, answerRefused(), live("m1"))).toBe(NOTHING_HEARD)
  })

  it("goes once the other side has said a line in that meeting: there is something to answer now", () => {
    expect(saidAfter(live("m1"), asked, answerRefused(), line())).toBeNull()
    expect(saidAfter(live("m1"), asked, answerRefused(), line({ seq: 7, startMs: 60_000, endMs: 61_000 }))).toBeNull()
  })

  it("stays through words of the other side that are still in progress, and through the user's own lines", () => {
    expect(saidAfter(live("m1"), answerRefused(), line({ final: false, seq: null }))).toBe(NOTHING_HEARD)
    expect(saidAfter(live("m1"), answerRefused(), line({ channel: "microphone" }))).toBe(NOTHING_HEARD)
    expect(saidAfter(live("m1"), answerRefused(), line({ channel: "microphone", echo: true }))).toBe(NOTHING_HEARD)
  })

  it("stays through a line that is said in another meeting", () => {
    expect(saidAfter(live("m1"), answerRefused(), line({ meetingId: "m2" }))).toBe(NOTHING_HEARD)
  })

  it("goes when its meeting is live no more, paused or over, and is not said again once that meeting is live again", () => {
    expect(saidAfter(live("m1"), answerRefused(), live(null))).toBeNull()
    expect(saidAfter(live("m1"), answerRefused(), live(null), live("m1"))).toBeNull()
  })

  it("goes when another meeting is the live one", () => {
    expect(saidAfter(live("m1"), answerRefused(), live("m2"))).toBeNull()
  })

  it("is not said at all when its meeting is live no more by the time the core has answered", () => {
    expect(saidAfter(live("m1"), asked, live(null), answerRefused())).toBeNull()
    expect(saidAfter(live("m1"), asked, live("m2"), answerRefused("m1"))).toBeNull()
    expect(saidAfter(answerRefused())).toBeNull()
  })

  it("goes with the next request, as what is said of any request does", () => {
    expect(saidAfter(live("m1"), answerRefused(), asked)).toBeNull()
  })
})

describe("what is said of any other request that was not done", () => {
  it("is said until the next request, whatever the meeting does and whoever speaks in it", () => {
    expect(saidAfter(refused)).toBe(NO_ADDRESS)
    expect(saidAfter(live("m1"), refused, line(), live(null), live("m2"), line({ meetingId: "m2" }), live(null))).toBe(NO_ADDRESS)
    expect(saidAfter(live("m1"), refused, asked)).toBeNull()
  })

  it("takes the place of what was said of an Answer, and is then not taken back by a line", () => {
    expect(saidAfter(live("m1"), answerRefused(), asked, refused)).toBe(NO_ADDRESS)
    expect(saidAfter(live("m1"), answerRefused(), asked, refused, line())).toBe(NO_ADDRESS)
  })

  it("gives its place to what is said of an Answer, which a line of the other side then takes back", () => {
    expect(saidAfter(live("m1"), refused, asked, answerRefused())).toBe(NOTHING_HEARD)
    expect(saidAfter(live("m1"), refused, asked, answerRefused(), line())).toBeNull()
  })
})

describe("the meeting that is live, as the reducer keeps it", () => {
  it("is the last one it was told of, whatever is said of requests meanwhile", () => {
    expect([live("m1"), asked, answerRefused(), line(), live("m2"), refused].reduce(refusalReducer, NO_REFUSAL).live).toBe("m2")
    expect([live("m1"), live(null)].reduce(refusalReducer, NO_REFUSAL).live).toBeNull()
  })
})
