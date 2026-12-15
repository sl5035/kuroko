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
// Version 9 had no Slack, Google, Notion or folder source, no visibility on a citation, no secret over 500 characters, no meeting brief or
// cue (their settings, calendar methods and event, session.start's event), no doctor, no diagnostics report, no record of sends and reads.
// Version 10 had no people who may be one person, nor the user's merge and its undo (people.list, people.merge, people.undo), no
// rebuild of the fact timeline from the log (facts.rebuild), and no development method that reads a unit for claims or judges two
// decisions (dev.extractUnit, dev.judgeDecisions, with the reasons a statement is dropped and the verdicts a judging gives).
// Version 11 had no line of an answer that rests on general knowledge or on what was said in the meeting (a line's general and meeting).
// Version 12 had no development method that lists the units the reading for claims reads (dev.listUnits), packs a search's
// hits as the fast path does (dev.packEvidence), runs a deeper search at once (dev.deepAnswer) or lists an answer's calls (dev.answerCalls).
// Version 13 had no word in health on the chunks read for search, those that wait to be, and their notes that wait for a vector, and no
// development method that ranks a question's chunks as an answer's search does and fills the evidence from them (dev.rankEvidence).
// Version 14 had no word in sources.list on how far a stream's first read, or an account's, has got, on the work that then makes
// what it brought searchable, or on how long either may still take.
it("speaks protocol version 15", () => {
  expect(PROTOCOL_VERSION).toBe(15)
})
