import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { LABELS_FILE, MEETING_FILE, readMeetingLabels, readRecordedMeeting, type RecordedEvent } from "../../src/meeting/labels"
import { ownTempFolder } from "../support"

// A meeting of the test's own: the other side asks, the user answers, and the other side ends its second turn.
const EVENTS = [
  { atMs: 1_500, kind: "final", channel: "system", text: "Who counts the wombats?", startMs: 0, endMs: 1_200 },
  { atMs: 1_550, kind: "turnEnd", channel: "system", text: "", startMs: 1_200, endMs: 1_200 },
  { atMs: 3_000, kind: "final", channel: "microphone", text: "Ada counts them.", startMs: 2_000, endMs: 2_600 },
  { atMs: 3_050, kind: "turnEnd", channel: "microphone", text: "", startMs: 2_600, endMs: 2_600 },
  { atMs: 5_000, kind: "final", channel: "system", text: "Thanks, that settles it.", startMs: 3_500, endMs: 4_400 },
  { atMs: 5_050, kind: "turnEnd", channel: "system", text: "", startMs: 4_400, endMs: 4_400 }
]
const ASKS = { turnEndMs: 1_200, label: "answerable", question: "owner", kind: "owner" }
const THANKS = { turnEndMs: 4_400, label: "not_an_ask" }

/** Writes a file of the test's own and gives its path. */
function written(name: string, text: string): string {
  const file = path.join(ownTempFolder(), name)
  fs.writeFileSync(file, text)
  return file
}

function jsonLines(lines: readonly unknown[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("")
}

function recorded(events: readonly unknown[] = EVENTS): RecordedEvent[] {
  return readRecordedMeeting(written("meeting.jsonl", jsonLines(events)))
}

describe("the labelled meeting's files", () => {
  test("are read as kuroko replay takes the meeting, and with one label for each turn end of the other side, in order", () => {
    const lines = fs
      .readFileSync(MEETING_FILE, "utf8")
      .split("\n")
      .filter((line) => line !== "")
    const events = readRecordedMeeting(MEETING_FILE)
    const turnEnds = events.filter(({ event }) => event.kind === "turnEnd" && event.channel === "system").map(({ event }) => event.endMs)
    const labels = readMeetingLabels(LABELS_FILE, events)

    expect(events.map(({ atMs, event }) => ({ atMs, ...event }))).toEqual(lines.map((line): unknown => JSON.parse(line)))
    expect(turnEnds).toHaveLength(37)
    expect(labels.map(({ turnEndMs }) => turnEndMs)).toEqual(turnEnds)
    expect(labels).toEqual(JSON.parse(fs.readFileSync(LABELS_FILE, "utf8")))
    expect(labels[1]).toEqual({ turnEndMs: 8_200, label: "answerable", question: "owner", kind: "owner" })
  })
})

describe("readRecordedMeeting", () => {
  test("gives each event with the time it is sent at, and passes over blank lines", () => {
    const [first, , , , , last] = EVENTS
    const file = written("meeting.jsonl", `${JSON.stringify(first)}\n\n  \n${JSON.stringify(last)}\n`)

    expect(readRecordedMeeting(file)).toEqual([
      { atMs: 1_500, event: { kind: "final", channel: "system", text: "Who counts the wombats?", startMs: 0, endMs: 1_200 } },
      { atMs: 5_050, event: { kind: "turnEnd", channel: "system", text: "", startMs: 4_400, endMs: 4_400 } }
    ])
  })

  // The third line, after a blank one: a line is named by its place in the file, and never by what it says.
  test.each([
    ["no JSON", "Ada counts them, I think."],
    [
      "no time to be sent at",
      JSON.stringify({ kind: "final", channel: "microphone", text: "Ada counts them.", startMs: 2_000, endMs: 2_600 })
    ],
    ["an event of a kind no session takes", JSON.stringify({ ...EVENTS[2], kind: "shout" })],
    ["an event with a member too many", JSON.stringify({ ...EVENTS[2], speaker: "Ada" })]
  ])("refuses a line that holds %s, by its number alone", (_what, line) => {
    const file = written("meeting.jsonl", `${JSON.stringify(EVENTS[0])}\n\n${line}\n${JSON.stringify(EVENTS[1])}\n`)

    expect(() => readRecordedMeeting(file)).toThrow(/^line 3 of meeting\.jsonl is not an event of a recorded session$/)
  })
})

describe("readMeetingLabels", () => {
  test("gives the labels of a meeting, one for each turn end of the other side and none for the user's", () => {
    expect(readMeetingLabels(written("labels.json", JSON.stringify([ASKS, THANKS])), recorded())).toEqual([ASKS, THANKS])
  })

  test("refuses a label with a member too many", () => {
    const labels = written("labels.json", JSON.stringify([ASKS, { ...THANKS, heard: "Thanks, that settles it." }]))

    expect(() => readMeetingLabels(labels, recorded())).toThrow(/unrecognized_keys/)
  })

  test.each([
    ["a turn end of the user's", [ASKS, { turnEndMs: 2_600, label: "not_an_ask" }, THANKS], "label 2 of labels.json is of 2600 ms"],
    ["a time no turn ends at", [ASKS, { ...THANKS, turnEndMs: 4_401 }], "label 2 of labels.json is of 4401 ms"],
    ["two labels of one turn", [ASKS, { ...ASKS, label: "not_an_ask" }, THANKS], "labels 1 and 2 of labels.json are both of the turn"],
    ["a turn with no label", [ASKS], "the turn of the other side that ends at 4400 ms has no label in labels.json"],
    ["the labels out of the turns' order", [THANKS, ASKS], "label 1 of labels.json is of the turn that ends at 4400 ms, out of"]
  ])("refuses %s", (_what, labels, refusal) => {
    expect(() => readMeetingLabels(written("labels.json", JSON.stringify(labels)), recorded())).toThrow(refusal)
  })

  test("refuses a recording in which two turns of the other side end at one moment, which no label can tell apart", () => {
    const events = recorded([...EVENTS, { ...EVENTS[5], atMs: 5_100 }])

    expect(() => readMeetingLabels(written("labels.json", JSON.stringify([ASKS, THANKS, THANKS])), events)).toThrow(
      "two turns of the other side end at 4400 ms"
    )
  })
})
