import { describe, expect, test } from "vitest"
import { extractUnit, servingExtractionModel, type ExtractSeams } from "../../src/ingest/extract"
import type { ExtractedStatement } from "../../src/ingest/extractPrompt"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { topicIdOf } from "../../src/ledger/ids"
import { CATALOG } from "../../src/models/catalog"
import {
  appendMeetingLine,
  insertClaim,
  insertMeeting,
  meetingLines,
  MEETINGS_ACCOUNT,
  readEntity,
  readHead,
  readMeeting,
  resolveName,
  setMeetingStatus,
  type Db,
  type FactKey
} from "../../src/store/index"
import type { MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, assertIndexInStep, at, deriveQueued, search, storedEvents, type Bench } from "../ingest/support"
import { said } from "../ledger/support"
import { believedOf } from "../store/timelineTables/support"
import { errorOf, eventOf, greetedPeer, listeningPeer, modelsOver, type Peer, serveLive, successOf } from "./support"

const QUESTION = "Who is on call for the heron census?"
const ANSWER = "The okapi team is, until Friday."
const NO_SUCH_MEETING = "no meeting has that id"
// A line of a meeting that decides the cap on a webhook's retries, the words a model quotes of it, and the question it settles.
const DECIDING = "So we decided to cap webhook retries at 3."
const DECIDED = "cap webhook retries at 3"
const CAP = "What is the webhook retry cap?"

/** The session and meetings methods on a socket, with a connection to call them. */
async function serving() {
  const served = await serveLive()
  return { ...served, db: served.bench.db, clock: served.bench.clock, peer: await greetedPeer(served.socketPath) }
}

/** Stores a finished meeting that began so many minutes after the bench's clock did, with so many lines. */
function finished(db: Db, id: string, minutes: number, lines = 0): void {
  insertMeeting(db, { id, title: `Review ${id}`, startedAt: at(minutes), keep: true })
  for (let said = 0; said < lines; said++) {
    const line = { meetingId: id, channel: "system" as const, startMs: said * 1_000, endMs: said * 1_000 + 900, text: `Line ${said}.` }
    appendMeetingLine(db, { ...line, seq: said + 1, words: null, echo: false, createdAt: at(minutes) })
  }
  setMeetingStatus(db, id, { status: "finished", endedAt: at(minutes + 30) })
}

/** Holds a meeting of two lines through the session, as a client does, and returns its id; its second line is the microphone's. */
async function held(peer: Peer, title = "Census review"): Promise<string> {
  const started = await peer.request("held", "session.start", { title, source: "transcript" })
  await peer.request("held", "session.transcriptEvent", { kind: "final", channel: "system", text: QUESTION, startMs: 5_000, endMs: 9_400 })
  await peer.request("held", "session.transcriptEvent", {
    kind: "final",
    channel: "microphone",
    text: ANSWER,
    startMs: 10_000,
    endMs: 12_000
  })
  await peer.request("held", "session.finish", {})
  return (started as { result: { meetingId: string } }).result.meetingId
}

/** Says a line in a meeting the session holds that decides the cap on retries, and returns its id; finishes it unless told not to. */
async function decidedIn(peer: Peer, finish = true): Promise<string> {
  const started = await peer.request("decided", "session.start", { title: "Retry review", source: "transcript" })
  await peer.request("decided", "session.transcriptEvent", {
    kind: "final",
    channel: "system",
    text: DECIDING,
    startMs: 5_000,
    endMs: 9_400
  })
  if (finish) await peer.request("decided", "session.finish", {})
  return (started as { result: { meetingId: string } }).result.meetingId
}

/** Reads a meeting's first stretch for decisions, the model listing the one its first line says; returns the topic it founds. */
async function readDecision(bench: Bench, meetingId: string): Promise<string> {
  const { models, secrets, providers } = modelsOver(bench, ["openai"])
  const statement: ExtractedStatement = {
    line: 1,
    quote: DECIDED,
    basis: "The meeting settles the cap.",
    speech_act: "decides",
    subject: "new",
    new_topic: CAP,
    predicate: "decision",
    value: DECIDED,
    person: "",
    date_phrase: "",
    date_iso: "",
    since_phrase: "",
    since_iso: "",
    replaces: ""
  }
  providers.openai.extractReply([JSON.stringify({ claims: [statement] })])
  // A spoken decision is never put to the verdict.
  const seams: ExtractSeams = {
    ...bench,
    models,
    extractionModel: () => servingExtractionModel(bench.db, secrets, CATALOG),
    verdictModel: () => null
  }
  const unit = { accountId: MEETINGS_ACCOUNT, source: "meeting", unitKey: `meeting:${meetingId}:0` }
  expect(await extractUnit(seams, unit, { budget: "unprompted" })).toMatchObject({ outcome: "read", stored: 1 })
  const line = { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: `transcript_segment:${meetingId}/1` }
  const quoteStart = DECIDING.indexOf(DECIDED)
  return topicIdOf({ ...line, eventSeq: readHead(bench.db, line)?.latestSeq ?? -1, quoteStart, quoteEnd: quoteStart + DECIDED.length })
}

/** What a topic is known by: its label, what its question finds, the questions kept, and what its decision is believed to be. */
function knownOf(db: Db, topic: string): unknown {
  return {
    label: readEntity(db, topic)?.label,
    named: resolveName(db, CAP),
    questions: db.all("SELECT question FROM decision_question"),
    decided: believedOf(db, { subjectId: topic, predicate: "decision" })
  }
}

/** Has a meeting's first line say who owns ENG-101, as a reading of the line would, and returns the issue's id. */
function ownerSaidIn(db: Db, meetingId: string): string {
  const issue = ensureEntity(
    db,
    { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101", type: "issue", label: "ENG-101" },
    at(0)
  )
  const owner: FactKey = { subjectId: issue, predicate: "owner" }
  const line = { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: `transcript_segment:${meetingId}/1` }
  insertClaim(db, said({ key: owner, tier: 3, value: "identity-okapi", at: at(0), object: line }))
  recomputeKey(db, owner, at(0))
  return issue
}

/** What a log holds of the meetings that were deleted. */
function deletionsIn(log: MemoryLogger): unknown[] {
  return log.records.filter((record) => record.event === "meeting_deleted")
}

describe("meetings.list", () => {
  test("answers with no meeting in a core that has held none", async () => {
    const { peer } = await serving()

    expect(await peer.request(1, "meetings.list", {})).toEqual(successOf(1, { meetings: [] }))
  })

  test("lists each meeting with its title, when it began and ended, how it stands and how many lines it holds, newest first", async () => {
    const { db, peer } = await serving()
    finished(db, "meeting-old", 0, 2)
    finished(db, "meeting-new", 90)
    insertMeeting(db, { id: "meeting-untitled", title: null, startedAt: at(45), keep: true })
    setMeetingStatus(db, "meeting-untitled", { status: "interrupted", endedAt: null })

    expect(await peer.request(1, "meetings.list", {})).toEqual(
      successOf(1, {
        meetings: [
          {
            meetingId: "meeting-new",
            title: "Review meeting-new",
            startedAt: at(90),
            endedAt: at(120),
            status: "finished",
            keep: true,
            lines: 0
          },
          { meetingId: "meeting-untitled", title: null, startedAt: at(45), endedAt: null, status: "interrupted", keep: true, lines: 0 },
          {
            meetingId: "meeting-old",
            title: "Review meeting-old",
            startedAt: at(0),
            endedAt: at(30),
            status: "finished",
            keep: true,
            lines: 2
          }
        ]
      })
    )
  })

  test("lists the meeting in session too, live or paused, and one that is not kept for as long as it runs", async () => {
    const { peer } = await serving()
    await peer.request(1, "session.start", { source: "transcript", keep: false })

    const live = await peer.request(2, "meetings.list", {})
    await peer.request(3, "session.pause", {})
    const paused = await peer.request(4, "meetings.list", {})
    await peer.request(5, "session.finish", {})

    expect(live).toMatchObject({ result: { meetings: [{ status: "live", keep: false, endedAt: null }] } })
    expect(paused).toMatchObject({ result: { meetings: [{ status: "paused", keep: false }] } })
    expect(await peer.request(6, "meetings.list", {})).toEqual(successOf(6, { meetings: [] }))
  })

  test("keeps to the limit it is given, and to the meetings that began before a moment, which is how the next page is asked for", async () => {
    const { db, peer } = await serving()
    for (const minutes of [0, 10, 20, 30, 40]) finished(db, `meeting-${minutes}`, minutes)
    const ids = async (params: object): Promise<string[]> => {
      const answer = (await peer.request(1, "meetings.list", params)) as { result: { meetings: { meetingId: string }[] } }
      return answer.result.meetings.map((meeting) => meeting.meetingId)
    }

    expect(await ids({ limit: 2 })).toEqual(["meeting-40", "meeting-30"])
    expect(await ids({ limit: 2, before: at(30) })).toEqual(["meeting-20", "meeting-10"])
    expect(await ids({ limit: 2, before: at(10) })).toEqual(["meeting-0"])
    expect(await ids({ before: at(0) })).toEqual([])
    expect(await ids({})).toHaveLength(5)
  })
})

describe("meetings.get", () => {
  test("answers with the meeting and its lines in the order of their numbers, each with its channel, its times and whether it is an echo", async () => {
    const { clock, peer } = await serving()
    const started = await peer.request(1, "session.start", { title: "Census review", source: "transcript" })
    const { meetingId } = (started as { result: { meetingId: string } }).result
    const say = (channel: string, text: string, startMs: number, endMs: number): Promise<unknown> =>
      peer.request(2, "session.transcriptEvent", { kind: "final", channel, text, startMs, endMs })
    await say("system", QUESTION, 5_000, 9_400)
    await say("microphone", "who is on call for the heron census", 5_100, 9_500)
    await say("microphone", ANSWER, 10_000, 12_000)
    clock.advance(60_000)
    await peer.request(3, "session.finish", {})

    expect(await peer.request(4, "meetings.get", { meetingId })).toEqual(
      successOf(4, {
        meeting: { meetingId, title: "Census review", startedAt: at(0), endedAt: at(1), status: "finished", keep: true, lines: 3 },
        lines: [
          { seq: 1, channel: "system", startMs: 5_000, endMs: 9_400, text: QUESTION, echo: false },
          { seq: 2, channel: "microphone", startMs: 5_100, endMs: 9_500, text: "who is on call for the heron census", echo: true },
          { seq: 3, channel: "microphone", startMs: 10_000, endMs: 12_000, text: ANSWER, echo: false }
        ]
      })
    )
  })

  test("answers with the lines stored so far of the meeting in session", async () => {
    const { peer } = await serving()
    const started = await peer.request(1, "session.start", { source: "transcript" })
    const { meetingId } = (started as { result: { meetingId: string } }).result
    await peer.request(2, "session.transcriptEvent", { kind: "final", channel: "system", text: QUESTION, startMs: 5_000, endMs: 9_400 })

    expect(await peer.request(3, "meetings.get", { meetingId })).toMatchObject({
      result: { meeting: { meetingId, status: "live", lines: 1 }, lines: [{ seq: 1, text: QUESTION }] }
    })
  })

  test("answers not_found for an id no meeting has", async () => {
    const { peer } = await serving()

    expect(await peer.request(1, "meetings.get", { meetingId: "meeting-9" })).toEqual(errorOf(1, "not_found", NO_SUCH_MEETING))
  })
})

describe("meetings.delete", () => {
  test("erases the meeting with its lines, and removes each line from the event log in the same step, leaving other meetings whole", async () => {
    const { bench, db, peer } = await serving()
    const gone = await held(peer)
    const kept = await held(peer, "Budget review")

    expect(await peer.request(1, "meetings.delete", { meetingId: gone })).toEqual(successOf(1, {}))

    expect(db.all("SELECT id FROM meeting")).toEqual([{ id: kept }])
    expect(db.all("SELECT DISTINCT meeting_id FROM meeting_segment")).toEqual([{ meeting_id: kept }])
    const ofTheMeeting = storedEvents(bench.db).filter((event) => event.objectId.includes(gone))
    expect(ofTheMeeting.map((event) => [event.op, event.payload])).toEqual([
      ["upsert", null],
      ["upsert", null],
      ["tombstone", null],
      ["tombstone", null]
    ])
    expect(storedEvents(bench.db).filter((event) => event.objectId.includes(kept) && event.payload !== null)).toHaveLength(2)
    expect(await peer.request(2, "meetings.get", { meetingId: gone })).toEqual(errorOf(2, "not_found", NO_SUCH_MEETING))
    expect(await peer.request(3, "meetings.list", {})).toMatchObject({ result: { meetings: [{ meetingId: kept, lines: 2 }] } })
  })

  test("has taken the meeting out of the search by the time it answers, and leaves the background work only the log file to empty", async () => {
    const { bench, peer } = await serving()
    const gone = await held(peer)
    await held(peer, "Budget review")
    await deriveQueued(bench)
    const found = search(bench.db, "heron").length

    await peer.request(1, "meetings.delete", { meetingId: gone })

    expect(found).toBe(2)
    expect(search(bench.db, "heron")).toHaveLength(1)
    expect(bench.db.all("SELECT DISTINCT title FROM chunk WHERE account_id = ?", MEETINGS_ACCOUNT)).toEqual([
      { title: "Budget review, 2026-10-10" }
    ])
    expect(bench.db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
    assertIndexInStep(bench.db)
  })

  test("tells every connection that asked to hear of it which meeting changed, the one that deleted it after its answer", async () => {
    const { socketPath } = await serving()
    const peer = await listeningPeer(socketPath, ["meetings.changed"])
    const other = await listeningPeer(socketPath, ["meetings.changed"])
    const meetingId = await held(await greetedPeer(socketPath))
    // The meeting began and ended: each connection has heard of it twice by now.
    for (const listener of [peer, other]) await Promise.all([listener.nextJson(), listener.nextJson()])

    const answer = await peer.request(1, "meetings.delete", { meetingId })

    expect(answer).toEqual(successOf(1, {}))
    expect(await peer.nextJson()).toEqual(eventOf("meetings.changed", { meetingId }))
    expect(await other.nextJson()).toEqual(eventOf("meetings.changed", { meetingId }))
  })

  test("tells the connection that asked to hear of it which subjects' facts changed with the meeting's lines, once and after its answer", async () => {
    const { db, socketPath } = await serving()
    const peer = await listeningPeer(socketPath, ["facts.changed"])
    const meetingId = await held(peer)
    const issue = ownerSaidIn(db, meetingId)

    const answer = await peer.request(1, "meetings.delete", { meetingId })

    expect(answer).toEqual(successOf(1, {}))
    expect(await peer.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [issue] }))
    // Had it been told twice, the second would have arrived here before this answer.
    expect(await peer.request(2, "session.get", {})).toEqual(successOf(2, { state: "idle", meetingId: null }))
  })

  test("takes the topic a spoken decision of the meeting founded with its question, and tells a connection that asked of it once, after its answer", async () => {
    const { bench, db, socketPath } = await serving()
    const peer = await listeningPeer(socketPath, ["facts.changed"])
    const meetingId = await decidedIn(peer)
    const topic = await readDecision(bench, meetingId)
    const known = knownOf(db, topic)

    const answer = await peer.request(1, "meetings.delete", { meetingId })

    expect(known).toEqual({
      label: CAP,
      named: [{ kind: "entity", entityId: topic, type: "topic" }],
      questions: [{ question: CAP }],
      decided: "number:3[10-10T09:00,open):proposed"
    })
    expect(answer).toEqual(successOf(1, {}))
    expect(await peer.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [topic] }))
    // Had it been told twice, the second would have arrived here before this answer.
    expect(await peer.request(2, "session.get", {})).toEqual(successOf(2, { state: "idle", meetingId: null }))
    expect(readEntity(db, topic)).toBeUndefined()
    expect(knownOf(db, topic)).toEqual({ label: undefined, named: [], questions: [], decided: "" })
  })

  test("tells nothing of the topic a spoken decision of the meeting in session founded when it refuses that meeting, and leaves both", async () => {
    const { bench, db, socketPath, peer } = await serving()
    const meetingId = await decidedIn(peer, false)
    const topic = await readDecision(bench, meetingId)
    const known = knownOf(db, topic)
    const listener = await listeningPeer(socketPath, ["facts.changed"])

    const refused = await peer.request(1, "meetings.delete", { meetingId })

    expect(refused).toEqual(errorOf(1, "conflict", "the meeting is in session: discard the session to erase it"))
    // Had an event been sent, it would have arrived here before this answer.
    expect(await listener.request(2, "session.get", {})).toEqual(successOf(2, { state: "live", meetingId }))
    expect(knownOf(db, topic)).toEqual(known)
    expect(known).toMatchObject({ label: CAP, questions: [{ question: CAP }] })
  })

  test("logs the deletion by the meeting's id and the number of answers that changed with it", async () => {
    const { bench, peer } = await serving()
    const gone = await held(peer)
    await held(peer, "Budget review")

    await peer.request(1, "meetings.delete", { meetingId: gone })

    expect(deletionsIn(bench.logger)).toEqual([
      { level: "info", scope: "live", event: "meeting_deleted", fields: { meetingId: gone, answers: 0 } }
    ])
  })

  test("answers not_found for an id no meeting has, changes nothing and tells nobody", async () => {
    const { socketPath, bench, peer } = await serving()
    await held(peer)
    const listener = await listeningPeer(socketPath, ["meetings.changed"])
    const before = storedEvents(bench.db)

    expect(await peer.request(1, "meetings.delete", { meetingId: "meeting-9" })).toEqual(errorOf(1, "not_found", NO_SUCH_MEETING))

    expect(storedEvents(bench.db)).toEqual(before)
    expect(deletionsIn(bench.logger)).toEqual([])
    // Had an event been sent, it would have arrived here before this answer.
    expect(await listener.request(2, "session.get", {})).toEqual(successOf(2, { state: "idle", meetingId: null }))
  })

  test("refuses the meeting in session with conflict, live or paused, and leaves it and its lines as they are", async () => {
    const { bench, db, peer } = await serving()
    const started = await peer.request(1, "session.start", { source: "transcript" })
    const { meetingId } = (started as { result: { meetingId: string } }).result
    await peer.request(2, "session.transcriptEvent", { kind: "final", channel: "system", text: QUESTION, startMs: 5_000, endMs: 9_400 })
    const refusal = errorOf(3, "conflict", "the meeting is in session: discard the session to erase it")

    const live = await peer.request(3, "meetings.delete", { meetingId })
    await peer.request(4, "session.pause", {})

    expect(live).toEqual(refusal)
    expect(await peer.request(3, "meetings.delete", { meetingId })).toEqual(refusal)
    expect(readMeeting(db, meetingId)).toMatchObject({ status: "paused", lines: 1 })
    expect(meetingLines(db, meetingId).map((line) => line.text)).toEqual([QUESTION])
    expect(deletionsIn(bench.logger)).toEqual([])
  })

  test("tells of no subject when it refuses the meeting in session, whose lines spoke of one", async () => {
    const { db, socketPath, peer } = await serving()
    const started = await peer.request(1, "session.start", { source: "transcript" })
    const { meetingId } = (started as { result: { meetingId: string } }).result
    await peer.request(2, "session.transcriptEvent", { kind: "final", channel: "system", text: QUESTION, startMs: 5_000, endMs: 9_400 })
    ownerSaidIn(db, meetingId)
    const listener = await listeningPeer(socketPath, ["facts.changed"])

    const refused = await peer.request(3, "meetings.delete", { meetingId })

    expect(refused).toEqual(errorOf(3, "conflict", "the meeting is in session: discard the session to erase it"))
    // Had an event been sent, it would have arrived here before this answer.
    expect(await listener.request(4, "session.get", {})).toEqual(successOf(4, { state: "live", meetingId }))
  })

  test("erases a meeting that was interrupted, which no session will carry on in after that", async () => {
    const { db, sessionService, peer } = await serving()
    const started = await peer.request(1, "session.start", { source: "transcript" })
    const { meetingId } = (started as { result: { meetingId: string } }).result
    sessionService.interrupt()

    expect(await peer.request(2, "meetings.delete", { meetingId })).toEqual(successOf(2, {}))

    expect(db.all("SELECT id FROM meeting")).toEqual([])
    expect(await peer.request(3, "session.start", { source: "transcript", continues: meetingId })).toEqual(
      errorOf(3, "not_found", "no meeting has the id the session was to continue")
    )
  })

  test("keeps the meeting when the log cannot take the removal of its lines: both go together or not at all", async () => {
    const { bench, db, peer } = await serving()
    const meetingId = await held(peer)
    db.exec(
      "CREATE TRIGGER refuse_removal BEFORE INSERT ON source_event WHEN NEW.op = 'tombstone' BEGIN SELECT RAISE(ABORT, 'refused'); END"
    )

    expect(await peer.request(1, "meetings.delete", { meetingId })).toEqual(
      errorOf(1, "internal", "meetings.delete failed inside the core")
    )

    expect(readMeeting(db, meetingId)).toMatchObject({ lines: 2 })
    expect(storedEvents(bench.db).map((event) => event.op)).toEqual(["upsert", "upsert"])
    expect(deletionsIn(bench.logger)).toEqual([])
  })
})

describe("the log of the meetings methods", () => {
  test("holds none of the words of a meeting, nor its title, whatever was asked of it", async () => {
    const { bench, logs, peer } = await serving()
    const meetingId = await held(peer)
    await deriveQueued(bench)

    await peer.request(1, "meetings.list", {})
    await peer.request(2, "meetings.get", { meetingId })
    await peer.request(3, "meetings.delete", { meetingId })
    await peer.request(4, "meetings.delete", { meetingId })
    await deriveQueued(bench)

    for (const log of logs) log.assertNoContent([QUESTION, ANSWER, "Census review", "heron", "okapi", "Friday"])
  })
})
