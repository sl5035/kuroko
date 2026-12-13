import { describe, expect, test } from "vitest"
import { NOTE_INSTRUCTIONS, NOTE_SCHEMA } from "../../src/ingest/notes"
import { CassetteError, recording, requestKey } from "../../src/models/cassette"
import { ProviderError, type LlmRequest } from "../../src/models/types"
import { FakeClock, recordedNotes, ScriptedLlm, UnscriptedCallError, type ReplyStep } from "../../src/testing/index"
import { eventsOf, failureOf } from "../models/support"

// A reading of a made-up excerpt as the core's runner hands it to a provider.
const LUNCH: LlmRequest = {
  model: "made-up-wombat-mini",
  system: NOTE_INSTRUCTIONS,
  messages: [{ role: "user", text: "#lunch\nPriya Raman (2026-10-10 11:58): We settled on noon for the team lunch." }],
  effort: "none",
  maxOutputTokens: 600,
  jsonSchema: NOTE_SCHEMA
}
const SETTLED = '{"statements":[{"says":"The team lunch is at noon.","answers":"When is the team lunch?"}]}'
const NOTHING = '{"statements":[]}'

/** The lines a cassette keeps of these calls to a provider whose replies are scripted in this order. */
async function recorded(calls: { request: LlmRequest; reply: ReplyStep[] }[]): Promise<string[]> {
  const source = new ScriptedLlm({ clock: new FakeClock(0) })
  for (const { reply } of calls) source.noteReply(reply)
  const lines: string[] = []
  const provider = recording(source, (line) => lines.push(line))
  for (const { request } of calls) await eventsOf(provider.stream(request))
  return lines
}

/** A scripted provider whose readings for search are answered from the lines. */
function replayed(lines: readonly string[]): ScriptedLlm {
  return new ScriptedLlm({ clock: new FakeClock(0) }).noteReplyAlways(recordedNotes(lines))
}

describe("recordedNotes", () => {
  test("answers a reading with the reply recorded for the same request: its text, what it used and why it stopped", async () => {
    const cut = {
      request: { ...LUNCH, maxOutputTokens: 4_000 },
      reply: ['{"statements":', { end: { stop: "length" as const, outputTokens: 4_000 } }]
    }
    const lines = await recorded([
      { request: LUNCH, reply: [SETTLED, { end: { inputTokens: 900, cachedInputTokens: 0, outputTokens: 31 } }] },
      cut
    ])

    const llm = replayed(lines)

    expect(await eventsOf(llm.stream(LUNCH))).toEqual([
      { type: "text", text: SETTLED },
      { type: "end", usage: { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 31 }, stop: "complete" }
    ])
    expect(await eventsOf(llm.stream(cut.request))).toEqual([
      { type: "text", text: '{"statements":' },
      { type: "end", usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 4_000 }, stop: "length" }
    ])
  })

  test("gives each of the same requests the next reply recorded for it, and fails one with none left, naming no excerpt", async () => {
    const lines = await recorded([
      { request: LUNCH, reply: [SETTLED] },
      { request: LUNCH, reply: [NOTHING] }
    ])
    const llm = replayed(lines)

    const first = await eventsOf(llm.stream(LUNCH))
    const second = await eventsOf(llm.stream(LUNCH))
    const third = await failureOf(eventsOf(llm.stream(LUNCH)))

    expect(first[0]).toEqual({ type: "text", text: SETTLED })
    expect(second[0]).toEqual({ type: "text", text: NOTHING })
    expect(third).toBeInstanceOf(UnscriptedCallError)
    expect((third as Error).message).toBe(
      `the recording has no unused reply for the request ${requestKey(LUNCH)} to the model made-up-wombat-mini`
    )
  })

  test("answers no request but the one recorded: another excerpt, another room or another model is not", async () => {
    const llm = replayed(await recorded([{ request: LUNCH, reply: [SETTLED] }]))
    const others: LlmRequest[] = [
      { ...LUNCH, messages: [{ role: "user", text: "#lunch\nPriya Raman (2026-10-10 11:58): We settled on one for the team lunch." }] },
      { ...LUNCH, maxOutputTokens: 4_000 },
      { ...LUNCH, model: "made-up-wombat-large" }
    ]

    for (const other of others) expect(await failureOf(eventsOf(llm.stream(other)))).toBeInstanceOf(UnscriptedCallError)
    expect((await eventsOf(llm.stream(LUNCH)))[0]).toEqual({ type: "text", text: SETTLED })
  })

  test("refuses, as it is built, a line that is no reply a reading got: a failure, an embedding, a call of a tool, or no JSON", async () => {
    const failed = new ScriptedLlm({ clock: new FakeClock(0) }).noteReply([{ fail: new ProviderError("openai", "unavailable", 503) }])
    const failures: string[] = []
    await failureOf(eventsOf(recording(failed, (line) => failures.push(line)).stream(LUNCH)))
    const embedding = new ScriptedLlm({ clock: new FakeClock(0) })
    const embeddings: string[] = []
    await recording(embedding, (line) => embeddings.push(line)).embed?.({
      model: "made-up",
      dimensions: 4,
      texts: ["noon"],
      purpose: "document"
    })
    const [reply = ""] = await recorded([{ request: LUNCH, reply: [SETTLED] }])
    const call = { type: "tool_call", call: { id: "call_1", name: "search", input: {} } }
    const calling = JSON.stringify({ ...JSON.parse(reply), events: [call, { type: "end", usage: null, stop: "complete" }] })

    expect(failures).toHaveLength(1)
    expect(embeddings).toHaveLength(1)
    for (const [line, number] of [
      [failures[0] ?? "", 1],
      [embeddings[0] ?? "", 1],
      [calling, 1]
    ] as const)
      expect(() => recordedNotes([line])).toThrow(new CassetteError(`line ${number} of the recording is no reply a reading for search got`))
    expect(() => recordedNotes([reply, "", "{not json"])).toThrow(new CassetteError("line 3 of the cassette is not JSON"))
  })
})
