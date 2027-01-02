import { describe, expect, test } from "vitest"
import {
  appendMeetingLine,
  deleteMeeting,
  insertMeeting,
  listMeetings,
  meetingLines,
  readMeeting,
  recentMeetingLines,
  setMeetingStatus,
  unfinishedMeetings,
  type Db,
  type MeetingLine,
  type NewMeetingLine
} from "../../src/store/index"
import { deleteUnkeptLeftovers } from "../../src/store/meetings"
import { at, openBench } from "../ingest/support"
import { databaseAt, insert, TIME } from "./migrations/support"

/** Stores a made-up meeting that started so many minutes after the bench's clock did. */
function meeting(db: Db, id: string, minutes = 0, keep = true): void {
  insertMeeting(db, { id, title: `Review ${id}`, startedAt: at(minutes), keep })
}

/** A made-up line of a meeting under a number, heard on the system channel unless the test says otherwise. */
function line(meetingId: string, seq: number, text: string, rest: Partial<NewMeetingLine> = {}): MeetingLine {
  return { meetingId, seq, channel: "system", startMs: 0, endMs: 1_000, text, words: null, echo: false, createdAt: at(0), ...rest }
}

describe("insertMeeting", () => {
  test("stores a meeting as live, with no end and no lines, and readMeeting gives it back", () => {
    const { db } = openBench()

    insertMeeting(db, { id: "meeting-1", title: "Launch review", startedAt: at(0), keep: true })
    insertMeeting(db, { id: "meeting-2", title: null, startedAt: at(1), keep: false })

    expect(readMeeting(db, "meeting-1")).toEqual({
      id: "meeting-1",
      title: "Launch review",
      startedAt: at(0),
      endedAt: null,
      status: "live",
      keep: true,
      lines: 0
    })
    expect(readMeeting(db, "meeting-2")).toMatchObject({ title: null, keep: false, status: "live" })
    expect(readMeeting(db, "meeting-9")).toBeUndefined()
  })

  test("refuses a second meeting under the same id", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")

    expect(() => meeting(db, "meeting-1", 5)).toThrow(/UNIQUE constraint failed/)

    expect(readMeeting(db, "meeting-1")).toMatchObject({ startedAt: at(0) })
  })
})

describe("setMeetingStatus", () => {
  test("sets where a meeting stands and when it ended, and takes the end away again", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    meeting(db, "meeting-2")

    setMeetingStatus(db, "meeting-1", { status: "finished", endedAt: at(30) })
    const finished = readMeeting(db, "meeting-1")
    setMeetingStatus(db, "meeting-1", { status: "live", endedAt: null })
    setMeetingStatus(db, "meeting-9", { status: "paused", endedAt: null })

    expect(finished).toMatchObject({ status: "finished", endedAt: at(30) })
    expect(readMeeting(db, "meeting-1")).toMatchObject({ status: "live", endedAt: null })
    expect(readMeeting(db, "meeting-2")).toMatchObject({ status: "live", endedAt: null })
  })

  test.each(["live", "paused", "finished", "interrupted"] as const)("takes the status %s", (status) => {
    const { db } = openBench()
    meeting(db, "meeting-1")

    setMeetingStatus(db, "meeting-1", { status, endedAt: null })

    expect(readMeeting(db, "meeting-1")?.status).toBe(status)
  })
})

describe("appendMeetingLine", () => {
  test("stores each line under the number it is given, each meeting's on their own, in whatever order they are stored", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    meeting(db, "meeting-2")

    appendMeetingLine(db, line("meeting-1", 2, "On Monday."))
    appendMeetingLine(db, line("meeting-2", 1, "Somewhere else entirely."))
    appendMeetingLine(db, line("meeting-1", 1, "When does the rollout start?"))
    appendMeetingLine(db, line("meeting-1", 4, "Good."))

    // A number can stay unused: the line it was kept for may never have been stored.
    expect(meetingLines(db, "meeting-1").map(({ seq, text }) => [seq, text])).toEqual([
      [1, "When does the rollout start?"],
      [2, "On Monday."],
      [4, "Good."]
    ])
    expect(meetingLines(db, "meeting-2").map(({ seq, text }) => [seq, text])).toEqual([[1, "Somewhere else entirely."]])
  })

  test("stores a line whole: its channel, its times, its words and whether it is an echo", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    const words = [
      { text: "On", startMs: 5_000, endMs: 5_200 },
      { text: "Monday.", startMs: 5_250, endMs: 5_900 }
    ]
    const spoken = line("meeting-1", 1, "On Monday.", {
      channel: "microphone",
      startMs: 5_000,
      endMs: 5_900,
      words,
      echo: true,
      createdAt: at(1)
    })

    appendMeetingLine(db, spoken)
    appendMeetingLine(db, line("meeting-1", 2, "Good."))

    expect(meetingLines(db, "meeting-1")).toEqual([spoken, line("meeting-1", 2, "Good.")])
  })

  test("refuses a second line under a number its meeting holds, and a line that is refused or rolled back leaves its number free", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    appendMeetingLine(db, line("meeting-1", 1, "First."))

    expect(() => appendMeetingLine(db, line("meeting-1", 1, "First again."))).toThrow(/UNIQUE constraint failed/)
    expect(() => appendMeetingLine(db, line("meeting-1", 2, "Half a millisecond.", { startMs: 0.5 }))).toThrow()
    expect(() =>
      db.transaction(() => {
        appendMeetingLine(db, line("meeting-1", 2, "Taken back."))
        throw new Error("rolled back by the test")
      })
    ).toThrow("rolled back by the test")
    appendMeetingLine(db, line("meeting-1", 2, "Second."))

    expect(meetingLines(db, "meeting-1").map(({ seq, text }) => [seq, text])).toEqual([
      [1, "First."],
      [2, "Second."]
    ])
  })

  test("refuses a line of a meeting that does not exist", () => {
    const { db } = openBench()

    expect(() => appendMeetingLine(db, line("meeting-9", 1, "Nobody said this."))).toThrow(/FOREIGN KEY constraint failed/)
  })
})

describe("listMeetings", () => {
  test("gives every meeting with how many lines it holds, newest first, and by id among those of one moment", () => {
    const { db } = openBench()
    meeting(db, "meeting-b", 10)
    meeting(db, "meeting-a", 10)
    meeting(db, "meeting-old", 0, false)
    meeting(db, "meeting-new", 20)
    for (const [index, text] of ["One.", "Two."].entries()) appendMeetingLine(db, line("meeting-old", index + 1, text))
    appendMeetingLine(db, line("meeting-a", 1, "Three.", { echo: true }))
    setMeetingStatus(db, "meeting-old", { status: "finished", endedAt: at(5) })

    expect(listMeetings(db).map(({ id, status, keep, lines }) => ({ id, status, keep, lines }))).toEqual([
      { id: "meeting-new", status: "live", keep: true, lines: 0 },
      { id: "meeting-b", status: "live", keep: true, lines: 0 },
      { id: "meeting-a", status: "live", keep: true, lines: 1 },
      { id: "meeting-old", status: "finished", keep: false, lines: 2 }
    ])
  })

  test("gives none for a store without meetings", () => {
    expect(listMeetings(openBench().db)).toEqual([])
  })

  test("gives a page of them: the newest so many, and only those that started before a moment when one is given", () => {
    const { db } = openBench()
    for (const minutes of [0, 10, 20, 30]) meeting(db, `meeting-${minutes}`, minutes)
    const ids = (page: { limit?: number; before?: string }): string[] => listMeetings(db, page).map(({ id }) => id)

    expect(ids({ limit: 3 })).toEqual(["meeting-30", "meeting-20", "meeting-10"])
    expect(ids({ limit: 3, before: at(10) })).toEqual(["meeting-0"])
    expect(ids({ before: at(20, 1) })).toEqual(["meeting-20", "meeting-10", "meeting-0"])
    expect(ids({ limit: 1, before: at(0) })).toEqual([])
  })
})

describe("meetingLines", () => {
  test("gives a meeting's own lines and no other meeting's, and none for a meeting without lines or one that does not exist", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    meeting(db, "meeting-2")
    appendMeetingLine(db, line("meeting-2", 1, "Only here."))

    expect(meetingLines(db, "meeting-1")).toEqual([])
    expect(meetingLines(db, "meeting-2").map((stored) => stored.text)).toEqual(["Only here."])
    expect(meetingLines(db, "meeting-9")).toEqual([])
  })
})

describe("recentMeetingLines", () => {
  test("gives the lines that ended within so many milliseconds of the meeting's last line's end, in the order of their numbers", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    appendMeetingLine(db, line("meeting-1", 1, "Too early by a millisecond.", { startMs: 0, endMs: 9_999 }))
    appendMeetingLine(db, line("meeting-1", 2, "Just in time.", { startMs: 9_000, endMs: 10_000, channel: "microphone" }))
    appendMeetingLine(db, line("meeting-1", 4, "The last to end.", { startMs: 60_000, endMs: 70_000 }))
    appendMeetingLine(db, line("meeting-1", 3, "Stored late, under a lower number.", { startMs: 50_000, endMs: 69_000 }))

    expect(recentMeetingLines(db, "meeting-1", 60_000)).toEqual([
      { seq: 2, channel: "microphone", startMs: 9_000, endMs: 10_000, text: "Just in time.", echo: false },
      { seq: 3, channel: "system", startMs: 50_000, endMs: 69_000, text: "Stored late, under a lower number.", echo: false },
      { seq: 4, channel: "system", startMs: 60_000, endMs: 70_000, text: "The last to end.", echo: false }
    ])
    expect(recentMeetingLines(db, "meeting-1", 0).map((recent) => recent.seq)).toEqual([4])
    expect(recentMeetingLines(db, "meeting-1", 70_000).map((recent) => recent.seq)).toEqual([1, 2, 3, 4])
  })

  test("gives an echo as one, and counts back from it when it is the last line to end", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    appendMeetingLine(db, line("meeting-1", 1, "Said by the other side.", { startMs: 0, endMs: 4_000 }))
    appendMeetingLine(db, line("meeting-1", 2, "said by the other side", { startMs: 100, endMs: 5_000, channel: "microphone", echo: true }))

    expect(recentMeetingLines(db, "meeting-1", 1_000)).toEqual([
      { seq: 1, channel: "system", startMs: 0, endMs: 4_000, text: "Said by the other side.", echo: false },
      { seq: 2, channel: "microphone", startMs: 100, endMs: 5_000, text: "said by the other side", echo: true }
    ])
    expect(recentMeetingLines(db, "meeting-1", 999).map((recent) => recent.seq)).toEqual([2])
  })

  test("counts back from where the meeting was said to when that is beyond its last line's end: words that are no row yet have moved its clock", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    appendMeetingLine(db, line("meeting-1", 1, "Ended long before what was said last.", { startMs: 0, endMs: 2_000 }))

    expect(recentMeetingLines(db, "meeting-1", 120_000, 122_000).map((recent) => recent.seq)).toEqual([1])
    expect(recentMeetingLines(db, "meeting-1", 120_000, 122_001)).toEqual([])
    expect(recentMeetingLines(db, "meeting-1", 120_000, 300_000)).toEqual([])
  })

  test("counts back from its last line's end when the meeting was said to no further than that: its clock never stands before a line it holds", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    appendMeetingLine(db, line("meeting-1", 1, "Too early by a millisecond.", { startMs: 0, endMs: 1_999 }))
    appendMeetingLine(db, line("meeting-1", 2, "Just in time.", { startMs: 1_000, endMs: 2_000 }))
    appendMeetingLine(db, line("meeting-1", 3, "The last to end.", { startMs: 121_000, endMs: 122_000 }))

    for (const saidToMs of [0, 2_000, 121_999, 122_000]) {
      expect(
        recentMeetingLines(db, "meeting-1", 120_000, saidToMs).map((recent) => recent.seq),
        `said to ${saidToMs} ms`
      ).toEqual([2, 3])
    }
  })

  test("gives a meeting's own lines and no other meeting's, and none for a meeting without lines or one that does not exist", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    meeting(db, "meeting-2")
    appendMeetingLine(db, line("meeting-2", 1, "Only here.", { startMs: 500_000, endMs: 501_000 }))
    meeting(db, "meeting-3")
    appendMeetingLine(db, line("meeting-3", 1, "Long before the other meeting's line."))

    expect(recentMeetingLines(db, "meeting-1", 120_000)).toEqual([])
    expect(recentMeetingLines(db, "meeting-2", 120_000).map((recent) => recent.text)).toEqual(["Only here."])
    expect(recentMeetingLines(db, "meeting-3", 120_000).map((recent) => recent.text)).toEqual(["Long before the other meeting's line."])
    expect(recentMeetingLines(db, "meeting-9", 120_000)).toEqual([])
  })
})

describe("deleteMeeting", () => {
  test("deletes a meeting with its lines and no other meeting's, and says whether there was one", () => {
    const { db } = openBench()
    meeting(db, "meeting-1")
    meeting(db, "meeting-2")
    for (const [id, seq] of [
      ["meeting-1", 1],
      ["meeting-1", 2],
      ["meeting-2", 1]
    ] as const) {
      appendMeetingLine(db, line(id, seq, "The okapi budget is approved."))
    }

    const deleted = [deleteMeeting(db, "meeting-1"), deleteMeeting(db, "meeting-1"), deleteMeeting(db, "meeting-9")]

    expect(deleted).toEqual([true, false, false])
    expect(listMeetings(db).map(({ id, lines }) => [id, lines])).toEqual([["meeting-2", 1]])
    expect(db.all("SELECT meeting_id FROM meeting_segment")).toEqual([{ meeting_id: "meeting-2" }])
  })
})

describe("unfinishedMeetings", () => {
  test("gives the meetings that are still live or paused, oldest first, and none that finished or was interrupted", () => {
    const { db } = openBench()
    for (const [id, minutes] of [
      ["meeting-paused", 3],
      ["meeting-live", 1],
      ["meeting-finished", 0],
      ["meeting-interrupted", 2]
    ] as const) {
      meeting(db, id, minutes, id !== "meeting-live")
    }
    setMeetingStatus(db, "meeting-paused", { status: "paused", endedAt: null })
    setMeetingStatus(db, "meeting-finished", { status: "finished", endedAt: at(9) })
    setMeetingStatus(db, "meeting-interrupted", { status: "interrupted", endedAt: null })
    appendMeetingLine(db, line("meeting-paused", 1, "Still here."))

    expect(unfinishedMeetings(db).map(({ id, status, keep, lines }) => ({ id, status, keep, lines }))).toEqual([
      { id: "meeting-live", status: "live", keep: false, lines: 0 },
      { id: "meeting-paused", status: "paused", keep: true, lines: 1 }
    ])
  })
})

describe("deleteUnkeptLeftovers", () => {
  test("deletes the meetings left live or paused that were not to be kept, with their lines, and says how many there were", () => {
    const { db } = openBench()
    for (const [id, status, keep] of [
      ["meeting-live", "live", true],
      ["meeting-paused", "paused", true],
      ["meeting-unkept", "live", false],
      ["meeting-unkept-paused", "paused", false],
      ["meeting-finished", "finished", true],
      ["meeting-interrupted", "interrupted", true]
    ] as const) {
      meeting(db, id, 0, keep)
      setMeetingStatus(db, id, { status, endedAt: status === "finished" ? at(30) : null })
      appendMeetingLine(db, line(id, 1, "The okapi budget is approved."))
    }

    const deleted = [deleteUnkeptLeftovers(db), deleteUnkeptLeftovers(db)]

    expect(deleted).toEqual([2, 0])
    const left = ["meeting-finished", "meeting-interrupted", "meeting-live", "meeting-paused"]
    expect(
      listMeetings(db)
        .map(({ id }) => id)
        .sort()
    ).toEqual(left)
    expect(db.all("SELECT meeting_id FROM meeting_segment ORDER BY meeting_id")).toEqual(left.map((id) => ({ meeting_id: id })))
  })

  test("finds nothing to delete in a database from before the meetings, and leaves it as it is", () => {
    const db = databaseAt(2)

    expect(deleteUnkeptLeftovers(db)).toBe(0)

    expect(db.get("PRAGMA user_version")).toEqual({ user_version: 2 })
  })

  // A start deletes them before it migrates, so the rows are an older schema's: here the one the meetings came with, and the answers'.
  test.each([3, 4])("deletes them from a database of schema %i, with everything that hangs on such a meeting there", (version) => {
    const db = databaseAt(version)
    for (const [id, keep] of [
      ["meeting-unkept", 0],
      ["meeting-kept", 1]
    ] as const) {
      insert(db, "meeting", { id, title: `Review ${id}`, started_at: TIME, ended_at: null, status: "live", keep, calendar_event_id: null })
      const said = { meeting_id: id, seq: 1, channel: "system", start_ms: 0, end_ms: 900, text: "The okapi budget is approved." }
      insert(db, "meeting_segment", { ...said, speaker_ref: null, words_json: null, is_echo: 0, created_at: TIME })
      if (version < 4) continue
      const asked = { asked_at: TIME, trigger: "manual", question: "Is the okapi budget approved?", state: "cited", reason: null }
      insert(db, "answer", { id: `answer-${id}`, meeting_id: id, ...asked, text: "Yes [1].", prompt_version: null, timings_json: null })
      insert(db, "answer_citation", {
        answer_id: `answer-${id}`,
        n: 1,
        chunk_id: "chunk-1",
        source: "slack",
        object_id: "m1",
        event_seq: 1
      })
    }

    expect(deleteUnkeptLeftovers(db)).toBe(1)

    expect(db.all("SELECT id FROM meeting")).toEqual([{ id: "meeting-kept" }])
    expect(db.all("SELECT meeting_id FROM meeting_segment")).toEqual([{ meeting_id: "meeting-kept" }])
    if (version < 4) return
    expect(db.all("SELECT id FROM answer")).toEqual([{ id: "answer-meeting-kept" }])
    expect(db.all("SELECT answer_id FROM answer_citation")).toEqual([{ answer_id: "answer-meeting-kept" }])
  })
})
