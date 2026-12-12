import { describe, expect, test } from "vitest"
import { showWorkspace } from "../../src/answers/readAll"
import { answerRequest } from "../../src/answers/prompt"
import { documentVersion, issueVersion, meetingLine, message, person } from "./events"

const NOTES_FIRST =
  "Author: Aiko Eastman\n\n## Share\n\nDuring the experiment 33% of new signups see the new flow.\n\nThe tour is built with Guidewick."
const CHANGE_OF_DATE = { field: "dueDate", from: "2026-09-04", to: "2026-09-11", at: "2026-08-20T10:34:00.000Z" }
const START = { field: "status", from: "Todo", to: "In Progress", at: "2026-08-12T09:01:00.000Z" }
// As a workspace folder holds them: a stream after the other, and a person, which is no part of what the team said.
const EVENTS = [
  documentVersion("2026-08-11T10:57:00.000Z", NOTES_FIRST),
  documentVersion("2026-08-25T15:30:30.000Z", NOTES_FIRST.replace("33%", "50%").replace("\n\nThe tour is built with Guidewick.", "")),
  documentVersion("2026-09-01T15:30:30.000Z", `${NOTES_FIRST.replace("33%", "50%")}  `),
  issueVersion("2026-08-10T09:22:00.000Z", { status: "Todo", assignee: "Marta Lindqvist", dueDate: "2026-09-04" }, []),
  issueVersion("2026-08-12T09:01:00.000Z", { status: "In Progress", assignee: "Marta Lindqvist", dueDate: "2026-09-04" }, [START]),
  issueVersion("2026-08-20T10:34:00.000Z", { status: "In Progress", assignee: "Marta Lindqvist", dueDate: "2026-09-11" }, [
    START,
    CHANGE_OF_DATE
  ]),
  meetingLine("2026-08-15T14:00:04.000Z", 0, "Bram Novak", "Let's go with 5 retries."),
  person("U01", "Ada Quill"),
  message("2026-08-12T10:00:00.000Z", "1.000000", "Ada Quill", "What should we cap webhook retries at?"),
  message("2026-08-12T10:05:00.000Z", "2.000000", "Ravi Moss", "Let's make it 5.", "message:C01/1.000000")
]

describe("the whole workspace as read-all is shown it", () => {
  test("holds every message, meeting line, document save and tracker change, oldest first, each labelled and dated", () => {
    const { block } = showWorkspace(EVENTS)

    expect(block).toBe(
      [
        "<evidence>",
        '[W1] 2026-08-10 09:22 | linear issue GROW-742 "Invitation flow" | created by Dario Novak',
        "Lets a new customer invite their colleagues.",
        "Status: Todo · Assignee: Marta Lindqvist · Due date: 2026-09-04",
        "",
        '[W2] 2026-08-11 10:57 | gdrive document "Design notes" | first version, by Aiko Eastman',
        NOTES_FIRST,
        "",
        '[W3] 2026-08-12 09:01 | linear issue GROW-742 "Invitation flow" | status Todo → In Progress',
        "",
        "[W4] 2026-08-12 10:00 | slack #onboarding | Ada Quill: What should we cap webhook retries at?",
        "",
        '[W5] 2026-08-12 10:05 | slack #onboarding, reply in the thread "What should we cap webhook retries at?" | Ravi Moss: Let\'s make it 5.',
        "",
        '[W6] 2026-08-15 14:00 | meeting "Weekly sync" | Bram Novak: Let\'s go with 5 retries.',
        "",
        '[W7] 2026-08-20 10:34 | linear issue GROW-742 "Invitation flow" | due date 2026-09-04 → 2026-09-11',
        "",
        '[W8] 2026-08-25 15:30 | gdrive document "Design notes" | saved',
        "removed: During the experiment 33% of new signups see the new flow.",
        "removed: The tour is built with Guidewick.",
        "added: During the experiment 50% of new signups see the new flow.",
        "",
        '[W9] 2026-09-01 15:30 | gdrive document "Design notes" | saved',
        "added: The tour is built with Guidewick.",
        "</evidence>"
      ].join("\n")
    )
  })

  test("a label stands for the object its entry is of", () => {
    const { cited } = showWorkspace(EVENTS)

    expect(cited.get("W1")).toEqual([{ source: "linear", objectId: "issue:GROW-742" }])
    expect(cited.get("W5")).toEqual([{ source: "slack", objectId: "message:C01/2.000000" }])
    expect(cited.get("W6")).toEqual([{ source: "meeting", objectId: "transcript_segment:sync-2026-09-15/0" }])
    expect(cited.get("W9")).toEqual([{ source: "gdrive", objectId: "document:design-notes" }])
    expect(cited.size).toBe(9)
  })

  test("a save that changed no line but its blanks is no entry", () => {
    const resaved = [...EVENTS, documentVersion("2026-09-02T15:30:30.000Z", `  ${NOTES_FIRST.replace("33%", "50%")}\n`)]

    expect(showWorkspace(resaved).block).toBe(showWorkspace(EVENTS).block)
  })

  test("is the same text whatever the question, and the question comes after it", () => {
    const { block } = showWorkspace(EVENTS)
    const asked = (question: string): string =>
      answerRequest({ today: "2026-11-01", block, question, instructions: "every-kind" }).messages[0]?.text ?? ""

    expect(asked("What is the retry cap?")).toBe(`Today's date: 2026-11-01\n\n${block}\n\nQuestion: What is the retry cap?`)
    expect(asked("Who owns the invitation flow?").startsWith(`Today's date: 2026-11-01\n\n${block}\n\nQuestion: `)).toBe(true)
  })

  test("asked to be cached, the dated evidence is the context the provider keeps, and the message holds the question alone", () => {
    const { block } = showWorkspace(EVENTS)
    const request = answerRequest({
      today: "2026-11-01",
      block,
      question: "What is the retry cap?",
      instructions: "every-kind",
      cached: true
    })

    expect(request.cachedContext).toBe(`Today's date: 2026-11-01\n\n${block}`)
    expect(request.messages).toEqual([{ role: "user", text: "Question: What is the retry cap?" }])
  })
})
