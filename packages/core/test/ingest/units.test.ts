import { describe, expect, test } from "vitest"
import { EVENT_KINDS, type PayloadOf, type Visibility } from "../../src/connectors/contract"
import {
  buildUnit,
  hasUnit,
  isMessageUnitKey,
  parentLabel,
  parseUnitKey,
  unitKeyOf,
  type Member,
  type ParentName,
  type UnitObject
} from "../../src/ingest/units"
import { KurokoError } from "../../src/platform/errors"
import { at, SECOND } from "./support"

type Version = Partial<Pick<Member, "eventSeq" | "occurredAt" | "visibility">>

function placed(object: Partial<UnitObject> & Pick<UnitObject, "kind" | "objectId">): UnitObject {
  return { parentId: null, containerId: null, createdAt: null, hasReplies: false, seq: null, ...object }
}

function chatMessage(objectId: string, fields: Partial<UnitObject> = {}): UnitObject {
  return placed({ kind: "message", objectId, containerId: "C-launch", createdAt: at(0), ...fields })
}

function version(objectId: string, occurredAt: string, rest: Version) {
  const visibility: Visibility = "public"
  return { objectId, eventId: `event-of-${objectId}`, eventSeq: 1, occurredAt, visibility, ...rest }
}

function said(objectId: string, payload: Partial<PayloadOf<"message">> = {}, rest: Version = {}): Member {
  const whole: PayloadOf<"message"> = {
    url: `https://chat.example.test/launch/${objectId}`,
    createdAt: at(0),
    authorName: "Maya Okafor",
    containerId: "C-launch",
    containerName: "launch",
    parentId: null,
    text: "The rollout starts on Monday.",
    ...payload
  }
  return { ...version(objectId, whole.createdAt, rest), kind: "message", payload: whole }
}

function tracked(kind: "issue" | "pull_request", objectId: string, payload: Partial<PayloadOf<"issue">> = {}, rest: Version = {}): Member {
  const whole: PayloadOf<"issue"> = {
    url: `https://tracker.example.test/${objectId}`,
    createdAt: at(0),
    authorName: "Theo Brandt",
    key: "ENG-142",
    title: "Rotate the signing keys",
    text: "The keys expire at the end of the quarter.",
    containerId: "team-platform",
    fields: {},
    changes: [],
    ...payload
  }
  return { ...version(objectId, whole.createdAt, rest), kind, payload: whole }
}

function remarked(objectId: string, payload: Partial<PayloadOf<"comment">> = {}, rest: Version = {}): Member {
  const whole: PayloadOf<"comment"> = {
    url: null,
    createdAt: at(0),
    authorName: "Priya Raman",
    parentId: "issue-1",
    text: "The staging keys are done.",
    ...payload
  }
  return { ...version(objectId, whole.createdAt, rest), kind: "comment", payload: whole }
}

function written(objectId: string, payload: Partial<PayloadOf<"document">> = {}, rest: Version = {}): Member {
  const whole: PayloadOf<"document"> = {
    url: `https://docs.example.test/${objectId}`,
    createdAt: at(0),
    authorName: null,
    title: "Launch plan",
    text: "# Goals\n\nWe launch in two steps.",
    containerId: null,
    ...payload
  }
  return { ...version(objectId, whole.createdAt, rest), kind: "document", payload: whole }
}

function spoken(seq: number, payload: Partial<PayloadOf<"transcript_segment">> = {}, rest: Version = {}): Member {
  const whole: PayloadOf<"transcript_segment"> = {
    url: null,
    createdAt: at(0, seq * 5),
    authorName: null,
    meetingId: "meeting-1",
    meetingTitle: "Launch review",
    seq,
    channel: "system",
    startMs: seq * 5 * SECOND,
    endMs: seq * 5 * SECOND + 4 * SECOND,
    text: `This is line ${seq}.`,
    ...payload
  }
  return { ...version(`meeting-1:${seq}`, whole.createdAt, rest), kind: "transcript_segment", payload: whole }
}

describe("unitKeyOf", () => {
  test("a message with no parent and no replies belongs to the fifteen-minute window of its channel it was written in", () => {
    expect(unitKeyOf(chatMessage("m1", { createdAt: "2026-10-10T09:00:00.000Z" }))).toBe("window:C-launch:2026-10-10T09:00:00.000Z")
    expect(unitKeyOf(chatMessage("m1", { createdAt: "2026-10-10T09:14:59.999Z" }))).toBe("window:C-launch:2026-10-10T09:00:00.000Z")
    expect(unitKeyOf(chatMessage("m1", { createdAt: "2026-10-10T09:15:00.000Z" }))).toBe("window:C-launch:2026-10-10T09:15:00.000Z")
    expect(unitKeyOf(chatMessage("m1", { createdAt: "2026-10-10T23:59:59.999Z" }))).toBe("window:C-launch:2026-10-10T23:45:00.000Z")
    expect(unitKeyOf(chatMessage("m1", { containerId: "C-random" }))).toBe(`window:C-random:${at(0)}`)
  })

  test("a reply belongs to the thread of the message it names as its parent", () => {
    expect(unitKeyOf(chatMessage("m2", { parentId: "m1" }))).toBe("thread:m1")
    expect(unitKeyOf(chatMessage("m2", { parentId: "m1", hasReplies: true }))).toBe("thread:m1")
  })

  test("a message that others name as their parent is the root of its own thread", () => {
    expect(unitKeyOf(chatMessage("m1", { hasReplies: true }))).toBe("thread:m1")
  })

  test("an issue, a pull request and a comment are each a unit of their own", () => {
    expect(unitKeyOf(placed({ kind: "issue", objectId: "issue-1" }))).toBe("object:issue-1")
    expect(unitKeyOf(placed({ kind: "pull_request", objectId: "pr-7" }))).toBe("object:pr-7")
    expect(unitKeyOf(placed({ kind: "comment", objectId: "c1", parentId: "issue-1" }))).toBe("object:c1")
  })

  test("a document is one unit", () => {
    expect(unitKeyOf(placed({ kind: "document", objectId: "doc-1" }))).toBe("doc:doc-1")
  })

  test("a transcript line belongs to the window of eight consecutive lines of its meeting that holds its number", () => {
    const window = (seq: number) =>
      unitKeyOf(placed({ kind: "transcript_segment", objectId: `line-${seq}`, containerId: "meeting-1", seq }))

    expect([0, 7, 8, 15, 16, 807].map(window)).toEqual([
      "meeting:meeting-1:0",
      "meeting:meeting-1:0",
      "meeting:meeting-1:1",
      "meeting:meeting-1:1",
      "meeting:meeting-1:2",
      "meeting:meeting-1:100"
    ])
  })

  test("a time that is no real instant still gets a window, so one bad item cannot fail its whole batch", () => {
    expect(unitKeyOf(chatMessage("m1", { createdAt: "2026-13-45T25:61:61.000Z" }))).toBe("window:C-launch:2026-13-45T25:60:00.000Z")
  })

  test("refuses an object that lacks what its kind is placed by, and a kind it does not know", () => {
    expect(() => unitKeyOf(chatMessage("m1", { containerId: null }))).toThrow("a live message has no container")
    expect(() => unitKeyOf(chatMessage("m1", { createdAt: null }))).toThrow("a live message has no creation time")
    expect(() => unitKeyOf(placed({ kind: "transcript_segment", objectId: "line-1", containerId: "meeting-1" }))).toThrow(
      "a live transcript_segment has no sequence number"
    )
    expect(() => unitKeyOf(placed({ kind: "calendar_event", objectId: "e1" }))).toThrow(KurokoError)
  })

  test("refuses a person, which belongs to no unit: a caller that can meet any kind asks hasUnit first", () => {
    const person = placed({ kind: "person", objectId: "linear:user:u-maya", createdAt: at(0) })

    expect(() => unitKeyOf(person)).toThrow(KurokoError)
    expect(() => unitKeyOf(person)).toThrow("an object of kind person belongs to no unit")
  })
})

describe("hasUnit", () => {
  test("is true for the six kinds that are cut into chunks, each of which unitKeyOf has a key for, and false for a person", () => {
    const keyOf = (kind: string) => unitKeyOf(placed({ kind, objectId: "o1", containerId: "C-launch", createdAt: at(0), seq: 3 }))

    expect(EVENT_KINDS.map((kind) => [kind, hasUnit(kind)])).toEqual([
      ["message", true],
      ["issue", true],
      ["pull_request", true],
      ["comment", true],
      ["document", true],
      ["transcript_segment", true],
      ["person", false]
    ])
    expect(EVENT_KINDS.filter(hasUnit).map(keyOf)).toEqual([
      `window:C-launch:${at(0)}`,
      "object:o1",
      "object:o1",
      "object:o1",
      "doc:o1",
      "meeting:C-launch:0"
    ])
  })

  // Only a person is known to have no unit. An object of an unknown kind is not passed over in silence: unitKeyOf refuses it.
  test("is true for a kind it does not know, so that an object of that kind still reaches unitKeyOf", () => {
    expect(hasUnit("calendar_event")).toBe(true)
  })
})

describe("isMessageUnitKey", () => {
  test("is true for the units messages are in, and for no other", () => {
    const keys = ["thread:m1", `window:C-launch:${at(0)}`, "object:issue-1", "doc:doc-1", "meeting:meeting-1:0", "object:thread:m1"]

    expect(keys.map(isMessageUnitKey)).toEqual([true, true, false, false, false, false])
  })
})

describe("parseUnitKey", () => {
  test("reads each form of key back into what it selects", () => {
    expect(parseUnitKey("thread:m1")).toEqual({ type: "thread", rootId: "m1" })
    expect(parseUnitKey("object:issue-1")).toEqual({ type: "object", objectId: "issue-1" })
    expect(parseUnitKey("doc:doc-1")).toEqual({ type: "doc", objectId: "doc-1" })
    expect(parseUnitKey("window:C-launch:2026-10-10T09:15:00.000Z")).toEqual({
      type: "window",
      containerId: "C-launch",
      from: "2026-10-10T09:15:00.000Z",
      before: "2026-10-10T09:30:00.000Z"
    })
    expect(parseUnitKey("meeting:meeting-1:3")).toEqual({ type: "meeting", meetingId: "meeting-1", fromSeq: 24, beforeSeq: 32 })
  })

  test("a window that ends the day runs into the next one", () => {
    expect(parseUnitKey("window:C-launch:2026-12-31T23:45:00.000Z")).toMatchObject({ before: "2027-01-01T00:00:00.000Z" })
  })

  test("reads back the key of an object whose ids hold colons and line breaks", () => {
    const awkward = "repo:acme/rocket:issue\n7"

    expect(parseUnitKey(unitKeyOf(chatMessage(awkward, { hasReplies: true })))).toEqual({ type: "thread", rootId: awkward })
    expect(parseUnitKey(unitKeyOf(chatMessage("m1", { containerId: awkward })))).toMatchObject({ type: "window", containerId: awkward })
    expect(parseUnitKey(unitKeyOf(placed({ kind: "document", objectId: awkward })))).toEqual({ type: "doc", objectId: awkward })
    expect(parseUnitKey(unitKeyOf(placed({ kind: "transcript_segment", objectId: "l", containerId: awkward, seq: 9 })))).toEqual({
      type: "meeting",
      meetingId: awkward,
      fromSeq: 8,
      beforeSeq: 16
    })
  })

  test.each([
    "",
    "thread:",
    "note:n1",
    "window:C-launch",
    "window:C-launch:yesterday",
    "window:C:2026-13-45T25:60:00.000Z",
    "meeting:meeting-1:x"
  ])("refuses %j without repeating it", (key) => {
    expect(() => parseUnitKey(key)).toThrow(KurokoError)
    expect(() => parseUnitKey(key)).toThrow("a unit key has none of the known forms")
  })
})

describe("buildUnit for messages", () => {
  test("a thread is titled by its channel and the start of its root, and holds its messages in the order they were written", () => {
    const unit = buildUnit({
      key: "thread:m1",
      source: "slack",
      members: [
        said("m3", { parentId: "m1", createdAt: at(9), authorName: "Theo Brandt", text: "Tuesday works better." }, { eventSeq: 7 }),
        said("m1", { text: "When does the rollout start?" }, { eventSeq: 2 }),
        said("m2", { parentId: "m1", createdAt: at(4), authorName: null, text: "On Monday." }, { eventSeq: 5 })
      ]
    })

    expect(unit).toEqual({
      key: "thread:m1",
      kind: "thread",
      source: "slack",
      title: "#launch: When does the rollout start?",
      url: "https://chat.example.test/launch/m1",
      visibility: "public",
      ts: at(9),
      parts: [
        { objectId: "m1", eventSeq: 2, text: "Maya Okafor (2026-10-10 09:00): When does the rollout start?" },
        { objectId: "m2", eventSeq: 5, text: "Someone (2026-10-10 09:04): On Monday." },
        { objectId: "m3", eventSeq: 7, text: "Theo Brandt (2026-10-10 09:09): Tuesday works better." }
      ],
      titleObjectId: "m1"
    })
  })

  test("a thread's title takes the first 80 characters of the root on one line, and never half a character", () => {
    const long = `Before the launch\nwe still need to:   ${"check the keys and ".repeat(6)}`
    const emoji = `${"x".repeat(79)}🚀 after`

    expect(buildUnit({ key: "thread:m1", source: "slack", members: [said("m1", { text: long })] })?.title).toBe(
      "#launch: Before the launch we still need to: check the keys and check the keys and check"
    )
    expect(buildUnit({ key: "thread:m1", source: "slack", members: [said("m1", { text: emoji })] })?.title).toBe(
      `#launch: ${"x".repeat(79)}`
    )
  })

  test("a thread is titled by its root, the message its key names, even when a reply sorts before it", () => {
    const unit = buildUnit({
      key: "thread:m5",
      source: "slack",
      members: [said("m5", { text: "When does the rollout start?" }), said("m2", { parentId: "m5", text: "On Monday." })]
    })

    expect(unit).toMatchObject({ title: "#launch: When does the rollout start?", parts: [{ objectId: "m2" }, { objectId: "m5" }] })
  })

  test("a thread whose root is not there is titled by its oldest reply", () => {
    const unit = buildUnit({
      key: "thread:m1",
      source: "slack",
      members: [
        said("m3", { parentId: "m1", createdAt: at(9), text: "Later." }),
        said("m2", { parentId: "m1", createdAt: at(4), text: "Sooner." })
      ]
    })

    expect(unit).toMatchObject({ title: "#launch: Sooner.", parts: [{ objectId: "m2" }, { objectId: "m3" }] })
  })

  test("a window is titled by its channel and the time it starts, and holds its messages in the order they were written", () => {
    const unit = buildUnit({
      key: "window:C-launch:2026-10-10T09:15:00.000Z",
      source: "slack",
      members: [said("m2", { createdAt: at(21), text: "Second." }), said("m1", { createdAt: at(16), text: "First." })]
    })

    expect(unit).toMatchObject({
      kind: "window",
      title: "#launch, 2026-10-10 09:15",
      url: "https://chat.example.test/launch/m1",
      ts: at(21),
      parts: [
        { objectId: "m1", text: "Maya Okafor (2026-10-10 09:16): First." },
        { objectId: "m2", text: "Maya Okafor (2026-10-10 09:21): Second." }
      ]
    })
  })

  test("messages written at the same moment are ordered by their ids", () => {
    const unit = buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members: [said("m-b"), said("m-c"), said("m-a")] })

    expect(unit?.parts.map((part) => part.objectId)).toEqual(["m-a", "m-b", "m-c"])
  })

  test("names the channel as its newest message does, and by its id when no message knows a name", () => {
    const renamed = [said("m1", { containerName: "launch" }), said("m2", { createdAt: at(3), containerName: "launch-2026" })]
    const nameless = [said("m1", { containerName: null })]

    expect(buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members: renamed })?.title).toBe("#launch-2026, 2026-10-10 09:00")
    expect(buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members: nameless })?.title).toBe("#C-launch, 2026-10-10 09:00")
  })
})

describe("buildUnit for issues, pull requests and comments", () => {
  test("an issue is its title, its text, one line of its fields and its recorded history", () => {
    const unit = buildUnit({
      key: "object:issue-1",
      source: "linear",
      members: [
        tracked(
          "issue",
          "issue-1",
          {
            fields: { status: "In Progress", assignee: "Theo Brandt", dueDate: "2026-10-31", story_points: 3, blocked: false, cycle: null },
            changes: [
              { field: "status", from: "Todo", to: "In Progress", at: "2026-10-11T08:00:00.000Z", actorRef: "U-theo" },
              { field: "assignee", from: "Maya Okafor", to: "Theo Brandt", at: "2026-10-10T16:30:00.000Z", actorRef: null },
              { field: "dueDate", from: null, to: "2026-10-31", at: "2026-10-12T08:00:00.000Z", actorRef: null }
            ]
          },
          { eventSeq: 4, occurredAt: at(600), visibility: "private" }
        )
      ]
    })

    expect(unit).toEqual({
      key: "object:issue-1",
      kind: "issue",
      source: "linear",
      title: "ENG-142 Rotate the signing keys",
      url: "https://tracker.example.test/issue-1",
      visibility: "private",
      ts: at(600),
      parts: [
        {
          objectId: "issue-1",
          eventSeq: 4,
          text: [
            "Rotate the signing keys",
            "The keys expire at the end of the quarter.",
            "Status: In Progress · Assignee: Theo Brandt · Due date: 2026-10-31 · Story points: 3 · Blocked: no · Cycle: none",
            "History:",
            "2026-10-10: assignee Maya Okafor → Theo Brandt",
            "2026-10-11: status Todo → In Progress",
            "2026-10-12: due date none → 2026-10-31"
          ].join("\n")
        }
      ],
      titleObjectId: null
    })
  })

  test("leaves out what an issue does not have: text, fields, history", () => {
    const bare = tracked("pull_request", "pr-7", { key: "rocket#7", title: "Add the retry", text: "" })

    expect(buildUnit({ key: "object:pr-7", source: "github", members: [bare] })).toMatchObject({
      kind: "pull_request",
      title: "rocket#7 Add the retry",
      parts: [{ text: "Add the retry" }]
    })
  })

  test("an issue that carries the source's ids and categories reads as one that does not: none of them reaches its text", () => {
    const status = { field: "status", from: "Todo", to: "In Progress", at: "2026-10-11T08:00:00.000Z", actorRef: null }
    const owner = { field: "assignee", from: "Maya Okafor", to: "Theo Brandt", at: "2026-10-10T16:30:00.000Z", actorRef: null }
    const fields = { status: "In Progress", assignee: "Theo Brandt" }
    const plain = tracked("issue", "issue-1", { fields, changes: [status, owner] })
    const withIds = tracked("issue", "issue-1", {
      fields,
      refs: { assignee: ["linear:user:u-theo"], status: "state-started" },
      statusCategory: "started",
      changes: [
        { ...status, fromRef: "state-todo", toRef: "state-started", fromCategory: "todo", toCategory: "started" },
        { ...owner, fromRef: "linear:user:u-maya", toRef: "linear:user:u-theo" }
      ]
    })

    const unit = buildUnit({ key: "object:issue-1", source: "linear", members: [withIds] })

    expect(unit).toEqual(buildUnit({ key: "object:issue-1", source: "linear", members: [plain] }))
    expect(unit?.parts.map((part) => part.text)).toEqual([
      [
        "Rotate the signing keys",
        "The keys expire at the end of the quarter.",
        "Status: In Progress · Assignee: Theo Brandt",
        "History:",
        "2026-10-10: assignee Maya Okafor → Theo Brandt",
        "2026-10-11: status Todo → In Progress"
      ].join("\n")
    ])
  })

  test("a comment is a unit of its own, titled by the key and title of what it was made on", () => {
    const unit = buildUnit({
      key: "object:c1",
      source: "linear",
      members: [remarked("c1", { createdAt: at(30) })],
      parent: { key: "ENG-142", title: "Rotate the signing keys" }
    })

    expect(unit).toMatchObject({
      kind: "comment",
      title: "Comment on ENG-142 Rotate the signing keys",
      url: null,
      parts: [{ objectId: "c1", text: "Priya Raman (2026-10-10 09:30): The staging keys are done." }]
    })
  })

  test("a comment on a document is titled by the document's title, and one whose parent is unknown is just a comment", () => {
    const members = [remarked("c1")]

    expect(buildUnit({ key: "object:c1", source: "gdrive", members, parent: { key: null, title: "Launch plan" } })?.title).toBe(
      "Comment on Launch plan"
    )
    expect(buildUnit({ key: "object:c1", source: "gdrive", members })?.title).toBe("Comment")
    expect(buildUnit({ key: "object:c1", source: "gdrive", members, parent: { key: null, title: null } })?.title).toBe("Comment")
  })
})

describe("parentLabel", () => {
  test("is the key and the title, the title alone, or nothing", () => {
    expect(parentLabel({ key: "ENG-142", title: "Rotate the signing keys" })).toBe("ENG-142 Rotate the signing keys")
    expect(parentLabel({ key: null, title: "Launch plan" })).toBe("Launch plan")
    expect(parentLabel({ key: "ENG-142", title: null })).toBeNull()
    expect(parentLabel(undefined)).toBeNull()
  })
})

describe("buildUnit for documents and meetings", () => {
  test("a document is one part, its text as it stands, under its own title", () => {
    const unit = buildUnit({ key: "doc:doc-1", source: "gdrive", members: [written("doc-1", {}, { eventSeq: 3, visibility: "private" })] })

    expect(unit).toEqual({
      key: "doc:doc-1",
      kind: "document",
      source: "gdrive",
      title: "Launch plan",
      url: "https://docs.example.test/doc-1",
      visibility: "private",
      ts: at(0),
      parts: [{ objectId: "doc-1", eventSeq: 3, text: "# Goals\n\nWe launch in two steps." }],
      titleObjectId: null
    })
  })

  test("a document that has fields shows them on one line after its text, and nothing of what it carries beside them", () => {
    const project = written("project:p1", {
      text: "We launch in two steps.",
      fields: { status: "In Progress", lead: "Maya Okafor", targetDate: "2026-11-14" },
      refs: { status: "state-started" },
      statusCategory: "started"
    })

    expect(buildUnit({ key: "doc:project:p1", source: "linear", members: [project] })?.parts.map((part) => part.text)).toEqual([
      "We launch in two steps.\nStatus: In Progress · Lead: Maya Okafor · Target date: 2026-11-14"
    ])
  })

  test("a document with no fields reads as its text alone, to the letter, and one with fields and no text as their line alone", () => {
    const textOf = (payload: Partial<PayloadOf<"document">>) =>
      buildUnit({ key: "doc:doc-1", source: "gdrive", members: [written("doc-1", payload)] })?.parts.map((part) => part.text)

    expect(textOf({ text: "\n# Goals\n\nWe launch in two steps.\n" })).toEqual(["\n# Goals\n\nWe launch in two steps.\n"])
    expect(textOf({ text: "\n# Goals\n\nWe launch in two steps.\n", fields: {} })).toEqual(["\n# Goals\n\nWe launch in two steps.\n"])
    expect(textOf({ text: "" })).toEqual([""])
    expect(textOf({ text: "", fields: { status: "Planned", lead: null } })).toEqual(["Status: Planned · Lead: none"])
  })

  test("a meeting window holds its lines by number, each with its speaker and how far into the meeting it began", () => {
    const unit = buildUnit({
      key: "meeting:meeting-1:1",
      source: "meeting",
      members: [
        spoken(9, { channel: "system", startMs: 754_300, text: "Who owns the rollout?" }),
        spoken(8, { channel: "microphone", startMs: 65_000, text: "Let us start." }),
        spoken(10, { channel: "system", startMs: 3_725_999, text: "Theo does." })
      ]
    })

    expect(unit).toMatchObject({
      kind: "meeting",
      title: "Launch review, 2026-10-10",
      url: null,
      parts: [
        { objectId: "meeting-1:8", text: "You (1:05): Let us start." },
        { objectId: "meeting-1:9", text: "Them (12:34): Who owns the rollout?" },
        { objectId: "meeting-1:10", text: "Them (62:05): Theo does." }
      ]
    })
  })

  test("a meeting with no title is called Meeting", () => {
    const unit = buildUnit({ key: "meeting:meeting-1:0", source: "meeting", members: [spoken(0, { meetingTitle: null })] })

    expect(unit?.title).toBe("Meeting, 2026-10-10")
  })
})

describe("buildUnit, and the object a unit's title holds words of", () => {
  test("a thread names its first message, the one its key names, also when a reply sorts before it", () => {
    const members = [said("m5", { text: "When does the rollout start?" }), said("m2", { parentId: "m5", text: "On Monday." })]

    expect(buildUnit({ key: "thread:m5", source: "slack", members })).toMatchObject({
      title: "#launch: When does the rollout start?",
      titleObjectId: "m5",
      parts: [{ objectId: "m2" }, { objectId: "m5" }]
    })
  })

  test("a thread whose first message is not among its members names its oldest reply, which stands in for it", () => {
    const members = [
      said("m3", { parentId: "m1", createdAt: at(9), text: "Later." }),
      said("m2", { parentId: "m1", createdAt: at(4), text: "Sooner." })
    ]

    expect(buildUnit({ key: "thread:m1", source: "slack", members })).toMatchObject({ title: "#launch: Sooner.", titleObjectId: "m2" })
  })

  test("a comment names what it was made on while its title does, and nothing under the bare title", () => {
    const members = [remarked("c1", { parentId: "issue-1" })]
    const titled = (parent?: ParentName) => {
      const unit = buildUnit({ key: "object:c1", source: "linear", members, parent })
      return [unit?.title, unit?.titleObjectId]
    }

    expect(titled({ key: "ENG-142", title: "Rotate the signing keys" })).toEqual(["Comment on ENG-142 Rotate the signing keys", "issue-1"])
    expect(titled({ key: null, title: "Launch plan" })).toEqual(["Comment on Launch plan", "issue-1"])
    // What it was made on is not live, or is of a kind that has no title.
    expect(titled()).toEqual(["Comment", null])
    expect(titled({ key: "ENG-142", title: null })).toEqual(["Comment", null])
  })

  test("an issue, a pull request, a document, a stretch of a channel and a stretch of a meeting name none", () => {
    const units = [
      buildUnit({ key: "object:issue-1", source: "linear", members: [tracked("issue", "issue-1")] }),
      buildUnit({ key: "object:pr-7", source: "github", members: [tracked("pull_request", "pr-7")] }),
      buildUnit({ key: "doc:doc-1", source: "gdrive", members: [written("doc-1")] }),
      buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members: [said("m1"), said("m2", { createdAt: at(3) })] }),
      buildUnit({ key: "meeting:meeting-1:0", source: "meeting", members: [spoken(0), spoken(1)] })
    ]

    expect(units.map((unit) => [unit?.kind, unit?.titleObjectId])).toEqual([
      ["issue", null],
      ["pull_request", null],
      ["document", null],
      ["window", null],
      ["meeting", null]
    ])
  })
})

describe("buildUnit", () => {
  test("a unit with no live members does not exist", () => {
    for (const key of ["thread:m1", `window:C-launch:${at(0)}`, "object:issue-1", "doc:doc-1", "meeting:meeting-1:0"]) {
      expect(buildUnit({ key, source: "slack", members: [] }), key).toBeUndefined()
    }
  })

  test("is as private as its most private member", () => {
    const visibilityOf = (...levels: Visibility[]) =>
      buildUnit({
        key: `window:C-launch:${at(0)}`,
        source: "slack",
        members: levels.map((visibility, index) => said(`m${index}`, {}, { visibility }))
      })?.visibility

    expect(visibilityOf("public", "public")).toBe("public")
    expect(visibilityOf("public", "private", "public")).toBe("private")
    expect(visibilityOf("dm", "private", "public")).toBe("dm")
    expect(visibilityOf("private", "dm")).toBe("dm")
  })

  test("carries the time of the newest version among its members, which an edit can make later than the newest message", () => {
    const members = [said("m1", { createdAt: at(1) }, { occurredAt: at(50) }), said("m2", { createdAt: at(8) })]

    expect(buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members })?.ts).toBe(at(50))
  })

  test("links to its first member that has a link", () => {
    const members = [said("m1", { url: null }), said("m2", { createdAt: at(1), url: "https://chat.example.test/launch/m2" })]

    expect(buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members })?.url).toBe("https://chat.example.test/launch/m2")
    expect(buildUnit({ key: `window:C-launch:${at(0)}`, source: "slack", members: [said("m1", { url: null })] })?.url).toBeNull()
  })

  test("leaves out a member whose kind its unit cannot hold", () => {
    const unit = buildUnit({ key: "thread:m1", source: "slack", members: [said("m1"), written("doc-1")] })

    expect(unit?.parts.map((part) => part.objectId)).toEqual(["m1"])
  })
})
