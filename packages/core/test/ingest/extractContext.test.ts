import { describe, expect, test } from "vitest"
import { paragraphsOf as paragraphsTheEvaluationNumbers } from "../../src/bench"
import { personRef, type SourceEvent } from "../../src/connectors/contract"
import { eventIdOf } from "../../src/ingest/append"
import { extractContext, paragraphsOf, type ExtractContext, type ExtractLine } from "../../src/ingest/extractContext"
import { identityIdOf } from "../../src/ledger/ids"
import type { UnitRef } from "../../src/store/chunks"
import { readIdentity } from "../../src/store/people"
import { FakeClock } from "../../src/testing/index"
import {
  ACCOUNT,
  append,
  at,
  comment,
  document,
  issue,
  line,
  message,
  numberFourteen,
  NUMBER_FOURTEEN,
  openBench,
  removal,
  START,
  storedEvents,
  type Bench
} from "./support"

const WINDOW_UNIT = { accountId: ACCOUNT, source: "slack", unitKey: `window:C-launch:${at(0)}` }
const THREAD_UNIT = { accountId: ACCOUNT, source: "slack", unitKey: "thread:m1" }
const COMMENT_UNIT = { accountId: ACCOUNT, source: "linear", unitKey: "object:c1" }
const DOCUMENT_UNIT = { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:doc-1" }

/** What a unit gives the extraction model on the bench's clock, which tells the Mac's time zone. */
function contextOf(bench: Bench, unit: UnitRef): ReturnType<typeof extractContext> {
  return extractContext({ db: bench.db, timeZone: bench.clock.timeZone(), bringUpToDate: () => undefined }, unit)
}

/** What a unit gives the extraction model, for a unit the test expects to be read. */
function read(bench: Bench, unit: UnitRef): ExtractContext {
  const context = contextOf(bench, unit)
  if ("unread" in context) throw new Error(`the unit was left unread as ${context.unread}`)
  return context
}

/** The place in the log of an object's newest version. */
function newestSeq(bench: Bench, objectId: string): number {
  return storedEvents(bench.db).findLast((event) => event.objectId === objectId)?.seq ?? -1
}

/** A line of a message or a comment as the bench's clock in UTC dates it, written by nobody the log knows. */
function writtenLine(bench: Bench, n: number, event: SourceEvent, text: string, by: string): ExtractLine {
  const time = event.occurredAt
  const line = { objectId: event.objectId, eventSeq: newestSeq(bench, event.objectId), offset: 0, text, at: time, day: time.slice(0, 10) }
  return { n, ...line, by, authorIdentityId: null, spoken: false }
}

/** A line of a meeting as the bench's clock in UTC dates it, numbered `n`: 0 for one said before the stretch read. */
function spokenLine(bench: Bench, n: number, event: SourceEvent, text: string, by: "You" | "Them"): ExtractLine {
  const time = event.occurredAt
  const line = { objectId: event.objectId, eventSeq: newestSeq(bench, event.objectId), offset: 0, text, at: time, day: time.slice(0, 10) }
  return { n, ...line, by, authorIdentityId: null, spoken: true }
}

/** Objects of the bench's account in one source. */
function objectsOf(source: string, ...objectIds: string[]) {
  return objectIds.map((objectId) => ({ accountId: ACCOUNT, source, objectId }))
}

/** The stretch of the made-up meeting that holds its lines numbered from `8n`, as ingest keys it. */
function stretch(n: number): UnitRef {
  return { accountId: ACCOUNT, source: "meeting", unitKey: `meeting:meeting-1:${n}` }
}

/** The made-up meeting's lines numbered from `from` up to `to`, as `line` writes them. */
function linesFrom(from: number, to: number): SourceEvent[] {
  return Array.from({ length: to - from }, (_, index) => line(from + index))
}

/** Who `line` says spoke the line it numbers `seq`: the microphone on the even ones. */
function speakerOf(seq: number): "You" | "Them" {
  return seq % 2 === 0 ? "You" : "Them"
}

describe("extractContext", () => {
  test("dates a line by the day its time falls on in the clock's time zone: 23:30 in New York is the next day in UTC", () => {
    const written = "2026-11-05T04:30:00.000Z"
    const unit = { ...WINDOW_UNIT, unitKey: `window:C-launch:${written}` }
    const dayIn = (zone: string) => {
      const bench = openBench(new FakeClock(START, zone))
      append(bench, [message("m1", { createdAt: written, text: "The rollout moves to Friday." })])
      return read(bench, unit).lines.map((line) => [line.at, line.day])
    }

    expect(dayIn("America/New_York")).toEqual([[written, "2026-11-04"]])
    expect(dayIn("UTC")).toEqual([[written, "2026-11-05"]])
  })

  test("reads a unit whose lines hold 16,000 characters together, counted in UTF-16 units, and leaves one of 16,001 unread", () => {
    const benchWith = (last: number) => {
      const bench = openBench()
      // The first line ends in a character beyond the basic plane, which takes two UTF-16 units.
      const events = [
        message("m1", { text: `${"a".repeat(9_998)}\u{1D11E}` }),
        message("m2", { parentId: "m1", createdAt: at(1), text: "b".repeat(last) })
      ]
      append(bench, events)
      return { bench, eventIds: events.map((event) => eventIdOf(ACCOUNT, event)).toSorted() }
    }
    const atTheLimit = benchWith(6_000)
    const pastIt = benchWith(6_001)

    expect(read(atTheLimit.bench, THREAD_UNIT).lines.map((line) => line.text.length)).toEqual([10_000, 6_000])
    expect(contextOf(pastIt.bench, THREAD_UNIT)).toEqual({ unread: "too_long", memberEventIds: pastIt.eventIds })
  })

  test("gives a thread's lines in the order they were written, the oldest reply standing in for a root that is not there", () => {
    const bench = openBench()
    const later = message("m3", { parentId: "m1", createdAt: at(3), text: "Then the docs." })
    const earlier = message("m2", { parentId: "m1", createdAt: at(2), authorName: "Theo Brandt", text: "The keys first." })
    append(bench, [later, earlier])

    expect(read(bench, THREAD_UNIT)).toEqual({
      unit: THREAD_UNIT,
      kind: "thread",
      title: "#launch: The keys first.",
      memberEventIds: [eventIdOf(ACCOUNT, later), eventIdOf(ACCOUNT, earlier)].toSorted(),
      lines: [
        writtenLine(bench, 1, earlier, "The keys first.", "Theo Brandt"),
        writtenLine(bench, 2, later, "Then the docs.", "Maya Okafor")
      ],
      before: [],
      people: [],
      items: [],
      facts: [],
      sent: objectsOf("slack", "m2", "m3")
    })
  })

  test("gives a window's lines in the order they were written, and none of the next window or of a reply", () => {
    const bench = openBench()
    const second = message("m2", { createdAt: at(4), text: "Second." })
    const first = message("m1", { createdAt: at(1), text: "First." })
    append(bench, [
      second,
      first,
      message("m3", { createdAt: at(16), text: "In the next window." }),
      message("m4", { parentId: "m9", createdAt: at(5), text: "A reply." })
    ])

    const context = read(bench, WINDOW_UNIT)

    expect([context.kind, context.title]).toEqual(["window", "#launch, 2026-10-10 09:00"])
    expect(context.lines).toEqual([
      writtenLine(bench, 1, first, "First.", "Maya Okafor"),
      writtenLine(bench, 2, second, "Second.", "Maya Okafor")
    ])
    expect(context.memberEventIds).toEqual([eventIdOf(ACCOUNT, first), eventIdOf(ACCOUNT, second)].toSorted())
    expect(context.sent).toEqual(objectsOf("slack", "m1", "m2"))
  })

  test("titles a comment's unit with what it was made on, and sends that object beside the comment's", () => {
    const bench = openBench()
    const remark = comment("c1", { parentId: "issue-1" })
    append(bench, [issue("issue-1"), remark])

    const context = read(bench, COMMENT_UNIT)

    expect([context.kind, context.title]).toEqual(["comment", "Comment on ENG-142 Rotate the signing keys"])
    expect(context.lines).toEqual([writtenLine(bench, 1, remark, "The staging keys are done.", "Priya Raman")])
    expect(context.memberEventIds).toEqual([eventIdOf(ACCOUNT, remark)])
    expect(context.sent).toEqual(objectsOf("linear", "c1", "issue-1"))
  })

  test("titles a comment whose parent is stored as absent 'Comment', and sends nothing of the parent", () => {
    const bench = openBench()
    const parent = issue("issue-1")
    append(bench, [parent, comment("c1", { parentId: "issue-1" })])
    append(bench, [removal("absent", parent, at(5))])

    const context = read(bench, COMMENT_UNIT)

    expect(context.title).toBe("Comment")
    expect(context.sent).toEqual(objectsOf("linear", "c1"))
    expect(JSON.stringify(context)).not.toMatch(/ENG-142|signing keys/)
  })

  test("sends the document a comment was made on", () => {
    const bench = openBench()
    append(bench, [document("doc-1", { title: "Launch plan" }, { source: "linear" }), comment("c1", { parentId: "doc-1" })])

    const context = read(bench, COMMENT_UNIT)

    expect(context.title).toBe("Comment on Launch plan")
    expect(context.sent).toEqual(objectsOf("linear", "c1", "doc-1"))
  })

  test("gives a document a line for each paragraph, where it begins in the version's text, and never its fields", () => {
    const bench = openBench()
    const text = "We launch in two steps.\n\n  Rotate the keys,\nthen tell everyone.  \n \t\n\n\nNone yet.\n"
    const plan = document(
      "doc-1",
      { text, fields: { status: "Draft", reviewer: "Theo Brandt" } },
      { actorRef: personRef("gdrive", "maya") }
    )
    append(bench, [plan])

    const context = read(bench, DOCUMENT_UNIT)

    expect(context.lines.map((line) => [line.n, line.text, line.by, line.authorIdentityId])).toEqual([
      [1, "We launch in two steps.", "Maya Okafor", null],
      [2, "Rotate the keys,\nthen tell everyone.", "Maya Okafor", null],
      [3, "None yet.", "Maya Okafor", null]
    ])
    expect(context.lines.map((line) => text.slice(line.offset, line.offset + line.text.length))).toEqual(
      context.lines.map((line) => line.text)
    )
    const version = [newestSeq(bench, "doc-1"), at(0)]
    expect(context.lines.map((line) => [line.eventSeq, line.at])).toEqual([version, version, version])
    expect(JSON.stringify(context)).not.toMatch(/Draft|Status|Reviewer|Theo/)
    expect(context.sent).toEqual(objectsOf("gdrive", "doc-1"))
    expect(paragraphsTheEvaluationNumbers(text)).toEqual(context.lines.map(({ offset, text: paragraph }) => ({ offset, text: paragraph })))
  })

  test("sends a folder's document under its title, and no part of its address", () => {
    const bench = openBench()
    const fileId = "4f1c2e9a7b3d5e6f8a9b0c1d"
    const file = document(
      fileId,
      { url: "file:///Volumes/Archive/quarterly/launch-notes.md", authorName: null, title: "launch-notes", text: "Freeze on the 14th." },
      { source: "localfs", visibility: "private" }
    )
    append(bench, [file])

    const context = read(bench, { accountId: ACCOUNT, source: "localfs", unitKey: `doc:${fileId}` })

    expect([context.title, context.lines.map((line) => [line.text, line.by])]).toEqual([
      "launch-notes",
      [["Freeze on the 14th.", "Someone"]]
    ])
    expect(JSON.stringify(context)).not.toMatch(/file:|Volumes|Archive|quarterly|\.md/)
  })

  test("reads a private channel's unit, and leaves a direct message's unread with its versions named and its words untouched", () => {
    const bench = openBench()
    const asked = message("m1", { text: "Can you take the rotation?" }, { visibility: "dm" })
    const answered = message("m2", { parentId: "m1", createdAt: at(1), text: "Yes, by Friday." }, { visibility: "dm" })
    append(bench, [asked, answered])
    append(bench, [
      message("p1", { createdAt: at(2), containerId: "C-ops", containerName: "ops", text: "Ops only." }, { visibility: "private" })
    ])

    const direct = contextOf(bench, THREAD_UNIT)
    const ops = read(bench, { ...WINDOW_UNIT, unitKey: `window:C-ops:${at(0)}` })

    expect(direct).toEqual({
      unread: "direct_message",
      memberEventIds: [eventIdOf(ACCOUNT, asked), eventIdOf(ACCOUNT, answered)].toSorted()
    })
    expect(ops.lines.map((line) => line.text)).toEqual(["Ops only."])
  })

  test("leaves a window of a group's direct messages unread, and a thread that holds one direct message among others", () => {
    const bench = openBench()
    const group = { containerId: "mpdm-maya--theo--priya-1", containerName: null }
    const firstOfGroup = message("g1", { ...group, text: "Keep the rotation between us." }, { visibility: "dm" })
    const secondOfGroup = message("g2", { ...group, createdAt: at(1), text: "Agreed." }, { visibility: "dm" })
    const open = message("m1", { text: "Who takes the rotation?" })
    const aside = message("m2", { parentId: "m1", createdAt: at(1), text: "I will, quietly." }, { visibility: "dm" })
    append(bench, [firstOfGroup, secondOfGroup, open, aside])

    const groupWindow = contextOf(bench, { ...WINDOW_UNIT, unitKey: `window:${group.containerId}:${at(0)}` })

    expect(groupWindow).toEqual({
      unread: "direct_message",
      memberEventIds: [eventIdOf(ACCOUNT, firstOfGroup), eventIdOf(ACCOUNT, secondOfGroup)].toSorted()
    })
    expect(contextOf(bench, THREAD_UNIT)).toEqual({
      unread: "direct_message",
      memberEventIds: [eventIdOf(ACCOUNT, open), eventIdOf(ACCOUNT, aside)].toSorted()
    })
  })

  test("names the identity of a writer whose version names a person of its source, and none for any other actor", () => {
    const bench = openBench()
    const actors: [objectId: string, actorRef: string | null][] = [
      ["m1", personRef("slack", "U1")],
      ["m2", "slack:bot:B1"],
      ["m3", null],
      ["m4", personRef("linear", "U1")],
      ["m5", personRef("slack", "")]
    ]
    append(
      bench,
      actors.map(([objectId, actorRef], index) => message(objectId, { createdAt: at(index), authorName: null }, { actorRef }))
    )

    const lines = read(bench, WINDOW_UNIT).lines
    const known = identityIdOf(ACCOUNT, "slack", personRef("slack", "U1"))

    expect(lines.map((line) => [line.objectId, line.authorIdentityId, line.by])).toEqual([
      ["m1", known, "Someone"],
      ["m2", null, "Someone"],
      ["m3", null, "Someone"],
      ["m4", null, "Someone"],
      ["m5", null, "Someone"]
    ])
    expect(readIdentity(bench.db, known)?.externalId).toBe(personRef("slack", "U1"))
  })

  test("gives a version edited later at the edit's time, with the edit's words", () => {
    const bench = openBench()
    append(bench, [message("m1", { text: "Monday works." })])
    const edit = message("m1", { text: "Tuesday works better." }, { occurredAt: at(7), sourceVersion: "edited" })
    append(bench, [edit])

    const context = read(bench, WINDOW_UNIT)

    expect(context.lines).toEqual([writtenLine(bench, 1, edit, "Tuesday works better.", "Maya Okafor")])
    expect(context.lines.map((line) => line.at)).toEqual([at(7)])
    expect(context.memberEventIds).toEqual([eventIdOf(ACCOUNT, edit)])
  })

  test("gives a unit with no live member as gone, with no version", () => {
    const bench = openBench()
    const only = message("m1")
    append(bench, [only])
    append(bench, [removal("tombstone", only, at(3))])

    expect(contextOf(bench, WINDOW_UNIT)).toEqual({ unread: "gone", memberEventIds: [] })
    expect(contextOf(bench, { ...THREAD_UNIT, unitKey: "thread:never-seen" })).toEqual({ unread: "gone", memberEventIds: [] })
  })

  test("leaves an issue's and a pull request's own record unread, with its version named", () => {
    const bench = openBench()
    const item = issue("issue-1")
    const pull = numberFourteen("pull_request", 0)
    append(bench, [item, pull])

    expect(contextOf(bench, { ...COMMENT_UNIT, unitKey: "object:issue-1" })).toEqual({
      unread: "not_read",
      memberEventIds: [eventIdOf(ACCOUNT, item)]
    })
    expect(contextOf(bench, { accountId: ACCOUNT, source: "github", unitKey: `object:${NUMBER_FOURTEEN}` })).toEqual({
      unread: "not_read",
      memberEventIds: [eventIdOf(ACCOUNT, pull)]
    })
  })

  test("gives the second stretch of a meeting of ten lines its last two as [1] and [2], and the eight said before it numbered 0", () => {
    const bench = openBench()
    append(bench, linesFrom(0, 10).toReversed())
    const [ninth, tenth] = [line(8), line(9)]

    expect(read(bench, stretch(1))).toEqual({
      unit: stretch(1),
      kind: "meeting",
      title: "Launch review, 2026-10-10",
      memberEventIds: [eventIdOf(ACCOUNT, ninth), eventIdOf(ACCOUNT, tenth)].toSorted(),
      lines: [spokenLine(bench, 1, ninth, "This is line 8.", "You"), spokenLine(bench, 2, tenth, "This is line 9.", "Them")],
      before: linesFrom(0, 8).map((event, seq) => spokenLine(bench, 0, event, `This is line ${seq}.`, speakerOf(seq))),
      people: [],
      items: [],
      facts: [],
      sent: objectsOf("meeting", ...[...linesFrom(8, 10), ...linesFrom(0, 8)].map((event) => event.objectId))
    })
  })

  test("gives the lines said before a stretch in their meeting's order, whatever order they were stored, timed or named in", () => {
    const bench = openBench()
    // Line 8 was written down after the rest of its stretch, and "meeting-1:10" sorts before "meeting-1:8".
    append(bench, [...linesFrom(9, 18).toReversed(), line(8, { createdAt: at(3) }), ...linesFrom(0, 8)])

    const context = read(bench, stretch(2))

    expect(context.before.map((spoken) => spoken.text)).toEqual(Array.from({ length: 8 }, (_, index) => `This is line ${index + 8}.`))
    expect(context.lines.map((spoken) => spoken.text)).toEqual(["This is line 16.", "This is line 17."])
  })

  test("gives the first stretch of a meeting nothing said before it", () => {
    const bench = openBench()
    append(bench, linesFrom(0, 10))

    const context = read(bench, stretch(0))

    expect(context.lines.map((spoken) => [spoken.n, spoken.text])).toEqual(
      Array.from({ length: 8 }, (_, seq) => [seq + 1, `This is line ${seq}.`])
    )
    expect(context.before).toEqual([])
    expect(context.sent).toEqual(objectsOf("meeting", ...linesFrom(0, 8).map((event) => event.objectId)))
  })

  test("gives a stretch whose earlier stretch was erased nothing said before it, and sends nothing of it", () => {
    const bench = openBench()
    append(bench, linesFrom(0, 10))
    append(
      bench,
      linesFrom(0, 8).map((event) => removal("tombstone", event, at(5)))
    )

    const context = read(bench, stretch(1))

    expect(context.lines.map((spoken) => spoken.text)).toEqual(["This is line 8.", "This is line 9."])
    expect(context.before).toEqual([])
    expect(context.sent).toEqual(objectsOf("meeting", ...linesFrom(8, 10).map((event) => event.objectId)))
    expect(contextOf(bench, stretch(0))).toEqual({ unread: "gone", memberEventIds: [] })
  })

  test("sends nothing of an earlier stretch that holds a direct message, and still reads the stretch after it", () => {
    const bench = openBench()
    append(bench, [line(7, {}, { visibility: "dm" }), ...linesFrom(0, 7), ...linesFrom(8, 10)])

    const context = read(bench, stretch(1))

    expect(contextOf(bench, stretch(0))).toMatchObject({ unread: "direct_message" })
    expect(context.lines.map((spoken) => spoken.text)).toEqual(["This is line 8.", "This is line 9."])
    expect(context.before).toEqual([])
    expect(JSON.stringify(context)).not.toMatch(/line [0-7]\./)
  })

  test("reads a stretch whose lines and the lines said before it hold 16,000 characters together, and leaves one of 16,001 unread", () => {
    const benchWith = (last: number) => {
      const bench = openBench()
      // The first line ends in a character beyond the basic plane, which takes two UTF-16 units.
      const said = [
        line(0, { text: `${"a".repeat(9_998)}\u{1D11E}` }),
        ...Array.from({ length: 7 }, (_, index) => line(index + 1, { text: "b".repeat(500) }))
      ]
      const stretchLines = [line(8, { text: "c".repeat(2_000) }), line(9, { text: "d".repeat(last) })]
      append(bench, [...said, ...stretchLines])
      return { bench, eventIds: stretchLines.map((event) => eventIdOf(ACCOUNT, event)).toSorted() }
    }
    const atTheLimit = benchWith(500)
    const pastIt = benchWith(501)

    const read16000 = read(atTheLimit.bench, stretch(1))
    expect([read16000.before, read16000.lines].map((spoken) => spoken.reduce((chars, { text }) => chars + text.length, 0))).toEqual([
      13_500, 2_500
    ])
    expect(contextOf(pastIt.bench, stretch(1))).toEqual({ unread: "too_long", memberEventIds: pastIt.eventIds })
  })

  test("says 'You' for a line the microphone heard and 'Them' for one of system audio, before the stretch and in it", () => {
    const bench = openBench()
    append(bench, [
      line(0, { channel: "system" }),
      line(1, { channel: "microphone" }),
      line(8, { channel: "system" }),
      line(9, { channel: "microphone" })
    ])

    const context = read(bench, stretch(1))

    expect([...context.before, ...context.lines].map((spoken) => [spoken.n, spoken.by, spoken.authorIdentityId, spoken.spoken])).toEqual([
      [0, "Them", null, true],
      [0, "You", null, true],
      [1, "Them", null, true],
      [2, "You", null, true]
    ])
  })

  test("dates a meeting's lines by the day their times fall on in the clock's time zone: 15:30 in UTC is the next day in Tokyo", () => {
    const earlierTime = "2026-10-10T14:30:00.000Z"
    const laterTime = "2026-10-10T15:30:00.000Z"
    const daysIn = (zone: string) => {
      const bench = openBench(new FakeClock(START, zone))
      append(bench, [line(0, { createdAt: earlierTime }), line(8, { createdAt: laterTime })])
      const context = read(bench, stretch(1))
      return [...context.before, ...context.lines].map((spoken) => [spoken.at, spoken.day])
    }

    expect(daysIn("Asia/Tokyo")).toEqual([
      [earlierTime, "2026-10-10"],
      [laterTime, "2026-10-11"]
    ])
    expect(daysIn("UTC")).toEqual([
      [earlierTime, "2026-10-10"],
      [laterTime, "2026-10-10"]
    ])
  })
})

describe("paragraphsOf", () => {
  test("splits at lines that hold nothing but spaces, trims each paragraph and leaves out the empty ones", () => {
    const text = "\r\n  First line,\r\nsecond line.\r\n\r\n \n Second.  \n\n\n"

    expect(paragraphsOf(text)).toEqual([
      { offset: 4, text: "First line,\r\nsecond line." },
      { offset: 36, text: "Second." }
    ])
    expect(paragraphsOf(" \n\t\n")).toEqual([])
    expect(paragraphsOf("")).toEqual([])
  })
})
