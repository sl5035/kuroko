import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { AskKind, CandidateOutcome, CandidateRecord, CandidateVerdict } from "../../src/store/index"
import { labels, recording, replayed, TURNS, turnHeard, turnsOf, type Replay } from "./questions/support"

const QUESTIONS = path.resolve(import.meta.dirname, "../../../../fixtures/workspaces/small/questions.json")

const QUESTIONS_SCHEMA = z.array(z.object({ id: z.string(), kind: z.enum(["changed", "unchanged", "unanswerable"]) }))

// The user's question, which the other side's channel would have made a candidate.
const USERS_QUESTION = "Has anyone reviewed the ledger write path yet?"

function recordOf({ records }: Replay, turn: string): CandidateRecord | undefined {
  return records.find((record) => record.turn === turn)
}

/** The texts a turn put to the classifier, in order: one for each request about it. */
function heardAbout({ requests }: Replay, turn: string): string[] {
  return requests.filter((asked) => asked.turn === turn).map(({ heard }) => heard)
}

function notesOf({ notes }: Replay, turn: string): string[] {
  return notes.filter((note) => note.startsWith(`${turn} `))
}

/** The text of the stored line with this number. */
function lineText({ lines }: Replay, seq: number | undefined): string | undefined {
  return lines.find((line) => line.seq === seq)?.text
}

/** A turn's finals, joined as the watch joins them. */
function finalsOf({ turns }: Replay, turn: string): string {
  return (turns.find(({ name }) => name === turn)?.finals ?? []).join(" ")
}

describe("the labelled meeting's files", () => {
  test("are a recording kuroko replay takes, in the order of its moments, and a label for each turn end of the other side, in order", () => {
    const events = recording()
    const turns = turnsOf(events)
    const finals = events.filter(({ kind, channel }) => kind === "final" && channel === "system").map(({ text }) => text)

    expect(events.map(({ atMs }) => atMs)).toEqual(events.map(({ atMs }) => atMs).sort((a, b) => a - b))
    expect(events.filter(({ kind, atMs, endMs }) => kind === "partial" && endMs >= atMs)).toEqual([])
    expect(new Set(finals).size).toBe(finals.length)
    expect(turns.map(({ name }) => name)).toEqual(TURNS)
    expect(labels().map(({ turnEndMs }) => turnEndMs)).toEqual(turns.map(({ endMs }) => endMs))
    // The classifier's reply is found by the end of the text it is shown: no turn's last final ends another turn's text.
    for (const turn of turns) expect(turnHeard(turns, turn.finals.join(" ")).name).toBe(turn.name)
  })

  test("hold their labels to the sample workspace: an ask names one of its questions and what it is for, and nothing else does", () => {
    const questions = new Map(QUESTIONS_SCHEMA.parse(JSON.parse(fs.readFileSync(QUESTIONS, "utf8"))).map(({ id, kind }) => [id, kind]))
    const labelled = labels()
    const asks = labelled.filter(({ label }) => label === "answerable" || label === "unanswerable")

    // Each label as what it is, what the workspace calls the question it names, and whether it says what the ask is for.
    const read = labelled.map(({ label, question, kind }) => {
      const asked = question === undefined ? "no question" : (questions.get(question) ?? "a question the workspace does not hold")
      return `${label}: ${asked}${kind === undefined ? "" : ", for a kind"}`
    })

    expect(asks.length).toBeGreaterThan(20)
    expect(new Set(read)).toEqual(
      new Set([
        "not_an_ask: no question",
        "unfinished: no question",
        "answerable: changed, for a kind",
        "answerable: unchanged, for a kind",
        "unanswerable: unanswerable, for a kind"
      ])
    )
  })
})

describe("the labelled meeting, replayed with its times on a fake clock", () => {
  test("holds the fewest words at 4: a question of 4 words is asked about, and one of 3 is not even recorded", async () => {
    const replay = await replayed()

    expect(recordOf(replay, "whoOwnsEng102Now")).toMatchObject({ words: 4, outcome: "judged" })
    expect(heardAbout(replay, "whoOwnsEng102Now")).toEqual(["Who owns ENG-102 now?"])
    expect([recordOf(replay, "whoOwnsEng102"), heardAbout(replay, "whoOwnsEng102")]).toEqual([undefined, []])
  })

  test("joins a turn that was no candidate to the next line that begins 1,199 ms after its end, and not to one that begins at 1,200", async () => {
    const replay = await replayed()
    const goneOn = recordOf(replay, "dualWriteRun")
    const notGoneOn = recordOf(replay, "halfAnHour")

    expect([recordOf(replay, "howLongDoes"), recordOf(replay, "readOnlyWindow")]).toEqual([undefined, undefined])
    expect([goneOn?.joined, lineText(replay, goneOn?.firstSeq)]).toEqual([true, "So how long does"])
    expect(heardAbout(replay, "dualWriteRun")).toEqual(["So how long does dual-write run before the cutover?"])
    expect([notGoneOn?.joined, lineText(replay, notGoneOn?.firstSeq)]).toEqual([false, "is it still half an hour?"])
    expect(heardAbout(replay, "halfAnHour")).toEqual(["is it still half an hour?"])
  })

  test("joins a candidate to the next line that begins 1,199 ms after its end: its call is let go as that line is stored, and its record says so", async () => {
    const replay = await replayed()
    const goneOn = recordOf(replay, "thirtyMinutes")

    expect(notesOf(replay, "cutoverWindow")).toEqual(["cutoverWindow nominated at 42150", "cutoverWindow ended superseded at 43900"])
    expect(recordOf(replay, "cutoverWindow")).toMatchObject({ outcome: "superseded", verdict: null, kind: null, classifyMs: null })
    expect([goneOn?.joined, lineText(replay, goneOn?.firstSeq)]).toEqual([true, "Is the cutover window still"])
    expect(heardAbout(replay, "thirtyMinutes")).toEqual(["Is the cutover window still thirty minutes?"])
  })

  test("joins a turn the classifier called unfinished to the next that begins 9,999 ms after its end, and not to one that begins at 10,000", async () => {
    const replay = await replayed()
    const finished = recordOf(replay, "migrationDesign")
    const notFinished = recordOf(replay, "wholeMigration")

    expect([recordOf(replay, "whoWroteThe")?.verdict, recordOf(replay, "budgetFor")?.verdict]).toEqual(["unfinished", "unfinished"])
    expect([finished?.joined, lineText(replay, finished?.firstSeq)]).toEqual([true, "And who was it that wrote the"])
    expect(heardAbout(replay, "migrationDesign")).toEqual(["And who was it that wrote the billing migration design?"])
    expect([notFinished?.joined, lineText(replay, notFinished?.firstSeq)]).toEqual([false, "the whole billing migration?"])
    expect(heardAbout(replay, "wholeMigration")).toEqual(["the whole billing migration?"])
  })

  test("takes a verdict that comes 2,499 ms after a turn's end, and calls late one that has not come by 2,500", async () => {
    const replay = await replayed()

    expect(recordOf(replay, "webhookRetries")).toMatchObject({ outcome: "judged", verdict: "ask", kind: "quantity", classifyMs: 2_499 })
    expect(notesOf(replay, "webhookRetries")).toContain("webhookRetries asked quantity at 59649")
    expect(recordOf(replay, "whoReviewed")).toMatchObject({ outcome: "late", verdict: null, kind: null, classifyMs: 2_500 })
    expect(notesOf(replay, "whoReviewed")).toEqual(["whoReviewed nominated at 63650", "whoReviewed ended declined at 66150"])
  })

  test("asks the classifier 12 times within a minute: a 13th ask 59,999 ms after the first is not asked about, and one 60,000 ms after it is", async () => {
    const replay = await replayed()
    const asks = Array.from({ length: 14 }, (_value, index) => `ask${index + 1}`)
    const nominated = asks.map((ask) => notesOf(replay, ask).find((note) => note.includes(" nominated ")))

    expect(nominated).toEqual([
      ...Array.from({ length: 12 }, (_value, index) => `ask${index + 1} nominated at ${170_000 + 4_500 * index}`),
      undefined,
      "ask14 nominated at 230000"
    ])
    expect(recordOf(replay, "ask13")).toMatchObject({ outcome: "rationed", promptVersion: null, verdict: null, names: 0 })
    expect([heardAbout(replay, "ask13"), heardAbout(replay, "ask14")]).toEqual([[], ["What state is ENG-101 in at the moment?"]])
  })

  test("ends the work on an ask 8,000 ms after the session took its turn's end, and not a millisecond before", async () => {
    const replay = await replayed()

    expect(notesOf(replay, "migrationOwner")).toEqual([
      "migrationOwner nominated at 8850",
      "migrationOwner asked owner at 9150",
      "migrationOwner ended deadline at 16850"
    ])
    expect(recordOf(replay, "migrationOwner")).toMatchObject({ outcome: "judged", verdict: "ask", kind: "owner" })
  })

  test("sends the classifier a turn of 60 words whole, and of a turn of 61 its last 60, its record still from its first line", async () => {
    const replay = await replayed()
    const sixty = finalsOf(replay, "sixtyWords")
    const sixtyOne = finalsOf(replay, "sixtyOneWords")
    const longer = recordOf(replay, "sixtyOneWords")

    expect([sixty.split(" ").length, sixtyOne.split(" ").length]).toEqual([60, 61])
    expect(heardAbout(replay, "sixtyWords")).toEqual([sixty])
    expect(heardAbout(replay, "sixtyOneWords")).toEqual([sixtyOne.replace(/^Alright, /, "")])
    expect([recordOf(replay, "sixtyWords")?.words, longer?.words]).toEqual([60, 60])
    expect(lineText(replay, longer?.firstSeq)).toBe(replay.turns.find(({ name }) => name === "sixtyOneWords")?.finals[0])
  })

  test("shows the classifier the six lines said before a turn, the user's among them, and not the two said before those", async () => {
    const replay = await replayed()
    const [message] = replay.requests.filter(({ turn }) => turn === "raining").map((asked) => asked.message)

    expect(replay.lines.filter(({ seq }) => seq < (recordOf(replay, "raining")?.firstSeq ?? 0))).toHaveLength(8)
    expect(message?.split("\n")).toEqual([
      "<before>",
      "Them: Who owns the billing migration now?",
      `You: ${USERS_QUESTION}`,
      "Them: Who owns ENG-102?",
      "Them: Who owns ENG-102 now?",
      "Them: Theo merged the ledger write path on Monday.",
      "Them: What do you think about moving the standup to Thursdays?",
      "</before>",
      "<heard>Is it raining where you are?</heard>"
    ])
  })

  test("shows the classifier all the lines said before a turn when there are fewer than six, the other side's and the user's", async () => {
    const replay = await replayed()
    const [message] = replay.requests.filter(({ turn }) => turn === "migrationOwner").map((asked) => asked.message)

    expect(replay.lines.filter(({ seq }) => seq < (recordOf(replay, "migrationOwner")?.firstSeq ?? 0))).toHaveLength(2)
    expect(message?.split("\n")).toEqual([
      "<before>",
      "Them: Okay, can you all hear me?",
      "You: Yes, loud and clear.",
      "</before>",
      "<heard>Who owns the billing migration now?</heard>"
    ])
  })

  test("takes only the other side's lines: none of the user's is heard, and every record runs from a line of the other side to another", async () => {
    const replay = await replayed()
    const usersLines = replay.lines.filter(({ channel }) => channel === "microphone").map(({ text }) => text)
    const channelOf = (seq: number): string | undefined => replay.lines.find((line) => line.seq === seq)?.channel
    const design = recordOf(replay, "migrationDesign")
    const between = replay.lines.filter(({ seq }) => seq > (design?.firstSeq ?? 0) && seq < (design?.lastSeq ?? 0))

    expect(usersLines).toEqual(["Yes, loud and clear.", USERS_QUESTION, "Sorry, go on."])
    expect(replay.requests.filter(({ heard }) => usersLines.some((line) => heard.includes(line)))).toEqual([])
    expect(replay.requests.filter(({ message }) => message.includes(`You: ${USERS_QUESTION}`)).map(({ turn }) => turn)).toEqual([
      "whoOwnsEng102Now",
      "raining"
    ])
    expect(replay.records.flatMap(({ firstSeq, lastSeq }) => [channelOf(firstSeq), channelOf(lastSeq)])).toEqual(
      Array<string>(replay.records.length * 2).fill("system")
    )
    // The user said it while the other side's turn was broken off: it is numbered between the two halves the record joins.
    expect(between.map(({ channel, text }) => [channel, text])).toEqual([["microphone", "Sorry, go on."]])
  })

  test("keeps a record of each candidate, in order, with what came of it, and asks about each one the calls of the minute allow", async () => {
    const replay = await replayed()
    const records: [string, CandidateOutcome, CandidateVerdict | null, AskKind | null, boolean, number][] = [
      ["migrationOwner", "judged", "ask", "owner", false, 1],
      ["whoOwnsEng102Now", "judged", "ask", "owner", false, 1],
      ["raining", "judged", "no", null, false, 0],
      ["cutoverWindow", "superseded", null, null, false, 0],
      ["thirtyMinutes", "judged", "ask", "quantity", true, 0],
      ["halfAnHour", "judged", "ask", "quantity", false, 0],
      ["webhookRetries", "judged", "ask", "quantity", false, 0],
      ["whoReviewed", "late", null, null, false, 0],
      ["whoWroteThe", "judged", "unfinished", null, false, 0],
      ["migrationDesign", "judged", "ask", "owner", true, 1],
      ["budgetFor", "judged", "unfinished", null, false, 0],
      ["wholeMigration", "judged", "ask", "quantity", false, 1],
      ["sixtyWords", "judged", "ask", "owner", false, 0],
      ["sixtyOneWords", "judged", "ask", "other", false, 0],
      ["dualWriteRun", "judged", "ask", "quantity", true, 0],
      ["ask1", "judged", "ask", "owner", false, 1],
      ["ask2", "judged", "ask", "date", false, 1],
      ["ask3", "judged", "ask", "status", false, 0],
      ["ask4", "judged", "ask", "quantity", false, 0],
      ["ask5", "judged", "ask", "owner", false, 0],
      ["ask6", "judged", "ask", "quantity", false, 0],
      ["ask7", "judged", "ask", "owner", false, 0],
      ["ask8", "judged", "ask", "owner", false, 0],
      ["ask9", "judged", "ask", "owner", false, 1],
      ["ask10", "judged", "ask", "quantity", false, 0],
      ["ask11", "judged", "ask", "quantity", false, 0],
      ["ask12", "judged", "ask", "other", false, 0],
      ["ask13", "rationed", null, null, false, 0],
      ["ask14", "judged", "ask", "status", false, 0]
    ]

    expect(replay.records.map(({ turn, outcome, verdict, kind, joined, names }) => [turn, outcome, verdict, kind, joined, names])).toEqual(
      records
    )
    expect(replay.requests.map(({ turn }) => turn)).toEqual(records.map(([turn]) => turn).filter((turn) => turn !== "ask13"))
    // A known name in a statement makes no candidate, and the names of a candidate not asked about are not looked up.
    expect(replay.looked).not.toContain("theo")
  })

  test("leaves no timer, and no word that was said in its records or its log", async () => {
    const replay = await replayed()
    const { bench } = replay
    const said = recording().map(({ text }) => text)
    const words = [...new Set(said.flatMap((text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u)))].filter((word) => word.length >= 4)
    const rows = bench.db.all<Record<string, unknown>>("SELECT * FROM question_candidate")
    const values = JSON.stringify(rows.map((row) => Object.values(row))).toLowerCase()
    const logged = JSON.stringify(bench.logger.records.map(({ scope, event, fields }) => [scope, event, fields])).toLowerCase()

    expect(bench.clock.pendingTimers).toBe(0)
    expect(words.length).toBeGreaterThan(100)
    expect(words.filter((word) => values.includes(word))).toEqual([])
    expect(words.filter((word) => logged.includes(word))).toEqual([])
  })
})
