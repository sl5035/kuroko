import { describe, expect, test } from "vitest"
import {
  answerHasErasedObject,
  answersAskedIn,
  deleteUnshownLeftovers,
  eraseAnswersFrom,
  eraseUnshownAnswers,
  failRunningAnswers,
  finishAnswer,
  followUpsSince,
  insertAccount,
  insertAnswer,
  isAnswerHidden,
  MIGRATIONS,
  newestVersion,
  readAnswer,
  recordReads,
  saveAnswerVerdict,
  showAnswer,
  startFollowUp,
  type AnswerCitation,
  type AnswerEnd,
  type AnswerOutcome,
  type AnswerTrigger,
  type Db,
  type NewAnswer,
  type StoredAnswer,
  type TrailStep
} from "../../src/store/index"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { FakeClock } from "../../src/testing/index"
import { ACCOUNT, afterMs, append, at, connect, HOUR, issue, message, openBench, OTHER_ACCOUNT, removal, START } from "../ingest/support"
import {
  databaseAt,
  fillKnowledge,
  fillMeeting,
  fillModelsAndAnswers,
  insert,
  migrateTo,
  rowsOf as everyRowOf,
  tableNames,
  TIME
} from "./migrations/support"
import { planOf } from "./support"

const ASKED: NewAnswer = {
  id: "answer-1",
  meetingId: null,
  askedAt: at(0),
  trigger: "typed",
  question: "Who owns the billing migration now?",
  promptVersion: "made-up-prompt-1"
}
const RUNNING: StoredAnswer = {
  ...ASKED,
  state: "running",
  reason: null,
  text: null,
  lines: null,
  trail: null,
  checkVersion: null,
  timings: null,
  citations: [],
  verdict: null
}
const OWNER_CITATION: AnswerCitation = { n: 1, chunkId: "chunk-owner", source: "linear", objectId: "issue-101", eventSeq: 7 }
const KICKOFF_CITATION: AnswerCitation = { n: 3, chunkId: "chunk-kickoff", source: "slack", objectId: "m-kickoff", eventSeq: 2 }
const CITED: AnswerEnd = {
  state: "cited",
  reason: null,
  text: "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E1][E3]\n- ENG-101 is in review [E1]",
  lines: null,
  checkVersion: null,
  timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 },
  citations: [KICKOFF_CITATION, OWNER_CITATION],
  objects: []
}
// An end whose lines were checked: the headline was confirmed, and the bullet was taken away, so the text holds the headline alone.
const CHECKED: AnswerEnd = {
  ...CITED,
  text: "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E1][E3]",
  lines: [
    { n: 1, kind: "headline", state: "confirmed", reason: "supported" },
    { n: 2, kind: "bullet", state: "withdrawn", reason: "contradicted" }
  ],
  checkVersion: "made-up-check-1"
}
const CHECKED_JSON =
  '[{"n":1,"kind":"headline","state":"confirmed","reason":"supported"},{"n":2,"kind":"bullet","state":"withdrawn","reason":"contradicted"}]'
// The steps of a deeper search, in the order they ran: a search by its words, a read around an excerpt by its title, a search again.
const TRAIL: TrailStep[] = [
  { round: 1, tool: "search", say: "billing migration owner", found: 3 },
  { round: 1, tool: "read", say: "ENG-101 Migrate billing to the new ledger service", found: 2 },
  { round: 2, tool: "search", say: "ledger service handover", found: 0 }
]
// An answer that showed no line: its deeper search ran those steps, and its model then said that nothing it found answers the question.
const SEARCHED: AnswerEnd = {
  state: "not_recorded",
  reason: "model_said_so",
  text: null,
  lines: null,
  checkVersion: null,
  timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: null, firstConfirmedMs: null, totalMs: 21_400 },
  citations: [],
  objects: [],
  trail: TRAIL
}

/** A meeting that is live, for an answer to be asked in. */
function meeting(db: Db, id: string): string {
  db.run("INSERT INTO meeting (id, title, started_at, status, keep) VALUES (?, ?, ?, 'live', 1)", id, "Billing sync", at(0))
  return id
}

function rowsOf(db: Db, table: "answer" | "answer_citation" | "answer_feedback" | "read_audit"): unknown[] {
  return db.all(`SELECT * FROM ${table} ORDER BY rowid`)
}

/** What the one answer of a store holds of its lines: their text, what their checks came to, and the version they were checked under. */
function linesHeld(db: Db): unknown {
  return db.get("SELECT text, lines_json, check_version FROM answer")
}

describe("answersAskedIn", () => {
  test("names the answers asked in a meeting in the order they were asked, however each ended, and none asked elsewhere", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    meeting(db, "meeting-2")
    insertAnswer(db, { ...ASKED, id: "answer-late", meetingId: "meeting-1", askedAt: at(2) })
    insertAnswer(db, { ...ASKED, id: "answer-early", meetingId: "meeting-1", askedAt: at(1) })
    insertAnswer(db, { ...ASKED, id: "answer-elsewhere", meetingId: "meeting-2" })
    insertAnswer(db, ASKED)
    finishAnswer(db, "answer-early", CITED)

    expect(answersAskedIn(db, "meeting-1")).toEqual(["answer-early", "answer-late"])
    expect(answersAskedIn(db, "meeting-9")).toEqual([])
  })
})

describe("insertAnswer", () => {
  test("stores a question as a running answer, with nothing of an end yet", () => {
    const { db } = openBench()

    insertAnswer(db, ASKED)

    expect(readAnswer(db, "answer-1")).toEqual(RUNNING)
    expect(rowsOf(db, "answer")).toEqual([
      {
        id: "answer-1",
        meeting_id: null,
        asked_at: at(0),
        trigger: "typed",
        question: "Who owns the billing migration now?",
        state: "running",
        reason: null,
        text: null,
        prompt_version: "made-up-prompt-1",
        timings_json: null,
        lines_json: null,
        check_version: null,
        trail_json: null,
        follow_up_at: null,
        follow_up_version: null,
        shown_at: at(0)
      }
    ])
  })

  test.each(["typed", "manual", "auto", "suggested"] as const)("stores what set the question off: %s", (trigger: AnswerTrigger) => {
    const { db } = openBench()

    insertAnswer(db, { ...ASKED, trigger })

    expect(readAnswer(db, "answer-1")?.trigger).toBe(trigger)
  })

  test.each([
    ["typed", at(0)],
    ["manual", at(0)],
    ["auto", at(0)],
    ["suggested", null]
  ] as const)(
    "stores an answer of every kind but suggested as shown when it is asked, and a suggested one as hidden: %s, shown at %s",
    (trigger, shownAt) => {
      const { db } = openBench()

      insertAnswer(db, { ...ASKED, trigger })

      expect(db.get("SELECT shown_at FROM answer")).toEqual({ shown_at: shownAt })
    }
  )

  test("stores the meeting an answer was asked in, and refuses a meeting that is not there", () => {
    const { db } = openBench()

    insertAnswer(db, { ...ASKED, meetingId: meeting(db, "meeting-1") })

    expect(readAnswer(db, "answer-1")?.meetingId).toBe("meeting-1")
    expect(() => insertAnswer(db, { ...ASKED, id: "answer-2", meetingId: "no-meeting" })).toThrow(/FOREIGN KEY constraint failed/)
    expect(readAnswer(db, "answer-2")).toBeUndefined()
  })

  test("refuses a second answer under an id that is taken", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    expect(() => insertAnswer(db, { ...ASKED, question: "When is it due?" })).toThrow(/UNIQUE constraint failed/)
    expect(readAnswer(db, "answer-1")?.question).toBe("Who owns the billing migration now?")
  })
})

describe("startFollowUp", () => {
  test("notes when a deeper search started for a running answer and under which instructions, and leaves an answer that has ended as it is", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    insertAnswer(db, { ...ASKED, id: "answer-2" })
    finishAnswer(db, "answer-2", CITED)
    const ended = readAnswer(db, "answer-2")

    startFollowUp(db, "answer-1", { at: at(1), version: "made-up-slow-1" })
    startFollowUp(db, "answer-2", { at: at(1), version: "made-up-slow-1" })

    expect(db.all("SELECT id, state, follow_up_at, follow_up_version FROM answer ORDER BY id")).toEqual([
      { id: "answer-1", state: "running", follow_up_at: at(1), follow_up_version: "made-up-slow-1" },
      { id: "answer-2", state: "cited", follow_up_at: null, follow_up_version: null }
    ])
    expect(readAnswer(db, "answer-2")).toEqual(ended)
  })

  test("notes a search of code by its instructions alone, so that it counts as none of the deeper searches that start by themselves", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    startFollowUp(db, "answer-1", { at: null, version: "made-up-code-1" })

    expect(db.all("SELECT follow_up_at, follow_up_version FROM answer")).toEqual([
      { follow_up_at: null, follow_up_version: "made-up-code-1" }
    ])
    expect(followUpsSince(db, at(0))).toBe(0)
  })
})

describe("followUpsSince", () => {
  test("counts a deeper search that started a millisecond after the time it is given, and not one that started at that time", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    startFollowUp(db, "answer-1", { at: afterMs(60_000), version: "made-up-slow-1" })

    expect([followUpsSince(db, afterMs(59_999)), followUpsSince(db, afterMs(60_000))]).toEqual([1, 0])
  })

  test("counts every answer that followed up, whether it has ended or still runs, and none that did not", () => {
    const { db } = openBench()
    for (const id of ["answer-1", "answer-2", "answer-3"]) insertAnswer(db, { ...ASKED, id })
    startFollowUp(db, "answer-1", { at: at(1), version: "made-up-slow-1" })
    startFollowUp(db, "answer-2", { at: at(2), version: "made-up-slow-1" })
    finishAnswer(db, "answer-1", SEARCHED)
    finishAnswer(db, "answer-3", CITED)

    expect([followUpsSince(db, at(0)), followUpsSince(db, at(1)), followUpsSince(db, at(2))]).toEqual([2, 1, 0])
  })
})

describe("finishAnswer", () => {
  test("stores how a running answer ended: its state, the text as it was shown, its timings and what it cites", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    finishAnswer(db, "answer-1", CITED)

    expect(readAnswer(db, "answer-1")).toEqual({
      ...RUNNING,
      state: "cited",
      text: CITED.text,
      timings: CITED.timings,
      // In the order of their numbers, whatever order they were given in.
      citations: [OWNER_CITATION, KICKOFF_CITATION]
    })
    expect(rowsOf(db, "answer_citation")).toEqual([
      { answer_id: "answer-1", n: 3, chunk_id: "chunk-kickoff", source: "slack", object_id: "m-kickoff", event_seq: 2 },
      { answer_id: "answer-1", n: 1, chunk_id: "chunk-owner", source: "linear", object_id: "issue-101", event_seq: 7 }
    ])
  })

  test("stores what the check of each line came to beside the text, and the version of the instructions the lines were checked under", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    finishAnswer(db, "answer-1", CHECKED)

    expect(readAnswer(db, "answer-1")).toEqual({
      ...RUNNING,
      state: "cited",
      text: CHECKED.text,
      lines: CHECKED.lines,
      checkVersion: "made-up-check-1",
      timings: CITED.timings,
      citations: [OWNER_CITATION, KICKOFF_CITATION]
    })
    // Byte for byte: each line's number, kind, state and reason, in that order, and nothing of what a line says.
    expect(linesHeld(db)).toEqual({ text: CHECKED.text, lines_json: CHECKED_JSON, check_version: "made-up-check-1" })
  })

  test("stores how long it took until a line was first confirmed among the timings, and reads it back as stored", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    const timings = { ...CITED.timings, firstConfirmedMs: 1_300 }

    finishAnswer(db, "answer-1", { ...CHECKED, timings })

    expect(readAnswer(db, "answer-1")?.timings).toEqual(timings)
  })

  test("stores neither for an end that names no line: such an answer reads back without them", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    finishAnswer(db, "answer-1", CITED)

    expect(linesHeld(db)).toEqual({ text: CITED.text, lines_json: null, check_version: null })
    expect(readAnswer(db, "answer-1")).toMatchObject({ lines: null, checkVersion: null })
  })

  test("stores the steps of a deeper search beside the text, as JSON, and reads them back in the order they ran", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    finishAnswer(db, "answer-1", { ...CITED, trail: TRAIL })

    expect(readAnswer(db, "answer-1")).toEqual({
      ...RUNNING,
      state: "cited",
      text: CITED.text,
      trail: TRAIL,
      timings: CITED.timings,
      citations: [OWNER_CITATION, KICKOFF_CITATION]
    })
    expect(db.get("SELECT text, trail_json FROM answer")).toEqual({ text: CITED.text, trail_json: JSON.stringify(TRAIL) })
  })

  test.each([
    ["names no trail", undefined],
    ["names a trail of no step", []]
  ] as const)("stores no trail for an end that %s, and such an answer reads back with none", (_what, trail) => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    finishAnswer(db, "answer-1", { ...SEARCHED, trail })

    expect(db.get("SELECT trail_json FROM answer")).toEqual({ trail_json: null })
    expect(readAnswer(db, "answer-1")).toMatchObject({ state: "not_recorded", text: null, trail: null })
  })

  test.each([
    ["cited", null],
    ["partial", null],
    ["conflicting", null],
    ["not_recorded", "nothing_found"],
    ["failed", "rate_limited"],
    ["cancelled", null]
  ] as const)("stores an answer that ended as %s, with its reason", (state: AnswerOutcome, reason) => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    finishAnswer(db, "answer-1", {
      state,
      reason,
      text: null,
      lines: null,
      checkVersion: null,
      timings: { retrievalMs: 35, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 40 },
      citations: [],
      objects: []
    })

    expect(readAnswer(db, "answer-1")).toEqual({
      ...RUNNING,
      state,
      reason,
      timings: { retrievalMs: 35, firstTextMs: null, firstLineMs: null, firstConfirmedMs: null, totalMs: 40 }
    })
  })

  test("stores a citation that points at no object, as one of a chunk with no span does", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    const citation = { n: 1, chunkId: "chunk-empty", source: "gdrive", objectId: null, eventSeq: null }

    finishAnswer(db, "answer-1", { ...CITED, citations: [citation] })

    expect(readAnswer(db, "answer-1")?.citations).toEqual([citation])
  })

  test("leaves an answer that has ended as it is: neither its state nor what it cites is written again", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    finishAnswer(db, "answer-1", CITED)
    const ended = readAnswer(db, "answer-1")

    finishAnswer(db, "answer-1", { ...CITED, state: "cancelled", text: null, citations: [{ ...OWNER_CITATION, n: 5 }] })

    expect(readAnswer(db, "answer-1")).toEqual(ended)
  })

  test("stores nothing for an answer that is not there, such as one that went with its meeting", () => {
    const { db } = openBench()
    insertAnswer(db, { ...ASKED, meetingId: meeting(db, "meeting-1") })
    db.run("DELETE FROM meeting WHERE id = ?", "meeting-1")

    finishAnswer(db, "answer-1", CITED)

    expect(readAnswer(db, "answer-1")).toBeUndefined()
    expect(rowsOf(db, "answer_citation")).toEqual([])
  })

  test("stores the end and the citations together or not at all", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    const twice = [OWNER_CITATION, OWNER_CITATION]

    expect(() => finishAnswer(db, "answer-1", { ...CITED, citations: twice })).toThrow(/UNIQUE constraint failed/)

    expect(readAnswer(db, "answer-1")).toEqual(RUNNING)
    expect(rowsOf(db, "answer_citation")).toEqual([])
  })
})

describe("the objects an answer's excerpts were cut from", () => {
  const ROOT = { accountId: ACCOUNT, source: "slack", objectId: "m-root" }
  const REPLY = { accountId: ACCOUNT, source: "slack", objectId: "m-reply" }
  const ISSUE = { accountId: ACCOUNT, source: "linear", objectId: "issue-101" }
  const REPLY_DELETED = removal("tombstone", message("m-reply"), at(5))
  // The reply under the id it had, in a version newer than its deletion.
  const REPLY_ANEW = message("m-reply", { parentId: "m-root", text: "The rollout starts on Tuesday." }, { occurredAt: at(6) })

  /** A store with three answers that have ended: the first cut from a thread's two messages, the second from an issue, the third from nothing. */
  function threeAnswers() {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    const ends = [{ objects: [ROOT, REPLY, ROOT] }, { objects: [ISSUE] }, { text: null, citations: [] }]
    ends.forEach((end, index) => {
      insertAnswer(bench.db, { ...ASKED, id: `answer-${index + 1}` })
      finishAnswer(bench.db, `answer-${index + 1}`, { ...CITED, ...end })
    })
    return bench
  }

  function objectsOf(db: Db): unknown[] {
    return db.all("SELECT answer_id AS answerId, account_id AS accountId, source, object_id AS objectId FROM answer_object ORDER BY 1, 4")
  }

  function texts(db: Db): (string | null)[] {
    return ["answer-1", "answer-2", "answer-3"].map((id) => readAnswer(db, id)?.text ?? null)
  }

  test("are stored with its end, each once", () => {
    const { db } = threeAnswers()

    expect(objectsOf(db)).toEqual([
      { answerId: "answer-1", ...REPLY },
      { answerId: "answer-1", ...ROOT },
      { answerId: "answer-2", ...ISSUE }
    ])
  })

  test("take what the answer said with them when one is deleted, whichever of a chunk's objects it is: the answer and what it cites stay", () => {
    const { db } = threeAnswers()

    const erased = eraseAnswersFrom(db, REPLY)

    expect(erased).toEqual(["answer-1"])
    expect(texts(db)).toEqual([null, CITED.text, null])
    expect(readAnswer(db, "answer-1")).toMatchObject({
      state: "cited",
      question: ASKED.question,
      citations: [OWNER_CITATION, KICKOFF_CITATION]
    })
    expect(eraseAnswersFrom(db, REPLY)).toEqual([])
  })

  test("are told apart by account and by source: an object of the same id elsewhere takes nothing", () => {
    const { db } = threeAnswers()

    const erased = [eraseAnswersFrom(db, { ...REPLY, accountId: "acct-other" }), eraseAnswersFrom(db, { ...REPLY, source: "linear" })]

    expect(erased).toEqual([[], []])
    expect(texts(db)).toEqual([CITED.text, CITED.text, null])
  })

  test("keep an answer from storing what it said when one has been deleted by the time it ends", () => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    append(bench, [removal("tombstone", message("m-reply"), at(5))])
    insertAnswer(bench.db, ASKED)

    finishAnswer(bench.db, "answer-1", { ...CITED, objects: [ROOT, REPLY] })

    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "cited", text: null, citations: [OWNER_CITATION, KICKOFF_CITATION] })
    expect(objectsOf(bench.db)).toEqual([])
  })

  test("keep an answer from storing what the checks of its lines came to, with what it said, when one has been deleted by the time it ends", () => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    append(bench, [removal("tombstone", message("m-reply"), at(5))])
    insertAnswer(bench.db, ASKED)

    finishAnswer(bench.db, "answer-1", { ...CHECKED, objects: [ROOT, REPLY] })

    // The version says under which instructions lines were checked, and nothing of the lines: it stays.
    expect(linesHeld(bench.db)).toEqual({ text: null, lines_json: null, check_version: "made-up-check-1" })
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "cited", text: null, lines: null, checkVersion: "made-up-check-1" })
  })

  test("take what the checks of an answer's lines came to with what it said when one is deleted, and leave the version they were checked under", () => {
    const bench = openBench()
    append(bench, [message("m-root")])
    insertAnswer(bench.db, ASKED)
    finishAnswer(bench.db, "answer-1", { ...CHECKED, objects: [ROOT] })
    const before = linesHeld(bench.db)

    const erased = eraseAnswersFrom(bench.db, ROOT)

    expect(before).toEqual({ text: CHECKED.text, lines_json: CHECKED_JSON, check_version: "made-up-check-1" })
    expect(erased).toEqual(["answer-1"])
    expect(linesHeld(bench.db)).toEqual({ text: null, lines_json: null, check_version: "made-up-check-1" })
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "cited", text: null, lines: null, checkVersion: "made-up-check-1" })
  })

  test("leave an answer whose every line was taken away what the checks came to: it stored no text, and names no object to lose that with", () => {
    const bench = openBench()
    append(bench, [message("m-root")])
    insertAnswer(bench.db, ASKED)
    const lines = [{ n: 1, kind: "headline", state: "withdrawn", reason: "contradicted" }] as const
    const end = { ...CHECKED, state: "not_recorded", reason: "unsupported", text: null, lines, citations: [], objects: [ROOT] } as const
    finishAnswer(bench.db, "answer-1", end)

    const erased = eraseAnswersFrom(bench.db, ROOT)

    expect(erased).toEqual([])
    expect(objectsOf(bench.db)).toEqual([])
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "not_recorded", text: null, lines, checkVersion: "made-up-check-1" })
  })

  test("are stored with an answer that ends with no text and a trail of one step or more, and with none that ends with neither", () => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    const trails = [TRAIL.slice(0, 1), [], undefined]
    trails.forEach((trail, index) => {
      insertAnswer(bench.db, { ...ASKED, id: `answer-${index + 1}` })
      finishAnswer(bench.db, `answer-${index + 1}`, { ...SEARCHED, trail, objects: [ROOT, REPLY] })
    })

    expect(objectsOf(bench.db)).toEqual([
      { answerId: "answer-1", ...REPLY },
      { answerId: "answer-1", ...ROOT }
    ])
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "not_recorded", text: null, trail: TRAIL.slice(0, 1) })
  })

  test("take the steps of an answer's deeper search with what it said when one is deleted, and name an answer that held only those steps", () => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    const ends = [
      { ...CHECKED, trail: TRAIL, objects: [ROOT, REPLY] },
      { ...SEARCHED, objects: [REPLY] },
      { ...SEARCHED, objects: [ISSUE] }
    ]
    ends.forEach((end, index) => {
      insertAnswer(bench.db, { ...ASKED, id: `answer-${index + 1}` })
      startFollowUp(bench.db, `answer-${index + 1}`, { at: at(1), version: "made-up-slow-1" })
      finishAnswer(bench.db, `answer-${index + 1}`, end)
    })

    const erased = eraseAnswersFrom(bench.db, REPLY)

    expect([...erased].sort()).toEqual(["answer-1", "answer-2"])
    expect(bench.db.all("SELECT id, text, lines_json, trail_json FROM answer ORDER BY id")).toEqual([
      { id: "answer-1", text: null, lines_json: null, trail_json: null },
      { id: "answer-2", text: null, lines_json: null, trail_json: null },
      { id: "answer-3", text: null, lines_json: null, trail_json: JSON.stringify(TRAIL) }
    ])
    // The time each deeper search started and the version of its instructions say nothing of what it found: both stay, for the day's count.
    expect(bench.db.all("SELECT DISTINCT follow_up_at, follow_up_version FROM answer")).toEqual([
      { follow_up_at: at(1), follow_up_version: "made-up-slow-1" }
    ])
  })

  test("pass over an answer that names the object and holds neither a text nor a trail any more: its steps went with another of its objects", () => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    insertAnswer(bench.db, ASKED)
    finishAnswer(bench.db, "answer-1", { ...SEARCHED, objects: [ROOT, REPLY] })
    const first = eraseAnswersFrom(bench.db, REPLY)

    const second = eraseAnswersFrom(bench.db, ROOT)

    expect([first, second]).toEqual([["answer-1"], []])
    expect(objectsOf(bench.db)).toEqual([
      { answerId: "answer-1", ...REPLY },
      { answerId: "answer-1", ...ROOT }
    ])
  })

  test("keep an answer from storing the steps of its deeper search, with its text and its lines, when one has been deleted by the time it ends", () => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    append(bench, [removal("tombstone", message("m-reply"), at(5))])
    insertAnswer(bench.db, ASKED)

    finishAnswer(bench.db, "answer-1", { ...CHECKED, trail: TRAIL, objects: [ROOT, REPLY] })

    expect(bench.db.get("SELECT text, lines_json, trail_json FROM answer")).toEqual({ text: null, lines_json: null, trail_json: null })
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "cited", text: null, lines: null, trail: null })
    expect(objectsOf(bench.db)).toEqual([])
  })

  test("take the steps of a deeper search that read a line of a past meeting with that line, as a meeting's erasure reaches an answer asked elsewhere", () => {
    const bench = openBench()
    insertAccount(bench.db, { id: "meetings", source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: at(0) })
    const line = { accountId: "meetings", source: "meeting", objectId: "transcript_segment:meeting-past/4" }
    insertAnswer(bench.db, ASKED)
    finishAnswer(bench.db, "answer-1", { ...SEARCHED, objects: [line] })

    const erased = eraseAnswersFrom(bench.db, line)

    expect(erased).toEqual(["answer-1"])
    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ meetingId: null, state: "not_recorded", text: null, trail: null })
  })

  test("keep an answer from storing what it said when the account of one is on its way out", () => {
    const bench = openBench()
    append(bench, [message("m-root")])
    disconnectAccount(bench, ACCOUNT)
    insertAnswer(bench.db, ASKED)

    finishAnswer(bench.db, "answer-1", { ...CITED, objects: [ROOT] })

    expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "cited", text: null })
    expect(objectsOf(bench.db)).toEqual([])
  })

  test.each([
    ["deleted and written anew under its id", [REPLY_DELETED, REPLY_ANEW]],
    ["written anew and its deletion stored behind that version", [REPLY_ANEW, REPLY_DELETED]]
  ])(
    "keep an answer from storing what it said when, since it was asked, one was %s: it is live again as the answer ends",
    (_how, since) => {
      const bench = openBench()
      append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
      insertAnswer(bench.db, ASKED)
      bench.clock.advance(1)
      append(bench, since)

      finishAnswer(bench.db, "answer-1", { ...CITED, objects: [ROOT, REPLY] })

      expect(newestVersion(bench.db, REPLY)).toMatchObject({ op: "upsert", occurredAt: at(6) })
      expect(readAnswer(bench.db, "answer-1")).toMatchObject({ state: "cited", text: null, citations: [OWNER_CITATION, KICKOFF_CITATION] })
      expect(objectsOf(bench.db)).toEqual([])
    }
  )

  test("keep an answer from storing what it said when the log received a deletion of one in the millisecond the answer was asked, and not when it received it 1 ms before: when the source dates the deletion does not count", () => {
    // An hour on: the source dates the deletion long before either question, and the log receives it as the first is asked.
    const bench = openBench(new FakeClock(START + HOUR))
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    append(bench, [REPLY_DELETED, REPLY_ANEW])
    insertAnswer(bench.db, { ...ASKED, id: "asked-in-that-millisecond", askedAt: afterMs(HOUR) })
    insertAnswer(bench.db, { ...ASKED, id: "asked-1-ms-later", askedAt: afterMs(HOUR + 1) })

    for (const id of ["asked-in-that-millisecond", "asked-1-ms-later"]) finishAnswer(bench.db, id, { ...CITED, objects: [ROOT, REPLY] })

    expect(readAnswer(bench.db, "asked-in-that-millisecond")?.text).toBeNull()
    expect(readAnswer(bench.db, "asked-1-ms-later")?.text).toBe(CITED.text)
  })

  test.each([
    ["only changed", REPLY_ANEW],
    ["only went out of sight", removal("absent", message("m-reply"), at(5))]
  ])("leave an answer what it said when one %s since the answer was asked", (_how, since) => {
    const bench = openBench()
    append(bench, [message("m-root"), message("m-reply", { parentId: "m-root" })])
    insertAnswer(bench.db, ASKED)
    bench.clock.advance(1)
    append(bench, [since])

    finishAnswer(bench.db, "answer-1", { ...CITED, objects: [ROOT, REPLY] })

    expect(readAnswer(bench.db, "answer-1")?.text).toBe(CITED.text)
    expect(objectsOf(bench.db)).toEqual([
      { answerId: "answer-1", ...REPLY },
      { answerId: "answer-1", ...ROOT }
    ])
  })

  test.each([
    ["an object its model was not sent", message("m-other"), ACCOUNT],
    ["an object of the same id under another source", issue("m-reply"), ACCOUNT],
    ["an object of the same id under another account", message("m-reply"), OTHER_ACCOUNT]
  ])("leave an answer what it said when what was deleted since it was asked is %s", (_what, other, accountId) => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [message("m-reply")])
    append(bench, [other], { accountId })
    insertAnswer(bench.db, ASKED)
    bench.clock.advance(1)
    append(bench, [removal("tombstone", other, at(5))], { accountId })

    finishAnswer(bench.db, "answer-1", { ...CITED, objects: [REPLY] })

    expect(readAnswer(bench.db, "answer-1")?.text).toBe(CITED.text)
    expect(objectsOf(bench.db)).toEqual([{ answerId: "answer-1", ...REPLY }])
  })

  test("are looked for among the log's deletions by the account, the source and the object: no version of another object is read", () => {
    const bench = openBench()
    append(bench, [message("m-reply")])
    insertAnswer(bench.db, ASKED)

    const plan = planOf(bench.db, (noting) => finishAnswer(noting, "answer-1", { ...CITED, objects: [REPLY] }))
    const statements = plan.split(" || ")
    const ofTheLog = statements.filter((steps) => steps.includes("source_event"))

    // One statement reads the log: it walks the versions of the object alone. When its answer was asked is read once, before it.
    expect(ofTheLog.map((steps) => steps.split(" | "))).toEqual([
      ["SEARCH source_event USING INDEX source_event_object (account_id=? AND source=? AND object_id=?)"]
    ])
    expect(statements.at(0)).toBe("SEARCH answer USING INDEX sqlite_autoindex_answer_1 (id=?)")
  })

  test("are erased for an answer by the rule its end was stored by: once one is deleted, and from the moment the removal of their account is asked", () => {
    const bench = threeAnswers()
    const erasedFor = (): boolean[] => ["answer-1", "answer-2", "answer-3"].map((id) => answerHasErasedObject(bench.db, id))
    const before = erasedFor()

    append(bench, [removal("tombstone", message("m-reply"), at(5))])
    const deleted = erasedFor()
    disconnectAccount(bench, ACCOUNT)

    expect([before, deleted]).toEqual([
      [false, false, false],
      [true, false, false]
    ])
    // No step of the removal has run: the issue's answer still keeps what it said.
    expect([erasedFor(), texts(bench.db)]).toEqual([
      [true, true, false],
      [null, CITED.text, null]
    ])
  })
})

describe("failRunningAnswers", () => {
  test("ends every answer that is still running as failed, with the reason given, and says how many there were", () => {
    const { db } = openBench()
    for (const id of ["answer-1", "answer-2", "answer-3"]) insertAnswer(db, { ...ASKED, id })

    expect(failRunningAnswers(db, "interrupted")).toBe(3)

    expect(["answer-1", "answer-2", "answer-3"].map((id) => readAnswer(db, id))).toEqual(
      ["answer-1", "answer-2", "answer-3"].map((id) => ({ ...RUNNING, id, state: "failed", reason: "interrupted" }))
    )
  })

  test("leaves an answer that has ended as it is, with what it shows and what it cites", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    insertAnswer(db, { ...ASKED, id: "answer-2" })
    finishAnswer(db, "answer-1", CITED)
    const ended = readAnswer(db, "answer-1")

    expect(failRunningAnswers(db, "interrupted")).toBe(1)

    expect(readAnswer(db, "answer-1")).toEqual(ended)
    expect(readAnswer(db, "answer-2")).toMatchObject({ state: "failed", reason: "interrupted", text: null, timings: null })
  })

  test("finds nothing to end in a store where no answer is running, and a second call nothing the first had left", () => {
    const { db } = openBench()
    const before = failRunningAnswers(db, "interrupted")
    insertAnswer(db, ASKED)

    expect([before, failRunningAnswers(db, "interrupted"), failRunningAnswers(db, "interrupted")]).toEqual([0, 1, 0])
  })
})

describe("readAnswer", () => {
  test("gives undefined for an id no answer has", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    expect(readAnswer(db, "answer-2")).toBeUndefined()
    expect(readAnswer(db, "")).toBeUndefined()
  })

  test("gives each answer what is its own, and nothing of another", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    insertAnswer(db, { ...ASKED, id: "answer-2", question: "When is it due?" })
    finishAnswer(db, "answer-1", CITED)
    saveAnswerVerdict(db, "answer-1", "right", at(5))

    expect(readAnswer(db, "answer-1")).toMatchObject({ state: "cited", citations: [{ n: 1 }, { n: 3 }], verdict: "right" })
    expect(readAnswer(db, "answer-2")).toEqual({ ...RUNNING, id: "answer-2", question: "When is it due?" })
  })

  test("refuses timings that are not what an answer's timings are, instead of handing them on", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    finishAnswer(db, "answer-1", CITED)
    db.run("UPDATE answer SET timings_json = ? WHERE id = ?", JSON.stringify({ totalMs: "soon" }), "answer-1")

    expect(() => readAnswer(db, "answer-1")).toThrow(/totalMs/)
  })

  test("reads timings stored before the time to the first confirmed line was kept as those of an answer with no line confirmed, and leaves the row as it is", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    finishAnswer(db, "answer-1", CITED)
    const storedBefore = '{"retrievalMs":35,"firstTextMs":480,"firstLineMs":515,"totalMs":650}'
    db.run("UPDATE answer SET timings_json = ? WHERE id = ?", storedBefore, "answer-1")

    expect(readAnswer(db, "answer-1")?.timings).toEqual({ ...CITED.timings, firstConfirmedMs: null })
    expect(db.get("SELECT timings_json FROM answer")).toEqual({ timings_json: storedBefore })
  })

  const LINE = { n: 1, kind: "headline", state: "confirmed", reason: "supported" }

  test.each([
    ["a line whose check is still under way", [{ ...LINE, state: "checking" }], /state/],
    ["a line of a kind the store never writes", [{ ...LINE, kind: "side" }], /kind/],
    ["a line with no number from 1", [{ ...LINE, n: 0 }], /"n"/],
    ["a line with no reason", [{ ...LINE, reason: "" }], /reason/],
    ["a line that holds what it says", [{ ...LINE, text: "Theo Brandt owns the billing migration" }], /Unrecognized key/],
    ["what is no list of lines", LINE, /expected array/]
  ])("refuses %s in what is kept of the lines' checks, instead of handing it on", (_what, lines, refusal) => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    finishAnswer(db, "answer-1", CHECKED)
    db.run("UPDATE answer SET lines_json = ? WHERE id = ?", JSON.stringify(lines), "answer-1")

    expect(() => readAnswer(db, "answer-1")).toThrow(refusal)
  })

  const STEP = { round: 1, tool: "search", say: "billing migration owner", found: 3 }

  test.each([
    ["a step of a tool no deeper search calls", [{ ...STEP, tool: "browse" }], /tool/],
    ["a step that holds more than a step does", [{ ...STEP, text: "Theo Brandt owns the billing migration" }], /Unrecognized key/],
    ["what is no list of steps", STEP, /expected array/]
  ])("refuses %s in what is kept of a deeper search's steps, instead of handing it on", (_what, trail, refusal) => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    finishAnswer(db, "answer-1", { ...CITED, trail: TRAIL })
    db.run("UPDATE answer SET trail_json = ? WHERE id = ?", JSON.stringify(trail), "answer-1")

    expect(() => readAnswer(db, "answer-1")).toThrow(refusal)
  })
})

describe("saveAnswerVerdict", () => {
  test("stores whether the user found an answer right or wrong, and a later verdict replaces the one before it", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    saveAnswerVerdict(db, "answer-1", "right", at(5))
    const first = readAnswer(db, "answer-1")?.verdict
    saveAnswerVerdict(db, "answer-1", "wrong", at(9))

    expect(first).toBe("right")
    expect(readAnswer(db, "answer-1")?.verdict).toBe("wrong")
    expect(rowsOf(db, "answer_feedback")).toEqual([{ answer_id: "answer-1", verdict: "wrong", at: at(9) }])
  })

  test("refuses a verdict on an answer that is not there", () => {
    const { db } = openBench()

    expect(() => saveAnswerVerdict(db, "no-answer", "right", at(5))).toThrow(/FOREIGN KEY constraint failed/)
    expect(rowsOf(db, "answer_feedback")).toEqual([])
  })
})

describe("recordReads", () => {
  test("stores a row for each chunk that was read, in order: when, by what, for what and which chunk", () => {
    const { db } = openBench()

    recordReads(db, { at: at(1), actor: "answer", purposeRef: "answer-1", chunkIds: ["chunk-owner", "chunk-kickoff", "chunk-design"] })
    recordReads(db, { at: at(2), actor: "answer", purposeRef: null, chunkIds: ["chunk-owner"] })

    expect(rowsOf(db, "read_audit")).toEqual([
      { seq: 1, at: at(1), actor: "answer", purpose_ref: "answer-1", chunk_id: "chunk-owner" },
      { seq: 2, at: at(1), actor: "answer", purpose_ref: "answer-1", chunk_id: "chunk-kickoff" },
      { seq: 3, at: at(1), actor: "answer", purpose_ref: "answer-1", chunk_id: "chunk-design" },
      { seq: 4, at: at(2), actor: "answer", purpose_ref: null, chunk_id: "chunk-owner" }
    ])
  })

  test("stores nothing when no chunk was read", () => {
    const { db } = openBench()

    recordReads(db, { at: at(1), actor: "answer", purposeRef: "answer-1", chunkIds: [] })

    expect(rowsOf(db, "read_audit")).toEqual([])
  })
})

describe("an answer that is deleted", () => {
  test("takes what it cites and its verdict with it, and leaves the record of what was read for it", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)
    insertAnswer(db, { ...ASKED, id: "answer-2" })
    for (const id of ["answer-1", "answer-2"]) {
      finishAnswer(db, id, CITED)
      saveAnswerVerdict(db, id, "right", at(5))
      recordReads(db, { at: at(1), actor: "answer", purposeRef: id, chunkIds: ["chunk-owner"] })
    }

    db.run("DELETE FROM answer WHERE id = ?", "answer-1")

    expect(readAnswer(db, "answer-1")).toBeUndefined()
    expect(readAnswer(db, "answer-2")).toMatchObject({ state: "cited", citations: [{ n: 1 }, { n: 3 }], verdict: "right" })
    expect(db.all("SELECT DISTINCT answer_id FROM answer_citation")).toEqual([{ answer_id: "answer-2" }])
    expect(db.all("SELECT answer_id FROM answer_feedback")).toEqual([{ answer_id: "answer-2" }])
    expect(db.all("SELECT purpose_ref FROM read_audit ORDER BY seq")).toEqual([{ purpose_ref: "answer-1" }, { purpose_ref: "answer-2" }])
  })
})

describe("isAnswerHidden", () => {
  test("says an answer is hidden only while it is a suggested one not yet shown, however it ended, and not for an id no row has", () => {
    const { db } = openBench()
    for (const trigger of ["typed", "manual", "auto", "suggested"] as const) {
      insertAnswer(db, { ...ASKED, id: `answer-${trigger}`, trigger })
      finishAnswer(db, `answer-${trigger}`, CITED)
    }
    insertAnswer(db, { ...ASKED, id: "answer-running", trigger: "suggested" })
    const ids = ["answer-typed", "answer-manual", "answer-auto", "answer-suggested", "answer-running", "answer-9"]
    const before = ids.map((id) => isAnswerHidden(db, id))

    showAnswer(db, "answer-suggested", at(1))

    expect(before).toEqual([false, false, false, true, true, false])
    expect(ids.map((id) => isAnswerHidden(db, id))).toEqual([false, false, false, false, true, false])
  })
})

describe("showAnswer", () => {
  test("shows a hidden answer once: a second call is false, and the time it was first shown stays", () => {
    const { db } = openBench()
    insertAnswer(db, { ...ASKED, trigger: "suggested" })

    const shown = [showAnswer(db, "answer-1", at(1)), showAnswer(db, "answer-1", at(2))]

    expect(shown).toEqual([true, false])
    expect(db.get("SELECT shown_at FROM answer")).toEqual({ shown_at: at(1) })
  })

  test("is false for an answer that is not hidden and for an id no row has, and changes nothing", () => {
    const { db } = openBench()
    insertAnswer(db, ASKED)

    const shown = [showAnswer(db, "answer-1", at(1)), showAnswer(db, "answer-9", at(1))]

    expect(shown).toEqual([false, false])
    expect(db.all("SELECT id, shown_at FROM answer")).toEqual([{ id: "answer-1", shown_at: at(0) }])
  })
})

describe("eraseUnshownAnswers", () => {
  const OBJECT = { accountId: ACCOUNT, source: "slack", objectId: "m-kickoff" }

  /**
   * A store with answers asked in two meetings, each ended with its citations and its object but one still worked out: two
   * of the first meeting's and one of the second's were prepared and never shown; one prepared and one typed were shown.
   */
  function preparedAnswers(): Db {
    const { db } = openBench()
    const prepared = { ...ASKED, meetingId: meeting(db, "meeting-1"), trigger: "suggested" } as const
    insertAnswer(db, { ...prepared, id: "answer-hidden" })
    insertAnswer(db, { ...prepared, id: "answer-running" })
    insertAnswer(db, { ...prepared, id: "answer-shown" })
    insertAnswer(db, { ...ASKED, id: "answer-typed", meetingId: "meeting-1" })
    insertAnswer(db, { ...prepared, id: "answer-elsewhere", meetingId: meeting(db, "meeting-2") })
    for (const id of ["answer-hidden", "answer-shown", "answer-typed", "answer-elsewhere"]) {
      finishAnswer(db, id, { ...CITED, objects: [OBJECT] })
    }
    showAnswer(db, "answer-shown", at(1))
    return db
  }

  /** The answers a store holds, and those of them that cite an excerpt and name an object. */
  function held(db: Db): { answers: string[]; citing: string[]; naming: string[] } {
    const ids = (sql: string): string[] => db.all<{ id: string }>(sql).map(({ id }) => id)
    return {
      answers: ids("SELECT id FROM answer ORDER BY id"),
      citing: ids("SELECT DISTINCT answer_id AS id FROM answer_citation ORDER BY id"),
      naming: ids("SELECT answer_id AS id FROM answer_object ORDER BY id")
    }
  }

  test("erases the answers of a meeting prepared and never shown, with their citations and objects, and returns their ids", () => {
    const db = preparedAnswers()

    const erased = eraseUnshownAnswers(db, "meeting-1")

    expect(erased.sort()).toEqual(["answer-hidden", "answer-running"])
    const kept = ["answer-elsewhere", "answer-shown", "answer-typed"]
    expect(held(db)).toEqual({ answers: kept, citing: kept, naming: kept })
    expect(eraseUnshownAnswers(db, "meeting-1")).toEqual([])
  })

  test("erases with no meeting named every answer prepared and never shown, of every meeting", () => {
    const db = preparedAnswers()

    const erased = eraseUnshownAnswers(db)

    expect(erased.sort()).toEqual(["answer-elsewhere", "answer-hidden", "answer-running"])
    const kept = ["answer-shown", "answer-typed"]
    expect(held(db)).toEqual({ answers: kept, citing: kept, naming: kept })
    expect(eraseUnshownAnswers(db)).toEqual([])
  })
})

// It is for a start that is about to migrate a database, on a connection of its own, before the copy of it is taken.
describe("deleteUnshownLeftovers", () => {
  // The schema the helpers that fill a database were written for, and the one that brought the time an answer was shown.
  const FILLED_AT = MIGRATIONS.findIndex((migration) => migration.name === "erased_hashes") + 1
  const SHOWN_AT = MIGRATIONS.findIndex((migration) => migration.name === "suggested_answers") + 1

  test("finds nothing to delete in a database from before the answers", () => {
    const db = databaseAt(3)

    expect(deleteUnshownLeftovers(db)).toBe(0)

    expect(db.get("PRAGMA user_version")).toEqual({ user_version: 3 })
  })

  test("finds nothing to delete in a database whose answers have no time they were shown, and leaves every row as it is", () => {
    const db = databaseAt(FILLED_AT)
    fillKnowledge(db)
    fillMeeting(db)
    fillModelsAndAnswers(db)
    migrateTo(db, SHOWN_AT - 1)
    const before = everyRowOf(db, tableNames(db))

    expect(deleteUnshownLeftovers(db)).toBe(0)

    expect(before.answer).toHaveLength(1)
    expect(everyRowOf(db, tableNames(db))).toEqual(before)
  })

  test("deletes the answers prepared and never shown in a database that has that time, with their citations, and keeps one shown", () => {
    const db = databaseAt(SHOWN_AT)
    const asked = { meeting_id: null, asked_at: TIME, trigger: "suggested", question: ASKED.question, state: "cited", reason: null }
    const ended = { text: "On Monday [1].", prompt_version: null, timings_json: null, lines_json: null, check_version: null }
    insert(db, "answer", { ...asked, ...ended, id: "answer-hidden", shown_at: null })
    insert(db, "answer", { ...asked, ...ended, id: "answer-shown", shown_at: TIME })
    for (const id of ["answer-hidden", "answer-shown"]) {
      insert(db, "answer_citation", { answer_id: id, n: 1, chunk_id: "chunk-1", source: "slack", object_id: "m1", event_seq: 1 })
    }

    expect(deleteUnshownLeftovers(db)).toBe(1)

    expect(db.all("SELECT id FROM answer")).toEqual([{ id: "answer-shown" }])
    expect(db.all("SELECT answer_id FROM answer_citation")).toEqual([{ answer_id: "answer-shown" }])
  })
})
