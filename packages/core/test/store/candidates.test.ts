import path from "node:path"
import { describe, expect, test } from "vitest"
import {
  ASK_KINDS,
  CANDIDATE_OUTCOMES,
  CANDIDATE_SHAPES,
  CANDIDATE_VERDICTS,
  CHIP_OUTCOMES,
  deleteMeeting,
  insertAnswer,
  insertCandidate,
  insertMeeting,
  meetingCandidates,
  meetingChips,
  migrate,
  MIGRATIONS,
  noteCandidateAnswer,
  openDatabase,
  settleCandidate,
  settleCandidatesLeftPending,
  settleChip,
  type CandidateEnding,
  type CandidateRecord,
  type Db,
  type SqlValue
} from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import { closing, tempDir } from "./support"

const TIME = "2026-12-04T09:00:41.300Z"

/** A database of this build's schema that holds the two meetings the candidates below were taken in. */
function openMigrated(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  insertMeeting(db, { id: "meeting-1", title: "Launch review", startedAt: "2026-12-04T09:00:00.000Z", keep: true })
  insertMeeting(db, { id: "meeting-2", title: null, startedAt: "2026-12-04T10:00:00.000Z", keep: false })
  return db
}

/** A candidate of the first meeting as it is stored while the classifier is asked; `fields` says what is otherwise. */
function candidate(fields: Partial<CandidateRecord> = {}): CandidateRecord {
  return {
    id: "candidate-a",
    meetingId: "meeting-1",
    firstSeq: 3,
    lastSeq: 5,
    turnEndMs: 41_200,
    words: 9,
    shape: "wh",
    mark: true,
    names: 1,
    joined: false,
    promptVersion: "made-up-prompt-1",
    verdict: null,
    kind: null,
    outcome: "pending",
    classifyMs: null,
    createdAt: TIME,
    ...fields
  }
}

/** An answer prepared in the first meeting before anyone asked, for a candidate to note. */
function prepare(db: Db, id: string): string {
  const question = "When does the okapi launch start?"
  insertAnswer(db, { id, meetingId: "meeting-1", askedAt: TIME, trigger: "suggested", question, promptVersion: "made-up-prompt-1" })
  return id
}

/** What came of each candidate, by its id. */
function endings(db: Db): unknown[] {
  return db.all("SELECT id, meeting_id, verdict, kind, outcome, classify_ms FROM question_candidate ORDER BY id")
}

describe("insertCandidate", () => {
  test("keeps a candidate as one row, each member in its own column", () => {
    const db = openMigrated()

    insertCandidate(db, candidate({ joined: true, verdict: "ask", kind: "owner", outcome: "judged", classifyMs: 1_180 }))

    expect(db.all("SELECT * FROM question_candidate")).toEqual([
      {
        id: "candidate-a",
        meeting_id: "meeting-1",
        first_seq: 3,
        last_seq: 5,
        turn_end_ms: 41_200,
        words: 9,
        shape: "wh",
        mark: 1,
        names: 1,
        joined: 1,
        prompt_version: "made-up-prompt-1",
        verdict: "ask",
        kind: "owner",
        outcome: "judged",
        classify_ms: 1_180,
        created_at: TIME,
        answer_id: null,
        chip: null,
        chip_ms: null
      }
    ])
  })

  test("refuses a candidate of a meeting that is not there, and keeps nothing of it", () => {
    const db = openMigrated()

    expect(() => insertCandidate(db, candidate({ meetingId: "meeting-9" }))).toThrow(/FOREIGN KEY constraint failed/)

    expect(db.all("SELECT id FROM question_candidate")).toEqual([])
  })

  // The rules and the classifier hand on these codes, and the table's checks decide what it takes: the two must agree.
  test("takes every shape, verdict, kind and outcome the codes name", () => {
    const db = openMigrated()
    const records = [
      ...CANDIDATE_SHAPES.map((shape) => ({ shape })),
      ...CANDIDATE_VERDICTS.map((verdict) => ({ verdict })),
      ...ASK_KINDS.map((kind) => ({ verdict: "ask" as const, kind })),
      ...CANDIDATE_OUTCOMES.map((outcome) => ({ outcome }))
    ].map((fields, index) => candidate({ id: `candidate-${index + 1}`, ...fields }))

    for (const record of records) insertCandidate(db, record)

    expect(meetingCandidates(db, "meeting-1")).toEqual(records)
  })
})

describe("meetingCandidates", () => {
  test("gives back a meeting's candidates as they were stored, a yes or no as true or false, in the order they were stored, and no other meeting's", () => {
    const db = openMigrated()
    const judged = candidate({
      id: "candidate-c",
      mark: false,
      joined: true,
      verdict: "ask",
      kind: "status",
      outcome: "judged",
      classifyMs: 0
    })
    const rationed = candidate({
      id: "candidate-b",
      firstSeq: 8,
      lastSeq: 8,
      shape: "none",
      names: 0,
      promptVersion: null,
      outcome: "rationed"
    })
    const elsewhere = candidate({ id: "candidate-d", meetingId: "meeting-2", shape: "embedded" })
    for (const record of [judged, candidate(), elsewhere, rationed]) insertCandidate(db, record)

    expect(meetingCandidates(db, "meeting-1")).toEqual([judged, candidate(), rationed])
    expect(meetingCandidates(db, "meeting-2")).toEqual([elsewhere])
    expect(meetingCandidates(db, "meeting-9")).toEqual([])
  })
})

describe("settleCandidate", () => {
  test("sets the outcome, the verdict, the kind and the classifier's time of its own record, and of no other", () => {
    const db = openMigrated()
    insertCandidate(db, candidate())
    insertCandidate(db, candidate({ id: "candidate-b" }))

    settleCandidate(db, "candidate-a", { outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 1_180 })

    expect(meetingCandidates(db, "meeting-1")).toEqual([
      candidate({ outcome: "judged", verdict: "ask", kind: "owner", classifyMs: 1_180 }),
      candidate({ id: "candidate-b" })
    ])
  })

  // A judged ask can be superseded by the turn after it, so a record is settled again over what it came to.
  test("sets what came of a record that was settled already", () => {
    const db = openMigrated()
    insertCandidate(db, candidate({ outcome: "judged", verdict: "ask", kind: "date", classifyMs: 980 }))

    settleCandidate(db, "candidate-a", { outcome: "superseded", verdict: "ask", kind: "date", classifyMs: 980 })

    expect(meetingCandidates(db, "meeting-1")).toEqual([
      candidate({ outcome: "superseded", verdict: "ask", kind: "date", classifyMs: 980 })
    ])
  })

  // A meeting that is discarded is erased before its session has let go of the candidates it was asking about.
  test("changes nothing, and throws nothing, for an id no row has: one never stored, and one whose meeting was erased meanwhile", () => {
    const db = openMigrated()
    insertCandidate(db, candidate())
    insertCandidate(db, candidate({ id: "candidate-b", meetingId: "meeting-2" }))
    deleteMeeting(db, "meeting-2")
    const late: CandidateEnding = { outcome: "late", verdict: null, kind: null, classifyMs: 2_500 }

    settleCandidate(db, "candidate-9", late)
    settleCandidate(db, "candidate-b", late)

    expect(endings(db)).toEqual([
      { id: "candidate-a", meeting_id: "meeting-1", verdict: null, kind: null, outcome: "pending", classify_ms: null }
    ])
  })
})

describe("noteCandidateAnswer and settleChip", () => {
  test("note the answer prepared for a candidate and settle what came of its chip once: a second settling changes nothing", () => {
    const db = openMigrated()
    insertCandidate(db, candidate({ verdict: "ask", kind: "owner", outcome: "judged", classifyMs: 1_180 }))
    insertCandidate(db, candidate({ id: "candidate-b" }))

    noteCandidateAnswer(db, "candidate-a", prepare(db, "answer-1"))
    settleChip(db, "candidate-a", "opened", 1_300)
    settleChip(db, "candidate-a", "expired", null)

    expect(meetingChips(db, "meeting-1")).toEqual([
      { candidateId: "candidate-a", answerId: "answer-1", chip: "opened", chipMs: 1_300 },
      { candidateId: "candidate-b", answerId: null, chip: null, chipMs: null }
    ])
  })

  // A meeting that is discarded is erased before its session has let go of the chips it was preparing.
  test("change nothing, and throw nothing, for an id no row has: one never stored, and one whose meeting was erased meanwhile", () => {
    const db = openMigrated()
    insertCandidate(db, candidate())
    insertCandidate(db, candidate({ id: "candidate-b", meetingId: "meeting-2" }))
    const answerId = prepare(db, "answer-1")
    deleteMeeting(db, "meeting-2")

    for (const id of ["candidate-9", "candidate-b"]) {
      noteCandidateAnswer(db, id, answerId)
      settleChip(db, id, "ended", null)
    }

    expect(db.all("SELECT id, answer_id, chip, chip_ms FROM question_candidate")).toEqual([
      { id: "candidate-a", answer_id: null, chip: null, chip_ms: null }
    ])
  })
})

describe("meetingChips", () => {
  test("gives a meeting's records of chips in the order its candidates were stored, with nulls for what is not decided, and no other meeting's", () => {
    const db = openMigrated()
    const elsewhere = candidate({ id: "candidate-d", meetingId: "meeting-2" })
    for (const record of [candidate({ id: "candidate-c" }), candidate(), elsewhere, candidate({ id: "candidate-b" })]) {
      insertCandidate(db, record)
    }
    noteCandidateAnswer(db, "candidate-c", prepare(db, "answer-c"))
    settleChip(db, "candidate-c", "dismissed", 0)
    noteCandidateAnswer(db, "candidate-a", prepare(db, "answer-a"))
    settleChip(db, "candidate-b", "budget", null)

    expect(meetingChips(db, "meeting-1")).toEqual([
      { candidateId: "candidate-c", answerId: "answer-c", chip: "dismissed", chipMs: 0 },
      { candidateId: "candidate-a", answerId: "answer-a", chip: null, chipMs: null },
      { candidateId: "candidate-b", answerId: null, chip: "budget", chipMs: null }
    ])
    expect(meetingChips(db, "meeting-2")).toEqual([{ candidateId: "candidate-d", answerId: null, chip: null, chipMs: null }])
    expect(meetingChips(db, "meeting-9")).toEqual([])
  })

  // What came of a chip is handed on as these codes, and the table's check decides what it takes: the two must agree.
  test("takes every code of what came of a chip that the codes name", () => {
    const db = openMigrated()
    const records = CHIP_OUTCOMES.map((chip, index) => ({ candidateId: `candidate-${index + 1}`, answerId: null, chip, chipMs: index }))

    for (const { candidateId, chip, chipMs } of records) {
      insertCandidate(db, candidate({ id: candidateId }))
      settleChip(db, candidateId, chip, chipMs)
    }

    expect(meetingChips(db, "meeting-1")).toEqual(records)
  })
})

describe("settleCandidatesLeftPending", () => {
  test("marks as stopped every record left pending, of any meeting, says how many there were, and finds none the second time", () => {
    const db = openMigrated()
    insertCandidate(db, candidate())
    insertCandidate(db, candidate({ id: "candidate-b", verdict: "no", kind: null, outcome: "judged", classifyMs: 1_020 }))
    insertCandidate(db, candidate({ id: "candidate-c", meetingId: "meeting-2" }))

    const settled = [settleCandidatesLeftPending(db), settleCandidatesLeftPending(db)]

    expect(settled).toEqual([2, 0])
    expect(endings(db)).toEqual([
      { id: "candidate-a", meeting_id: "meeting-1", verdict: null, kind: null, outcome: "stopped", classify_ms: null },
      { id: "candidate-b", meeting_id: "meeting-1", verdict: "no", kind: null, outcome: "judged", classify_ms: 1_020 },
      { id: "candidate-c", meeting_id: "meeting-2", verdict: null, kind: null, outcome: "stopped", classify_ms: null }
    ])
  })
})

// What was said is the meeting's lines' to hold: a record names them by their numbers.
describe("the record of a candidate", () => {
  test("holds no text: every value is a number, null, an id, a time, the version of the instructions or a code, and no other column is of text", () => {
    const db = openMigrated()
    insertCandidate(db, candidate({ verdict: "ask", kind: "owner", outcome: "judged", classifyMs: 1_180 }))
    insertCandidate(db, candidate({ id: "candidate-b", meetingId: "meeting-2", promptVersion: null, outcome: "rationed" }))
    noteCandidateAnswer(db, "candidate-a", prepare(db, "answer-1"))
    settleChip(db, "candidate-a", "opened", 1_300)
    const codes: SqlValue[] = [...CANDIDATE_SHAPES, ...CANDIDATE_VERDICTS, ...ASK_KINDS, ...CANDIDATE_OUTCOMES, ...CHIP_OUTCOMES]
    const named: SqlValue[] = ["candidate-a", "candidate-b", "meeting-1", "meeting-2", TIME, "made-up-prompt-1", "answer-1"]
    const textColumns = ["id", "meeting_id", "shape", "prompt_version", "verdict", "kind", "outcome", "created_at", "answer_id", "chip"]

    const values = db.all<Record<string, SqlValue>>("SELECT * FROM question_candidate").flatMap((row) => Object.values(row))

    expect(values).toHaveLength(38)
    expect(
      values.filter((value) => typeof value !== "number" && value !== null && !named.includes(value) && !codes.includes(value))
    ).toEqual([])
    expect(db.all("SELECT name FROM pragma_table_info('question_candidate') WHERE type = 'TEXT' ORDER BY cid")).toEqual(
      textColumns.map((name) => ({ name }))
    )
  })
})
