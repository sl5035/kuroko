import { describe, expect, test } from "vitest"
import type { Excerpt } from "../../src/answers/evidence"
import { firstWrittenDays, showLineDays } from "../../src/answers/lineDays"
import { MOST_STATEMENTS, personNames, showSameLayout, statementsOf, type Statement } from "../../src/answers/statements"
import { documentVersion, person } from "./events"
import { EXCERPTS } from "./support"

const QUESTION = "What is the cap on webhook retries?"
const NAMES = personNames([person("U01", "Ada Quill"), person("U02", "Ravi Moss"), person("U03", "Bram Novak")])
const PLAN_ROWS = [
  "- Webhook retry cap (PAY-12) is owned by Ravi Moss, due on September 30",
  "- Pilot onboarding (PAY-14) is owned by Ada Quill, due on September 9"
]
const DAYS = firstWrittenDays([
  documentVersion(
    "2026-08-11T10:57:00.000Z",
    `## Plan\n\n${PLAN_ROWS.join("\n")}\n\n## Cap of webhook retries\n\nThe cap is 5.`,
    "document:billing-design"
  ),
  documentVersion(
    "2026-10-05T15:30:30.000Z",
    `## Plan\n\n${PLAN_ROWS.join("\n").replace("Ada Quill", "Bram Novak")}\n\n## Cap of webhook retries\n\nThe cap is 5.`,
    "document:billing-design"
  )
])

function hit(given: Partial<Excerpt> & Pick<Excerpt, "text" | "objectIds">): Excerpt {
  return { chunkId: `chunk-${given.objectIds.join("-")}`, source: "slack", title: "#billing", ts: "2026-10-20T09:00:00.000Z", ...given }
}

/** A thread in which the cap is changed by reference: no line of the change names what it changes. */
const THREAD = hit({
  title: "#billing: What should we cap webhook retries at?",
  ts: "2026-09-15T09:00:00.000Z",
  text: [
    "Ada Quill (2026-09-14 10:00): What should we cap webhook retries at?",
    "Ravi Moss (2026-09-14 10:05): Let's make it 5.",
    "Ada Quill (2026-09-15 09:00): Works for me."
  ].join("\n"),
  objectIds: ["message:C01/1.000000", "message:C01/2.000000", "message:C01/3.000000"]
})
// Two sections of one document, as search cuts a document at its headings and dates each section by the document's last save.
const PLAN = hit({
  source: "gdrive",
  title: "Billing design › Plan",
  ts: "2026-10-05T15:30:30.000Z",
  text: `## Plan\n\n${PLAN_ROWS.join("\n").replace("Ada Quill", "Bram Novak")}\n`,
  objectIds: ["document:billing-design"]
})
const CAP = {
  ...PLAN,
  chunkId: "chunk-billing-design-1",
  title: "Billing design › Cap of webhook retries",
  text: "## Cap of webhook retries\n\nThe cap is 5.\n"
}
const MEETING = hit({
  source: "meeting",
  title: "Weekly sync, 2026-09-22",
  ts: "2026-09-22T14:05:00.000Z",
  text: "Them (0:04): Bram is the new owner of the retry dashboard.\nYou (0:09): And the webhook retries stay capped at 4 then.",
  objectIds: ["transcript_segment:sync-2026-09-22/0", "transcript_segment:sync-2026-09-22/1"]
})
const ISSUE = hit({
  source: "linear",
  title: "PAY-12 Webhook retry cap",
  ts: "2026-10-12T08:00:00.000Z",
  text: "Webhook retry cap\nLimit how often a failed webhook is sent again.\nStatus: In Progress · Assignee: Ravi Moss\nHistory:\n2026-10-11: status Todo → In Progress",
  objectIds: ["issue:PAY-12"]
})

function said(statements: readonly Statement[]): string[] {
  return statements.map(({ source, verb, day, words }) => `${source} ${verb} ${day}: ${words}`)
}

describe("the statements that bear on a question", () => {
  test("a short thread that shares words with the question counts as a whole, so a change by reference is taken", () => {
    expect(said(statementsOf(QUESTION, [THREAD], DAYS, NAMES))).toEqual(["slack written 2026-09-14: Let's make it 5."])
  })

  test("the same change in a long thread is a line of its own, and shares no word with the question", () => {
    const chatter = Array.from({ length: 7 }, (_, index) => `Ada Quill (2026-09-15 09:0${index}): Thanks.`)
    const long = { ...THREAD, text: [THREAD.text, ...chatter].join("\n") }

    expect(statementsOf(QUESTION, [long], DAYS, NAMES)).toEqual([])
  })

  test("a short thread that shares fewer than two words with the question gives nothing, whatever values it holds", () => {
    const other = hit({
      text: "Ravi Moss (2026-09-14 10:05): The pilot takes 12 customers from Monday.",
      objectIds: ["message:C01/9.000000"]
    })

    expect(statementsOf(QUESTION, [other], DAYS, NAMES)).toEqual([])
  })

  test("a document's line counts with its section's headings, and a look-alike line, a value of another matter, is left out", () => {
    expect(said(statementsOf(QUESTION, [PLAN, CAP], DAYS, NAMES))).toEqual([
      "gdrive written 2026-08-11: Webhook retry cap (PAY-12) is owned by Ravi Moss, due on September 30",
      "gdrive written 2026-08-11: The cap is 5."
    ])
  })

  test("a line of an item counts with the item's title, and a change it records is dated by the change", () => {
    expect(said(statementsOf("Who has the webhook retry cap ticket?", [ISSUE], DAYS, NAMES))).toEqual([
      "linear written 2026-10-11: status Todo → In Progress",
      "linear written 2026-10-12: Status: In Progress · Assignee: Ravi Moss"
    ])
  })

  test("a meeting's lines are said on the meeting's day, and a person's name at a sentence's start is a value", () => {
    expect(said(statementsOf("Who owns the retry dashboard for webhooks?", [MEETING], DAYS, NAMES))).toEqual([
      "meeting said 2026-09-22: Bram is the new owner of the retry dashboard.",
      "meeting said 2026-09-22: And the webhook retries stay capped at 4 then."
    ])
  })

  test("a line that opens a sentence with a word that names nothing, and holds no numeral, is no statement", () => {
    const chat = hit({ text: "Ada Quill (2026-09-14 10:00): Webhook retries are on the agenda.", objectIds: ["message:C01/8.000000"] })

    expect(statementsOf(QUESTION, [chat], DAYS, NAMES)).toEqual([])
  })

  test("the statements of every hit come oldest first, each cited as the hit it stands in, a repeated one once", () => {
    const statements = statementsOf(QUESTION, [MEETING, CAP, THREAD, THREAD], DAYS, NAMES)

    // The meeting shares words with the question, so each of its lines that holds a value is taken, the one on another matter too.
    expect(said(statements)).toEqual([
      "gdrive written 2026-08-11: The cap is 5.",
      "slack written 2026-09-14: Let's make it 5.",
      "meeting said 2026-09-22: Bram is the new owner of the retry dashboard.",
      "meeting said 2026-09-22: And the webhook retries stay capped at 4 then."
    ])
    const meeting = MEETING.objectIds.map((objectId) => ({ source: "meeting", objectId }))
    expect(statements.map(({ cited }) => cited)).toEqual([
      [{ source: "gdrive", objectId: "document:billing-design" }],
      THREAD.objectIds.map((objectId) => ({ source: "slack", objectId })),
      meeting,
      meeting
    ])
  })

  test("of more statements than a block holds, the newest are kept", () => {
    const many = Array.from({ length: MOST_STATEMENTS + 2 }, (_, index) => {
      const day = `2026-09-${String(index + 1).padStart(2, "0")}`
      return hit({
        text: `Ada Quill (${day} 10:00): Webhook retries capped at ${index + 1}.`,
        objectIds: [`message:C01/${index}.000000`]
      })
    })

    const statements = statementsOf(QUESTION, many, DAYS, NAMES)

    expect(MOST_STATEMENTS).toBe(24)
    expect(statements).toHaveLength(24)
    expect(statements[0]?.words).toBe("Webhook retries capped at 3.")
    expect(statements.at(-1)?.words).toBe("Webhook retries capped at 26.")
  })
})

describe("the evidence of same-layout", () => {
  test("is rag-lines' evidence of the hits it is shown, then a line for each statement of the wider hits, cited as its hit", () => {
    const { block, cited } = showSameLayout({ question: QUESTION, excerpts: EXCERPTS, hits: [CAP, THREAD], days: DAYS, names: NAMES })
    const ragLines = showLineDays(EXCERPTS, DAYS)

    expect(block).toBe(
      ragLines.block.replace(
        "\n</evidence>",
        [
          "\n\n",
          "[S1] statement (gdrive), written 2026-08-11: The cap is 5.\n",
          "[S2] statement (slack), written 2026-09-14: Let's make it 5.",
          "\n</evidence>"
        ].join("")
      )
    )
    expect([...cited.keys()]).toEqual(["E1", "E2", "S1", "S2"])
    expect(cited.get("S1")).toEqual([{ source: "gdrive", objectId: "document:billing-design" }])
  })

  test("with no statement, is rag-lines' evidence alone", () => {
    expect(showSameLayout({ question: "Who is the sponsor?", excerpts: EXCERPTS, hits: [THREAD], days: DAYS, names: NAMES })).toEqual(
      showLineDays(EXCERPTS, DAYS)
    )
  })
})
