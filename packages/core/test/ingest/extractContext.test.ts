import { describe, expect, test } from "vitest"
import { paragraphsOf as paragraphsTheEvaluationNumbers } from "../../src/bench"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import { eventIdOf } from "../../src/ingest/append"
import { extractContext, paragraphsOf, type ExtractContext, type ExtractLine } from "../../src/ingest/extractContext"
import { bringFactsUpToDate } from "../../src/ingest/facts"
import { entityIdOf, identityIdOf, principalIdOf } from "../../src/ledger/ids"
import { mergePeople, mergesInForce, undoMerge } from "../../src/ledger/merges"
import { subjectTimeline } from "../../src/ledger/timeline"
import { setAccountStatus } from "../../src/store/accounts"
import { resolveName } from "../../src/store/aliases"
import type { UnitRef } from "../../src/store/chunks"
import type { ObjectRef } from "../../src/store/events"
import { readIdentity } from "../../src/store/people"
import { FakeClock } from "../../src/testing/index"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  document,
  issue,
  line,
  message,
  numberFourteen,
  NUMBER_FOURTEEN,
  openBench,
  OTHER_ACCOUNT,
  person,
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

// The ids the made-up chat gives Maya Okafor and the made-up tracker Theo Brandt.
const MAYA = personRef("slack", "U-maya")
const THEO = personRef("linear", "u-theo")

/** Maya Okafor as the chat's own event has her, and Theo Brandt as the tracker's has him, neither with an address. */
const MAYA_IN_CHAT = person("U-maya", { displayName: "Maya Okafor", handle: "maya.o", email: null }, { source: "slack" })
const THEO_IN_TRACKER = person("u-theo", { displayName: "Theo Brandt", handle: "theo.b", email: null })

/** The tracker's issue numbered `n` in the bench's account. */
function ticketOf(n: number, accountId = ACCOUNT): ObjectRef {
  return { accountId, source: "linear", objectId: `issue-${n}` }
}

/** The tracker's issue ENG-`n`: Theo Brandt's, in review and due on 2026-11-21, each person and state with its id. */
function ticket(n: number, payload: Partial<PayloadOf<"issue">> = {}, occurredAt?: string): SourceEvent {
  const whole: Partial<PayloadOf<"issue">> = {
    key: `ENG-${n}`,
    fields: { status: "In Review", assignee: "Theo Brandt", dueDate: "2026-11-21" },
    refs: { assignee: [THEO], status: "s-review" },
    statusCategory: "started",
    ...payload
  }
  return issue(`issue-${n}`, whole, occurredAt === undefined ? {} : { occurredAt })
}

/** The person an identity of a source in an account was made for, which it stays with unless it is joined to another. */
function ownPerson(ref: string, source: string, accountId = ACCOUNT): string {
  return principalIdOf(identityIdOf(accountId, source, ref))
}

/**
 * What a unit gives the extraction model once each item it tells of is brought up to date from the bench's own log, as a core
 * hands it the seam, and the subjects the seam was asked for, in order.
 */
function readUpToDate(bench: Bench, unit: UnitRef): { context: ExtractContext; broughtUpToDate: string[] } {
  const broughtUpToDate: string[] = []
  const bringUpToDate = (subjectId: string) => {
    broughtUpToDate.push(subjectId)
    bringFactsUpToDate(bench, subjectId)
  }
  const context = extractContext({ db: bench.db, timeZone: bench.clock.timeZone(), bringUpToDate }, unit)
  if ("unread" in context) throw new Error(`the unit was left unread as ${context.unread}`)
  return { context, broughtUpToDate }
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
    expect(contextOf(pastIt.bench, THREAD_UNIT)).toEqual({ unread: "too_long", memberEventIds: pastIt.eventIds, chars: 16_001 })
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
      decisions: null,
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
      decisions: null,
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
    expect(contextOf(pastIt.bench, stretch(1))).toEqual({ unread: "too_long", memberEventIds: pastIt.eventIds, chars: 16_001 })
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

describe("the people, items and open facts a unit tells of", () => {
  test("tells of the writers, the items the lines name with their open facts and those facts' owners, and sends each one's objects", () => {
    const bench = openBench()
    append(bench, [MAYA_IN_CHAT, THEO_IN_TRACKER, ticket(101, { title: "Migrate billing to the new ledger service" })])
    append(bench, [message("m1", { text: "Is ENG-101 still in review?" }, { actorRef: MAYA })])

    const { context } = readUpToDate(bench, WINDOW_UNIT)

    expect(context.people).toEqual([
      { id: "P1", principalId: ownPerson(MAYA, "slack"), name: "Maya Okafor", names: ["Maya Okafor", "Maya", "maya.o"] },
      { id: "P2", principalId: ownPerson(THEO, "linear"), name: "Theo Brandt", names: ["Theo Brandt", "Theo", "theo.b"] }
    ])
    expect(context.items).toEqual([
      {
        id: "S1",
        entityId: entityIdOf(ticketOf(101)),
        type: "issue",
        key: "ENG-101",
        title: "Migrate billing to the new ledger service",
        object: ticketOf(101)
      }
    ])
    expect(context.facts).toEqual([
      { id: "F1", item: "S1", predicate: "owner", text: "Theo Brandt", since: "2026-10-10" },
      { id: "F2", item: "S1", predicate: "status", text: "In Review", since: "2026-10-10" },
      { id: "F3", item: "S1", predicate: "due_date", text: "2026-11-21", since: "2026-10-10" }
    ])
    expect(context.sent).toEqual([
      ...objectsOf("slack", "m1"),
      ticketOf(101),
      { accountId: ACCOUNT, source: "slack", objectId: MAYA },
      { accountId: ACCOUNT, source: "linear", objectId: THEO }
    ])
  })

  test("tells of at most twelve items, each once, the first twelve the lines name", () => {
    const bench = openBench()
    append(
      bench,
      Array.from({ length: 13 }, (_, index) => ticket(index + 1))
    )
    const named = [13, 2, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    append(bench, [
      message("m1", { text: "ENG-13 waits on ENG-2." }),
      message("m2", {
        parentId: "m1",
        createdAt: at(1),
        text: `ENG-13, ENG-1, ${named
          .slice(3)
          .map((n) => `ENG-${n}`)
          .join(", ")} and then ENG-12.`
      })
    ])
    append(bench, [message("m3", { parentId: "m1", createdAt: at(2), text: "ENG-2 again." })])

    const { context } = readUpToDate(bench, THREAD_UNIT)

    expect(context.items.map((item) => [item.id, item.key])).toEqual(named.map((n, index) => [`S${index + 1}`, `ENG-${n}`]))
  })

  test("tells of at most twenty-four open facts, item by item and in each the owner, the status and the due date", () => {
    const bench = openBench()
    // Eight items hold three open facts each, and the ninth one more: twenty-five.
    append(bench, [
      ...Array.from({ length: 8 }, (_, index) => ticket(index + 1)),
      ticket(9, { fields: { status: "Todo" }, refs: { status: "s-todo" } })
    ])
    append(bench, [message("m1", { text: "ENG-1 ENG-2 ENG-3 ENG-4 ENG-5 ENG-6 ENG-7 ENG-8 ENG-9" })])

    const { context } = readUpToDate(bench, WINDOW_UNIT)

    expect(context.items.map((item) => item.key)).toEqual(Array.from({ length: 9 }, (_, index) => `ENG-${index + 1}`))
    expect(subjectTimeline(bench.db, entityIdOf(ticketOf(9)))?.keys.map((key) => key.current.map((fact) => fact.text))).toEqual([["Todo"]])
    expect(context.facts.map((fact) => [fact.id, fact.item, fact.predicate])).toEqual(
      Array.from({ length: 24 }, (_, index) => [
        `F${index + 1}`,
        `S${Math.floor(index / 3) + 1}`,
        ["owner", "status", "due_date"][index % 3]
      ])
    )
  })

  test("tells of at most thirty people, the writers first, and sends the objects of an owner an open fact names who found no room", () => {
    const bench = openBench()
    const writers = Array.from({ length: 30 }, (_, index) => `U-${index + 1}`)
    append(bench, [
      THEO_IN_TRACKER,
      ticket(101),
      ...writers.map((id, index) => person(id, { displayName: `Writer${index + 1}`, handle: null, email: null }, { source: "slack" }))
    ])
    const lines = writers.map((id, index) =>
      message(
        `m${index + 1}`,
        { parentId: index === 0 ? null : "m1", createdAt: at(0, index), text: index === 0 ? "ENG-101 slips a week." : "Noted." },
        { actorRef: personRef("slack", id) }
      )
    )
    append(bench, lines)

    const { context } = readUpToDate(bench, THREAD_UNIT)

    expect(context.people.map((told) => [told.id, told.name])).toEqual(writers.map((_, index) => [`P${index + 1}`, `Writer${index + 1}`]))
    expect(context.facts[0]).toMatchObject({ predicate: "owner", text: "Theo Brandt" })
    expect(context.sent).toEqual([
      ...objectsOf("slack", ...lines.map((written) => written.objectId)),
      ticketOf(101),
      ...objectsOf("slack", ...writers.map((id) => personRef("slack", id))),
      { accountId: ACCOUNT, source: "linear", objectId: THEO }
    ])
  })

  test("tells of the items a meeting's stretch names in the order they were said, those said just before it first", () => {
    const bench = openBench()
    append(bench, [ticket(101), ticket(7)])
    append(bench, [...linesFrom(0, 7), line(7, { text: "ENG-7 is blocked." }), line(8, { text: "ENG-101 waits for ENG-7." })])

    const { context } = readUpToDate(bench, stretch(1))

    expect(context.items.map((item) => [item.id, item.key])).toEqual([
      ["S1", "ENG-7"],
      ["S2", "ENG-101"]
    ])
  })

  test("tells of no item for a key that names two, as #214 does in two repositories", () => {
    const bench = openBench()
    const numbered = (objectId: string, repository: string) =>
      issue(objectId, { key: "#214", title: "Retry the webhooks", containerId: repository }, { source: "github" })
    append(bench, [numbered("7001#214", "tallybrook/ledger-service"), numbered("7002#214", "tallybrook/web-app"), ticket(101)])
    append(bench, [message("m1", { text: "#214 lands after ENG-101." })])

    const { context } = readUpToDate(bench, WINDOW_UNIT)

    expect(resolveName(bench.db, "#214")).toHaveLength(2)
    expect(context.items.map((item) => item.key)).toEqual(["ENG-101"])
    // No event of his own names Theo Brandt, so he is not told of; his identity's object is sent all the same.
    expect(context.people).toEqual([])
    expect(context.sent).toEqual([...objectsOf("slack", "m1"), ticketOf(101), { accountId: ACCOUNT, source: "linear", objectId: THEO }])
    expect(JSON.stringify(context)).not.toMatch(/Retry the webhooks|#214"/)
  })

  test("tells of no item for a project's name, though it is written as a key is", () => {
    const bench = openBench()
    append(bench, [document("project:atlas", { title: "Atlas-2" }, { source: "linear" })])
    append(bench, [message("m1", { text: "Atlas-2 ships on Friday." })])

    const { context } = readUpToDate(bench, WINDOW_UNIT)

    expect(resolveName(bench.db, "Atlas-2")).toMatchObject([{ kind: "entity", type: "project" }])
    expect([context.items, context.facts]).toEqual([[], []])
    expect(context.sent).toEqual(objectsOf("slack", "m1"))
  })

  test("tells of the item a comment was made on first, though no line names it, then of those its lines name", () => {
    const bench = openBench()
    append(bench, [ticket(101), ticket(7), comment("c1", { parentId: "issue-101", text: "ENG-7 has to go before ENG-101." })])

    const { context } = readUpToDate(bench, COMMENT_UNIT)

    expect(context.items.map((item) => [item.id, item.key, item.object])).toEqual([
      ["S1", "ENG-101", ticketOf(101)],
      ["S2", "ENG-7", ticketOf(7)]
    ])
    expect(context.facts.map((fact) => fact.item)).toEqual(["S1", "S1", "S1", "S2", "S2", "S2"])
  })

  test("tells of no item a comment was made on that is stored as absent, and sends no word of it", () => {
    const bench = openBench()
    const parent = ticket(101)
    append(bench, [THEO_IN_TRACKER, parent, comment("c1", { parentId: "issue-101" })])
    bringFactsUpToDate(bench, entityIdOf(ticketOf(101)))
    append(bench, [removal("absent", parent, at(5))])

    const { context, broughtUpToDate } = readUpToDate(bench, COMMENT_UNIT)

    expect([context.people, context.items, context.facts, broughtUpToDate]).toEqual([[], [], [], []])
    expect(context.sent).toEqual(objectsOf("linear", "c1"))
    expect(JSON.stringify(context)).not.toMatch(/ENG-101|signing keys|Theo|Review|2026-11-21/)
  })

  test("tells of no item whose absence is stored before its facts are read again, and of none of the facts it held", () => {
    const bench = openBench()
    const item = ticket(101)
    append(bench, [THEO_IN_TRACKER, item])
    bringFactsUpToDate(bench, entityIdOf(ticketOf(101)))
    append(bench, [removal("absent", item, at(5))])
    append(bench, [message("m1", { text: "ENG-101 is done." })])

    const { context, broughtUpToDate } = readUpToDate(bench, WINDOW_UNIT)

    // No job has read the item again since its absence: the timeline still believes what it held.
    expect(subjectTimeline(bench.db, entityIdOf(ticketOf(101)))?.keys).toHaveLength(3)
    expect([context.people, context.items, context.facts, broughtUpToDate]).toEqual([[], [], [], []])
    expect(context.sent).toEqual(objectsOf("slack", "m1"))
  })

  test("brings an item up to date before its facts are read: a status stored a moment ago is the one told", () => {
    const bench = openBench()
    append(bench, [ticket(101)])
    bringFactsUpToDate(bench, entityIdOf(ticketOf(101)))
    const done = {
      fields: { status: "Done", assignee: "Theo Brandt", dueDate: "2026-11-21" },
      refs: { assignee: [THEO], status: "s-done" }
    }
    append(bench, [ticket(101, done, at(30))])
    append(bench, [message("m1", { text: "ENG-101 is done." })])
    const statusOf = (context: ExtractContext) => context.facts.filter((fact) => fact.predicate === "status").map((fact) => fact.text)

    // With nothing brought up to date, the facts are those read before the new version.
    expect(statusOf(read(bench, WINDOW_UNIT))).toEqual(["In Review"])
    expect(statusOf(readUpToDate(bench, WINDOW_UNIT).context)).toEqual(["Done"])
  })

  test("tells of no item and no fact for a key a line names of an item out of sight, which the key still names", () => {
    const bench = openBench()
    const item = ticket(101)
    append(bench, [THEO_IN_TRACKER, item])
    append(bench, [removal("absent", item, at(5))])
    bringFactsUpToDate(bench, entityIdOf(ticketOf(101)))
    append(bench, [message("m1", { text: "Is ENG-101 back?" })])

    const { context } = readUpToDate(bench, WINDOW_UNIT)

    expect(resolveName(bench.db, "ENG-101")).toEqual([{ kind: "entity", entityId: entityIdOf(ticketOf(101)), type: "issue" }])
    expect([context.people, context.items, context.facts]).toEqual([[], [], []])
    expect(context.sent).toEqual(objectsOf("slack", "m1"))
  })

  test("brings each item up to date once, however often and however it is named, and reads its facts after", () => {
    const bench = openBench()
    append(bench, [ticket(1), ticket(2)])
    append(bench, [
      message("m1", { text: "ENG-2 before ENG-1." }),
      message("m2", { parentId: "m1", createdAt: at(1), text: "eng-1 and Eng-2, then ENG-404." })
    ])

    const { context, broughtUpToDate } = readUpToDate(bench, THREAD_UNIT)

    expect(broughtUpToDate).toEqual([entityIdOf(ticketOf(2)), entityIdOf(ticketOf(1))])
    // No job read either item: what is told was read once each was brought up to date.
    expect(context.facts.map((fact) => [fact.item, fact.text])).toEqual([
      ["S1", "Theo Brandt"],
      ["S1", "In Review"],
      ["S1", "2026-11-21"],
      ["S2", "Theo Brandt"],
      ["S2", "In Review"],
      ["S2", "2026-11-21"]
    ])
  })

  test("neither tells of nor sends an item of an account on its way out, nor its owner", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [THEO_IN_TRACKER, ticket(101)], { accountId: OTHER_ACCOUNT })
    append(bench, [message("m1", { text: "ENG-101 slips a week." })])
    const before = readUpToDate(bench, WINDOW_UNIT).context

    setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")

    const { context, broughtUpToDate } = readUpToDate(bench, WINDOW_UNIT)
    expect([before.items.map((item) => item.key), before.people.map((told) => told.name)]).toEqual([["ENG-101"], ["Theo Brandt"]])
    expect([context.people, context.items, context.facts, broughtUpToDate]).toEqual([[], [], [], []])
    expect(context.sent).toEqual(objectsOf("slack", "m1"))
  })

  test("sends the objects of each identity a person has in an account in use, and tells their names", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [person("U-maya", { displayName: "Maya Okafor", handle: "maya.o", email: "maya@example.test" }, { source: "slack" })])
    // The same address joins the tracker's identity, seen later, to the person the chat's was made for.
    const tracked = person("u-maya", { displayName: "Maya Okafor", handle: "mokafor", email: "maya@example.test", createdAt: at(5) })
    append(bench, [tracked], { accountId: OTHER_ACCOUNT })
    append(bench, [message("m1", { text: "I'll take the rotation." }, { actorRef: MAYA })])
    const tracker = { accountId: OTHER_ACCOUNT, source: "linear", objectId: personRef("linear", "u-maya") }
    const both = readUpToDate(bench, WINDOW_UNIT).context

    setAccountStatus(bench.db, OTHER_ACCOUNT, "disconnected")

    const { context } = readUpToDate(bench, WINDOW_UNIT)
    expect(both.people).toEqual([
      { id: "P1", principalId: ownPerson(MAYA, "slack"), name: "Maya Okafor", names: ["Maya Okafor", "Maya", "maya.o", "mokafor"] }
    ])
    expect(both.sent).toEqual([...objectsOf("slack", "m1"), { accountId: ACCOUNT, source: "slack", objectId: MAYA }, tracker])
    expect(context.people.map((told) => told.names)).toEqual([["Maya Okafor", "Maya", "maya.o"]])
    expect(context.sent).toEqual([...objectsOf("slack", "m1"), { accountId: ACCOUNT, source: "slack", objectId: MAYA }])
  })

  test("sends no object of an identity whose person its source deleted, whose names went with it", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [person("U-maya", { displayName: "Maya Okafor", handle: "maya.o", email: "maya@example.test" }, { source: "slack" })])
    const tracked = person("u-maya", { displayName: "Maya Okafor", handle: "mokafor", email: "maya@example.test", createdAt: at(5) })
    append(bench, [tracked], { accountId: OTHER_ACCOUNT })
    append(bench, [message("m1", { text: "I'll take the rotation." }, { actorRef: MAYA })])

    append(bench, [removal("tombstone", tracked, at(6))], { accountId: OTHER_ACCOUNT })

    const { context } = readUpToDate(bench, WINDOW_UNIT)
    expect(context.people.map((told) => told.names)).toEqual([["Maya Okafor", "Maya", "maya.o"]])
    expect(context.sent).toEqual([...objectsOf("slack", "m1"), { accountId: ACCOUNT, source: "slack", objectId: MAYA }])
  })

  test("tells of two people the user merged as one, with both accounts' names, and as two again once the merge is undone", () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [MAYA_IN_CHAT, message("m1", { text: "ENG-101 is mine now." }, { actorRef: MAYA })])
    const mo = personRef("linear", "u-mo")
    // The tracker sees her later, so the chat's name stays the one she is called by once the two are one.
    const later = { createdAt: at(5) }
    const owned = { fields: { status: "In Review", assignee: "Mo Okafor" }, refs: { assignee: [mo], status: "s-review" }, ...later }
    append(bench, [person("u-mo", { displayName: "Mo Okafor", handle: "mokafor", email: null, ...later }), ticket(101, owned)], {
      accountId: OTHER_ACCOUNT
    })
    const told = () => readUpToDate(bench, WINDOW_UNIT).context.people.map(({ id, name, names }) => [id, name, names])
    const apart = told()

    mergePeople(bench.db, ownPerson(mo, "linear", OTHER_ACCOUNT), ownPerson(MAYA, "slack"), at(10))
    const merged = told()
    expect(undoMerge(bench.db, mergesInForce(bench.db)[0]?.seq ?? -1, at(20))).toBe("undone")

    expect(apart).toEqual([
      ["P1", "Maya Okafor", ["Maya Okafor", "Maya", "maya.o"]],
      ["P2", "Mo Okafor", ["Mo Okafor", "Mo", "mokafor"]]
    ])
    expect(merged).toEqual([["P1", "Maya Okafor", ["Maya Okafor", "Maya", "maya.o", "Mo Okafor", "Mo", "mokafor"]]])
    expect(told()).toEqual(apart)
  })

  test("gives the day an open fact holds from on the clock's calendar: 16:30 in UTC is the next day in Tokyo", () => {
    const daysIn = (zone: string) => {
      const bench = openBench(new FakeClock(START, zone))
      append(bench, [ticket(101, { createdAt: "2026-10-09T16:30:00.000Z" }), message("m1", { text: "ENG-101?" })])
      return readUpToDate(bench, WINDOW_UNIT).context.facts.map((fact) => fact.since)
    }

    expect(daysIn("Asia/Tokyo")).toEqual(["2026-10-10", "2026-10-10", "2026-10-10"])
    expect(daysIn("UTC")).toEqual(["2026-10-09", "2026-10-09", "2026-10-09"])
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
