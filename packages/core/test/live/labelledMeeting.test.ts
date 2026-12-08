import fs from "node:fs"
import path from "node:path"
import { METHODS, type MethodParams } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { CandidateEndedError, createQuestionWatch, type CandidateListener } from "../../src/live/questions/watch"
import type { TranscriptInput } from "../../src/live/session"
import type { LlmRequest } from "../../src/models/types"
import {
  ASK_KINDS,
  foldName,
  meetingCandidates,
  meetingLines,
  type AskKind,
  type CandidateOutcome,
  type CandidateRecord,
  type CandidateVerdict,
  type MeetingLine,
  type NameMatch
} from "../../src/store/index"
import type { FakeClock, ReplyStep } from "../../src/testing/index"
import { modelsOver } from "../server/support"
import { openBench, request, say, type Bench } from "./support"

const SESSIONS = path.resolve(import.meta.dirname, "../../../../fixtures/sessions")
const RECORDING = path.join(SESSIONS, "migration-standup.jsonl")
const LABELS = path.join(SESSIONS, "migration-standup.labels.json")
const QUESTIONS = path.resolve(import.meta.dirname, "../../../../fixtures/workspaces/small/questions.json")

const MOMENT_SCHEMA = z.looseObject({ atMs: z.int().nonnegative() })
const LABELS_SCHEMA = z.array(
  z.strictObject({
    turnEndMs: z.int().nonnegative(),
    label: z.enum(["answerable", "unanswerable", "not_an_ask", "unfinished"]),
    question: z.string().optional(),
    kind: z.enum(ASK_KINDS).optional()
  })
)
const QUESTIONS_SCHEMA = z.array(z.object({ id: z.string(), kind: z.enum(["changed", "unchanged", "unanswerable"]) }))

// The other side's turns in the order they end, each by a name of the test's own for what it says.
const TURNS = [
  "hearMe",
  "migrationOwner",
  "whoOwnsEng102",
  "whoOwnsEng102Now",
  "theoMerged",
  "standupDay",
  "raining",
  "launchDate",
  "cutoverWindow",
  "thirtyMinutes",
  "readOnlyWindow",
  "halfAnHour",
  "webhookRetries",
  "whoReviewed",
  "whoWroteThe",
  "migrationDesign",
  "budgetFor",
  "wholeMigration",
  "sixtyWords",
  "sixtyOneWords",
  "howLongDoes",
  "dualWriteRun",
  ...Array.from({ length: 14 }, (_value, index) => `ask${index + 1}`),
  "goodbye"
]
// How long the classifier takes to reply about a turn of the other side; 300 ms for any turn not named here.
const REPLY_MS: Readonly<Record<string, number>> = { cutoverWindow: 2_000, webhookRetries: 2_499, whoReviewed: 2_500, whoWroteThe: 800 }
const REPLY_MS_OTHERWISE = 300
// Three of the sample workspace's names that the meeting says, folded as the store folds them.
const KNOWN: ReadonlyMap<string, readonly NameMatch[]> = new Map<string, NameMatch[]>([
  [foldName("Theo"), [{ kind: "person", principalId: "person-theo" }]],
  [foldName("ENG-102"), [{ kind: "entity", entityId: "entity-eng-102", type: "issue" }]],
  [foldName("billing migration"), [{ kind: "entity", entityId: "entity-billing-migration", type: "project" }]]
])
// The user's question, which the other side's channel would have made a candidate.
const USERS_QUESTION = "Has anyone reviewed the ledger write path yet?"

type Recorded = { atMs: number } & MethodParams<"session.transcriptEvent">
type Label = z.output<typeof LABELS_SCHEMA>[number]

/** A turn of the other side as the recording holds it. */
interface Turn {
  name: string
  finals: string[]
  /** Where it ended, in milliseconds into the meeting: what its label and its record say. */
  endMs: number
}

/** The recording's events, each read as `kuroko replay` reads one: its moment, and the rest under the method's own schema. */
function recording(): Recorded[] {
  return fs
    .readFileSync(RECORDING, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const { atMs, ...said } = MOMENT_SCHEMA.parse(JSON.parse(line))
      return { atMs, ...METHODS["session.transcriptEvent"].params.parse(said) }
    })
}

function labels(): Label[] {
  return LABELS_SCHEMA.parse(JSON.parse(fs.readFileSync(LABELS, "utf8")))
}

/** The other side's turns: its finals since its last turn end, up to each of its turn ends. */
function turnsOf(events: readonly Recorded[]): Turn[] {
  const turns: Turn[] = []
  let finals: string[] = []
  for (const { kind, channel, text, endMs } of events) {
    if (channel !== "system") continue
    if (kind === "final") finals.push(text)
    if (kind !== "turnEnd") continue
    turns.push({ name: TURNS[turns.length] ?? `turn ${turns.length + 1}`, finals, endMs })
    finals = []
  }
  return turns
}

/** The one turn whose last final a heard text ends with; it throws, naming no word, when there is none or more than one. */
function turnHeard(turns: readonly Turn[], heard: string): Turn {
  const found = turns.filter(({ finals }) => {
    const last = finals.at(-1)
    return last !== undefined && heard.endsWith(last)
  })
  const [turn] = found
  if (turn === undefined || found.length > 1) throw new Error(`the heard text ends with the last final of ${found.length} turns`)
  return turn
}

/** The reply the classifier is scripted to give a request: what the label of its turn says the turn is, once its time has passed. */
function replyTo(turns: readonly Turn[], labelled: readonly Label[], request: LlmRequest): ReplyStep[] {
  const turn = turnHeard(turns, heardIn(request))
  const label = labelled.find(({ turnEndMs }) => turnEndMs === turn.endMs)
  const asks = label?.label === "answerable" || label?.label === "unanswerable"
  const reply = asks
    ? { verdict: "ask", kind: label.kind }
    : { verdict: label?.label === "unfinished" ? "unfinished" : "no", kind: "other" }
  return [{ pauseMs: REPLY_MS[turn.name] ?? REPLY_MS_OTHERWISE }, JSON.stringify(reply)]
}

function messageOf(request: LlmRequest): string {
  return request.messages.map(({ text }) => text).join("\n")
}

function heardIn(request: LlmRequest): string {
  return /<heard>(.*)<\/heard>/s.exec(messageOf(request))?.[1] ?? "no line is heard in this message"
}

/** What a client's event is to the session, as the server hands it on. */
function inputOf({ kind, channel, text, startMs, endMs }: Recorded): TranscriptInput {
  return kind === "turnEnd" ? { type: kind, channel, atMs: endMs } : { type: kind, channel, text, startMs, endMs }
}

/**
 * Moves the clock to a moment of the meeting by way of each timer due by then, with a turn of the event loop before the first
 * move and after each: what one timer lets go on is done before the next runs, as a reply at 2,499 ms is before a cut at 2,500.
 */
async function reach(clock: FakeClock, atMs: number): Promise<void> {
  await clock.turn()
  for (let due = clock.nextTimerAt(); due !== undefined && due <= atMs; due = clock.nextTimerAt()) {
    clock.advance(due - clock.monotonic())
    await clock.turn()
  }
  clock.advance(atMs - clock.monotonic())
}

/** The meeting as it was replayed, and everything the watch for questions did with it. */
interface Replay {
  bench: Bench
  turns: Turn[]
  /** The meeting's stored lines, in order. */
  lines: MeetingLine[]
  /** The meeting's records in the order they were stored, each with the turn it judged. */
  records: (CandidateRecord & { turn: string })[]
  /** Each request to the classifier, in order: the turn it was about, the text it was to judge and the whole message. */
  requests: { turn: string; heard: string; message: string }[]
  /** What the listener was told, and when the work on each candidate ended and why, as "migrationOwner asked owner at 9150". */
  notes: string[]
  /** Every name the lookup was asked, in order. */
  looked: string[]
}

/**
 * Replays the labelled meeting through a session that has the real watch for questions, its switch on: each event is sent
 * at its moment on a fake clock, and the session is finished after the last.
 */
async function replayed(): Promise<Replay> {
  const bench = openBench()
  const { clock } = bench
  const events = recording()
  const turns = turnsOf(events)
  const labelled = labels()
  const turnAt = (endMs: number): string => turns.find((turn) => turn.endMs === endMs)?.name ?? `the turn that ended at ${endMs}`
  const { models, providers } = modelsOver(bench, ["openai"])
  providers.openai.replyAlways((asked) => replyTo(turns, labelled, asked))
  const notes: string[] = []
  const note = (what: string): void => void notes.push(`${what} at ${clock.monotonic()}`)
  const listener: CandidateListener = {
    nominated({ turnEndMs, signal }) {
      note(`${turnAt(turnEndMs)} nominated`)
      const why = (): string => (signal.reason instanceof CandidateEndedError ? signal.reason.why : "a reason that is no candidate's end")
      signal.addEventListener("abort", () => note(`${turnAt(turnEndMs)} ended ${why()}`), { once: true })
    },
    asked: ({ turnEndMs }, kind) => note(`${turnAt(turnEndMs)} asked ${kind}`)
  }
  const looked: string[] = []
  bench.questions = createQuestionWatch({
    db: bench.db,
    clock,
    random: bench.random,
    logger: bench.logger,
    runner: models,
    lookUp(name) {
      looked.push(name)
      return KNOWN.get(name) ?? []
    },
    enabled: () => true,
    listener
  })
  const { meetingId } = bench.session.start(request({ source: "transcript" }))
  for (const event of events) {
    await reach(clock, event.atMs)
    say(bench, inputOf(event))
  }
  await clock.turn()
  await bench.session.finish()
  return {
    bench,
    turns,
    lines: meetingLines(bench.db, meetingId),
    records: meetingCandidates(bench.db, meetingId).map((record) => ({ ...record, turn: turnAt(record.turnEndMs) })),
    requests: providers.openai.requests.map((asked) => {
      const heard = heardIn(asked)
      return { turn: turnHeard(turns, heard).name, heard, message: messageOf(asked) }
    }),
    notes,
    looked
  }
}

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
