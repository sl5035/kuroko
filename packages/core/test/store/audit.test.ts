import { JSON_RPC_SUCCESS_RESPONSE_SCHEMA, METHODS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { auditHandlers } from "../../src/server/audit"
import { readsSince, sendsSince } from "../../src/store/audit"
import { codeId } from "../../src/store/code"
import {
  deleteChunksFrom,
  deleteMeeting,
  insertAnswer,
  insertMeeting,
  insertModelCall,
  insertSttUsage,
  recordReads,
  setAccountStatus,
  showAnswer,
  writeChunk,
  type Db,
  type ModelCall,
  type SttUsage
} from "../../src/store/index"
import { chunkOf } from "../index/support"
import { ACCOUNT, afterMs, at, MINUTE, openBench } from "../ingest/support"
import { greetedPeer, serveRpc } from "../server/support"

// The time the sends and the reads are counted from, and the millisecond before it.
const SINCE = at(10)
const JUST_BEFORE = afterMs(10 * MINUTE - 1)
const QUESTION = "Who owns the billing migration now?"

/** A call of the fast answer model that went well, made at `since`; `fields` says what is otherwise. */
function call(fields: Partial<ModelCall> = {}): ModelCall {
  return {
    id: "call-a",
    role: "answer.fast",
    provider: "openai",
    model: "made-up-wombat-2",
    inputTokens: 1_000,
    cachedTokens: 0,
    outputTokens: 50,
    costUsd: 0.003,
    firstTokenMs: 300,
    totalMs: 900,
    outcome: "ok",
    errorCode: null,
    at: SINCE,
    purposeRef: null,
    budget: "asked",
    ...fields
  }
}

/** Keeps one call for each set of fields, each under an id of its own. */
function keepCalls(db: Db, ...calls: Partial<ModelCall>[]): void {
  calls.forEach((fields, index) => insertModelCall(db, call({ id: `call-${index + 1}`, ...fields })))
}

/** Keeps a closed stream of Deepgram's for each set of fields, of the system's sound and opened at `since` unless they say otherwise. */
function keepStreams(db: Db, ...streams: Partial<SttUsage>[]): void {
  streams.forEach((fields, index) => {
    const stream: SttUsage = {
      id: `stream-${index + 1}`,
      meetingId: null,
      channel: "system",
      provider: "deepgram",
      model: "nova-3",
      openedAt: SINCE,
      openMs: 60_000,
      audioMs: 45_000,
      keyterms: false,
      costUsd: 0.0036,
      closed: true
    }
    insertSttUsage(db, { ...stream, ...fields })
  })
}

/** Keeps a chunk of the bench's account for each id, a document of Drive titled after its id. */
function keepChunks(db: Db, ...ids: string[]): void {
  for (const id of ids) writeChunk(db, chunkOf(`${id} holds a made-up sentence.`))
}

/** An excerpt as the reads give one that is there: a document of Drive titled after its id. */
function excerpt(id: string): { source: string; title: string } {
  return { source: "gdrive", title: id }
}

describe("sendsSince", () => {
  test("counts a call made at the moment it counts from, and not one made the millisecond before", () => {
    const { db } = openBench()
    keepCalls(db, { at: SINCE }, { at: JUST_BEFORE })

    expect(sendsSince(db, SINCE).models).toEqual([{ provider: "openai", role: "answer.fast", calls: 1, failed: 0, lastAt: SINCE }])
  })

  test("leaves out a call an open breaker turned away, which was sent nowhere", () => {
    const { db } = openBench()
    keepCalls(db, {}, { outcome: "error", errorCode: "breaker_open", at: at(11) })

    expect(sendsSince(db, SINCE).models).toEqual([{ provider: "openai", role: "answer.fast", calls: 1, failed: 0, lastAt: SINCE }])
  })

  test("counts the calls of each provider and role, those that did not end well as failed, with when the last was made", () => {
    const { db } = openBench()
    keepCalls(
      db,
      { at: at(11) },
      { outcome: "error", errorCode: "unavailable", at: at(14) },
      { outcome: "timeout", errorCode: "first_token", at: at(12) },
      { outcome: "stalled", at: at(13) },
      { outcome: "cancelled", at: at(13) },
      { role: "embed", model: "made-up-numbat-embedding", at: at(15) },
      { provider: "anthropic", role: "answer.fast", model: "made-up-quoll-1", outcome: "error", errorCode: "auth", at: at(16) }
    )

    expect(sendsSince(db, SINCE).models).toEqual([
      { provider: "anthropic", role: "answer.fast", calls: 1, failed: 1, lastAt: at(16) },
      { provider: "openai", role: "answer.fast", calls: 5, failed: 4, lastAt: at(14) },
      { provider: "openai", role: "embed", calls: 1, failed: 0, lastAt: at(15) }
    ])
  })

  test("sums the streams of each provider and channel opened at the moment it counts from or later, and counts those sent key terms", () => {
    const { db } = openBench()
    keepStreams(
      db,
      { audioMs: 45_000, keyterms: true, openedAt: at(11) },
      { audioMs: 30_000, openedAt: at(12) },
      { channel: "microphone", audioMs: 12_000, openedAt: SINCE },
      { audioMs: 99_000, keyterms: true, openedAt: JUST_BEFORE }
    )

    expect(sendsSince(db, SINCE).speech).toEqual([
      { provider: "deepgram", channel: "microphone", streams: 1, audioMs: 12_000, keyterms: 0, lastAt: SINCE },
      { provider: "deepgram", channel: "system", streams: 2, audioMs: 75_000, keyterms: 1, lastAt: at(12) }
    ])
  })

  test("says nothing was sent when no call was made and no stream opened", () => {
    const { db } = openBench()

    expect(sendsSince(db, SINCE)).toEqual({ models: [], speech: [] })
  })
})

describe("readsSince", () => {
  test("makes one entry of an answer's reads made at two moments, as its slow path would make them, counting every one", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff", "design")
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner", "kickoff"] })
    recordReads(db, { at: at(12), actor: "answer", purposeRef: "answer-1", chunkIds: ["design"] })

    expect(readsSince(db, SINCE, 50)).toEqual([
      {
        at: at(11),
        actor: "answer",
        purposeRef: "answer-1",
        question: null,
        reads: 3,
        excerpts: [excerpt("owner"), excerpt("kickoff"), excerpt("design")]
      }
    ])
  })

  test("lists a chunk read twice as one excerpt, where it was first read, and counts both reads", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff")
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["kickoff", "owner"] })
    recordReads(db, { at: at(12), actor: "answer", purposeRef: "answer-1", chunkIds: ["kickoff"] })

    const [read] = readsSince(db, SINCE, 50)

    expect(read).toMatchObject({ reads: 3, excerpts: [excerpt("kickoff"), excerpt("owner")] })
  })

  test("gives a chunk that is gone as neither source nor title, and the others as they stand", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff")
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner", "kickoff"] })
    deleteChunksFrom(db, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:owner" }, 0)

    const [read] = readsSince(db, SINCE, 50)

    expect(read?.excerpts).toEqual([{ source: null, title: null }, excerpt("kickoff")])
  })

  test("names lines of code by their file as the copy holds it, and gives lines whose copy has gone as neither source nor title", () => {
    const { db } = openBench()
    keepChunks(db, "owner")
    const lines = (blob: string): string => codeId({ accountId: ACCOUNT, repositoryId: "7001", blob: blob.repeat(40), from: 4, to: 9 })
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner", lines("a"), lines("b")] })
    const held = {
      title: "src/limits.ts:4-9",
      url: "https://github.example/made-up",
      text: "",
      visibility: "private" as const,
      committedAt: SINCE
    }

    const [read] = readsSince(db, SINCE, 50, { open: ({ blob }) => (blob === "a".repeat(40) ? held : undefined) })

    expect(read).toMatchObject({
      reads: 3,
      excerpts: [excerpt("owner"), { source: "github", title: "src/limits.ts:4-9" }, { source: null, title: null }]
    })
  })

  // An account is marked so as it is asked to go, and keeps its chunks until its removal reaches them: none of them is read.
  test("gives every chunk of an account on its way out as gone", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff")
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner", "kickoff"] })
    setAccountStatus(db, ACCOUNT, "disconnected")

    const [read] = readsSince(db, SINCE, 50)

    expect(read).toMatchObject({
      reads: 2,
      excerpts: [
        { source: null, title: null },
        { source: null, title: null }
      ]
    })
  })

  test("gives the question of the answer the reads were for while it is kept, and none once it went with its meeting", () => {
    const { db } = openBench()
    keepChunks(db, "owner")
    insertMeeting(db, { id: "meeting-1", title: "Billing sync", startedAt: at(10), keep: false })
    insertAnswer(db, { id: "answer-1", meetingId: "meeting-1", askedAt: at(11), trigger: "typed", question: QUESTION, promptVersion: "p1" })
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner"] })

    const whileKept = readsSince(db, SINCE, 50)
    deleteMeeting(db, "meeting-1")
    const onceErased = readsSince(db, SINCE, 50)

    expect(whileKept.map(({ question }) => question)).toEqual([QUESTION])
    expect(onceErased.map(({ question, reads }) => ({ question, reads }))).toEqual([{ question: null, reads: 1 }])
  })

  test("gives no question for an answer prepared before anyone asked until it is shown, and gives it once it is", () => {
    const { db } = openBench()
    keepChunks(db, "owner")
    insertMeeting(db, { id: "meeting-1", title: "Billing sync", startedAt: at(10), keep: false })
    insertAnswer(db, {
      id: "answer-1",
      meetingId: "meeting-1",
      askedAt: at(11),
      trigger: "suggested",
      question: QUESTION,
      promptVersion: "p1"
    })
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner"] })

    const whileHidden = readsSince(db, SINCE, 50)
    showAnswer(db, "answer-1", at(12))
    const onceShown = readsSince(db, SINCE, 50)

    expect(whileHidden.map(({ question, reads }) => ({ question, reads }))).toEqual([{ question: null, reads: 1 }])
    expect(onceShown.map(({ question }) => question)).toEqual([QUESTION])
  })

  test("makes an entry of each moment an actor read at for no purpose, and of each actor", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff")
    recordReads(db, { at: at(11), actor: "dev.checkLine", purposeRef: null, chunkIds: ["owner"] })
    recordReads(db, { at: at(12), actor: "dev.checkLine", purposeRef: null, chunkIds: ["owner", "kickoff"] })
    recordReads(db, { at: at(12), actor: "made-up-reader", purposeRef: null, chunkIds: ["kickoff"] })

    expect(readsSince(db, SINCE, 50)).toEqual([
      { at: at(12), actor: "made-up-reader", purposeRef: null, question: null, reads: 1, excerpts: [excerpt("kickoff")] },
      { at: at(12), actor: "dev.checkLine", purposeRef: null, question: null, reads: 2, excerpts: [excerpt("owner"), excerpt("kickoff")] },
      { at: at(11), actor: "dev.checkLine", purposeRef: null, question: null, reads: 1, excerpts: [excerpt("owner")] }
    ])
  })

  test("keeps each entry's excerpts its own among reads that come between: of another purpose, and of another actor for the same one", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff", "design", "notes")
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner"] })
    recordReads(db, { at: at(12), actor: "answer", purposeRef: "answer-2", chunkIds: ["kickoff"] })
    recordReads(db, { at: at(13), actor: "made-up-reader", purposeRef: "answer-1", chunkIds: ["design"] })
    recordReads(db, { at: at(14), actor: "answer", purposeRef: "answer-1", chunkIds: ["notes"] })

    expect(readsSince(db, SINCE, 50)).toEqual([
      { at: at(11), actor: "answer", purposeRef: "answer-1", question: null, reads: 2, excerpts: [excerpt("owner"), excerpt("notes")] },
      { at: at(13), actor: "made-up-reader", purposeRef: "answer-1", question: null, reads: 1, excerpts: [excerpt("design")] },
      { at: at(12), actor: "answer", purposeRef: "answer-2", question: null, reads: 1, excerpts: [excerpt("kickoff")] }
    ])
  })

  test("lists the entry read last first, by the latest of its reads, at most as many as asked", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff")
    recordReads(db, { at: at(11), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner"] })
    recordReads(db, { at: at(12), actor: "answer", purposeRef: "answer-2", chunkIds: ["kickoff"] })
    recordReads(db, { at: at(13), actor: "answer", purposeRef: "answer-1", chunkIds: ["kickoff"] })
    recordReads(db, { at: at(14), actor: "answer", purposeRef: "answer-3", chunkIds: ["owner"] })

    const purposes = (limit: number): (string | null)[] => readsSince(db, SINCE, limit).map(({ purposeRef }) => purposeRef)

    expect(purposes(50)).toEqual(["answer-3", "answer-1", "answer-2"])
    expect(purposes(2)).toEqual(["answer-3", "answer-1"])
  })

  // A clock set back stamps a later read with an earlier time: what is counted and listed goes by the stamps all the same.
  test("goes by each read's own time where the clock was set back between reads", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff", "design")
    recordReads(db, { at: at(12), actor: "dev.checkLine", purposeRef: null, chunkIds: ["owner"] })
    recordReads(db, { at: at(11), actor: "dev.checkLine", purposeRef: null, chunkIds: ["kickoff"] })
    recordReads(db, { at: at(12), actor: "dev.checkLine", purposeRef: null, chunkIds: ["design"] })
    recordReads(db, { at: at(12), actor: "answer", purposeRef: "answer-1", chunkIds: ["owner"] })
    recordReads(db, { at: JUST_BEFORE, actor: "answer", purposeRef: "answer-1", chunkIds: ["kickoff"] })
    recordReads(db, { at: at(13), actor: "answer", purposeRef: "answer-1", chunkIds: ["design"] })

    expect(readsSince(db, SINCE, 50)).toEqual([
      { at: at(12), actor: "answer", purposeRef: "answer-1", question: null, reads: 2, excerpts: [excerpt("owner"), excerpt("design")] },
      { at: at(12), actor: "dev.checkLine", purposeRef: null, question: null, reads: 2, excerpts: [excerpt("owner"), excerpt("design")] },
      { at: at(11), actor: "dev.checkLine", purposeRef: null, question: null, reads: 1, excerpts: [excerpt("kickoff")] }
    ])
  })

  test("counts the reads made at the moment it reads from, and not those made the millisecond before", () => {
    const { db } = openBench()
    keepChunks(db, "owner", "kickoff")
    recordReads(db, { at: JUST_BEFORE, actor: "answer", purposeRef: "answer-1", chunkIds: ["owner"] })
    recordReads(db, { at: SINCE, actor: "answer", purposeRef: "answer-1", chunkIds: ["kickoff"] })
    recordReads(db, { at: JUST_BEFORE, actor: "answer", purposeRef: "answer-2", chunkIds: ["owner"] })

    expect(readsSince(db, SINCE, 50)).toEqual([
      { at: SINCE, actor: "answer", purposeRef: "answer-1", question: null, reads: 1, excerpts: [excerpt("kickoff")] }
    ])
  })
})

describe("audit.reads, asked over a socket", () => {
  test("answers with the 50 entries read last when the caller names no limit", async () => {
    const { db } = openBench()
    keepChunks(db, "owner")
    for (let answer = 1; answer <= 51; answer++) {
      recordReads(db, { at: at(11), actor: "answer", purposeRef: `answer-${answer}`, chunkIds: ["owner"] })
    }
    const { socketPath } = await serveRpc(auditHandlers({ db, code: { open: () => undefined } }))
    const peer = await greetedPeer(socketPath)

    const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request(1, "audit.reads", { since: SINCE }))

    const { reads } = METHODS["audit.reads"].result.parse(result)
    expect(reads.map(({ purposeRef }) => purposeRef)).toEqual(Array.from({ length: 50 }, (_, index) => `answer-${51 - index}`))
  })
})
