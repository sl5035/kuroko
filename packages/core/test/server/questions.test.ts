import { describe, expect, test } from "vitest"
import { meetingCandidates } from "../../src/store/index"
import { liveParts } from "./support"

const CONNECTION = "connection-1"
const QUESTION = "Who owns the heron budget now?"
// What the watch for questions logs, and what the session logs of it.
const WATCH_EVENTS = ["candidate", "classify_failed", "candidate_not_recorded", "candidate_listener_failed", "questions_failed"]

describe("the watch for questions a core builds", () => {
  test("asks no model with the switch as it starts: a question of the other side is neither sent nor recorded, and nothing of it is logged", () => {
    const { bench, sessionService, llms } = liveParts({ modelKeys: ["openai", "anthropic"] })
    const { session } = sessionService
    const { meetingId } = session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    session.transcriptEvent(CONNECTION, { type: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_900 })
    session.transcriptEvent(CONNECTION, { type: "turnEnd", channel: "system", atMs: 1_950 })

    expect([llms.openai.requests, llms.anthropic.requests]).toEqual([[], []])
    expect(meetingCandidates(bench.db, meetingId)).toEqual([])
    expect(bench.db.all("SELECT id FROM model_call")).toEqual([])
    expect(bench.logger.records.filter(({ scope, event }) => scope === "live" && WATCH_EVENTS.includes(event))).toEqual([])
    bench.logger.assertNoContent([QUESTION])
  })
})
