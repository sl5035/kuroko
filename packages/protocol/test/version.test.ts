import { expect, it } from "vitest"
import { PROTOCOL_VERSION } from "../src/version"

// Version 1 had no process id in what a core answers to hello, and neither the settings' methods nor the keys'. Version 2 had no meeting
// session, meetings, answers or usage, nor their settings or what health says of them, and its search said only that vector search was off.
// Version 3 took a question only in words, with no meeting to ask it in, and did not say with an answer's first stage what was asked.
// Version 4 had no word for a session that is paused because its speech-to-text key was forgotten or replaced.
// Version 5 had no event for the answers whose stored lines were erased, or that went with the meeting they were asked in.
// Version 6 had no accounts of sources, no Linear or GitHub, no sweep, no speech in usage, no word for a wake, and no timed embedding.
// Version 7 had no check of an answer's lines (a line's number, state and reason, the event of a settled check, a checking answer), no
// fact timeline (its method and its event), no development method that checks a line, and no setting to withdraw a line or send key terms.
// Version 8 had no deeper search (its state, steps and trail, and two reasons to abstain), no chips (their setting, methods and event,
// and answers hidden until shown), no cap and its usage.budget, no backups in health or their folder, and no list of a provider's models.
// Version 9 had no Slack, Google, Notion or folder source, no visibility on a citation, no secret of more than 500 characters, no
// meeting brief or cue (their settings, calendar.events, calendar.match, calendar.changed and an event on session.start), no doctor,
// no diagnostics report and no record of sends and reads.
it("speaks protocol version 10", () => {
  expect(PROTOCOL_VERSION).toBe(10)
})
