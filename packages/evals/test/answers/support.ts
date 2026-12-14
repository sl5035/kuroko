import type { LlmEvent, LlmUsage, ModelRunner, RoleRequest } from "@kuroko/core/bench"
import type { FakeClock } from "@kuroko/core/testing"
import type { Excerpt, TrackerItem } from "../../src/answers/evidence"
import { CHECK_INSTRUCTIONS } from "../../src/answers/prompt"

/** A call as the made-up runner was sent it. */
export interface Call {
  role: string
  request: RoleRequest
}

/** What the made-up runner makes of a call: a reply with what it used and how long it took, or a failure in its place. */
export type MadeUpReply = { text: string; usage?: Partial<LlmUsage> | null; ms?: number } | { fail: Error }

const NO_USAGE: LlmUsage = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }

/** A model runner whose replies the test writes, and that keeps every call it was sent. A reply's time passes on the test's clock. */
export class MadeUpRunner implements ModelRunner {
  readonly calls: Call[] = []

  constructor(
    private readonly reply: (call: Call, number: number) => MadeUpReply,
    private readonly clock?: FakeClock
  ) {}

  async *stream(role: string, request: RoleRequest): AsyncGenerator<LlmEvent, void, void> {
    const call = { role, request }
    this.calls.push(call)
    const reply = this.reply(call, this.calls.length)
    if ("fail" in reply) throw reply.fail
    this.clock?.advance(reply.ms ?? 0)
    yield { type: "text", text: reply.text }
    yield { type: "end", usage: reply.usage === null ? null : { ...NO_USAGE, ...reply.usage }, stop: "complete" }
  }

  embed(): Promise<Float32Array[]> {
    return Promise.reject(new Error("the made-up runner embeds nothing"))
  }

  embedding(): null {
    return null
  }
}

/** Whether a call puts a draft to the model that checks it. */
export function isCheck({ request }: Call): boolean {
  return request.system === CHECK_INSTRUCTIONS
}

/** The one message a call sends. */
export function messageOf({ request }: Call): string {
  return request.messages.map(({ text }) => text).join("\n")
}

export function answerReply(answer: string, sources: string[] = ["E1"]): string {
  return JSON.stringify({ answer, sources, not_recorded: false })
}

export const NOT_RECORDED_REPLY = JSON.stringify({ answer: "", sources: [], not_recorded: true })
export const SUPPORTED_REPLY = JSON.stringify({ supported: true })
export const UNSUPPORTED_REPLY = JSON.stringify({ supported: false })

/** The record of changes the core writes at the end of an issue's text: every day in it is a day of the histories below. */
export const WRITTEN_HISTORY = [
  "History:",
  "2026-10-06: status Todo → In Progress",
  "2026-10-11: assignee Theo Brandt → Maya Okafor",
  "2026-10-14: status In Progress → Todo",
  "2026-10-19: assignee Maya Okafor → Sam Whitlock"
]

/** An issue's text as the core writes it, up to its line of fields. */
export const ISSUE_AS_IT_STANDS = "Launch checklist\nTick every box before the launch.\nStatus: Todo · Assignee: Sam Whitlock"

/** Two excerpts: a stretch of a channel that holds two messages, and an issue with the record of its changes. */
export const EXCERPTS: Excerpt[] = [
  {
    chunkId: "chunk-launch-0",
    source: "slack",
    title: "#launch, 2026-10-02 08:00",
    ts: "2026-10-02T08:05:00.000Z",
    text: "Ada Quill (2026-10-02 08:00): Ravi owns the launch checklist.\nRavi Moss (2026-10-02 08:05): Confirmed.",
    objectIds: ["message:C09/1.000000", "message:C09/2.000000"]
  },
  {
    chunkId: "chunk-ops-7-0",
    source: "linear",
    title: "OPS-7 Launch checklist",
    ts: "2026-10-21T12:30:00.000Z",
    text: [ISSUE_AS_IT_STANDS, ...WRITTEN_HISTORY].join("\n"),
    objectIds: ["issue:OPS-7"]
  }
]

/** An issue whose owners, oldest first, are not in alphabetical order, and whose first status came back. */
export const ITEMS: TrackerItem[] = [
  {
    source: "linear",
    objectId: "issue:OPS-7",
    key: "OPS-7",
    type: "issue",
    fields: [
      {
        name: "owner",
        values: [
          { text: "Theo Brandt", from: "2026-10-03", until: "2026-10-11" },
          { text: "Maya Okafor", from: "2026-10-11", until: "2026-10-19" },
          { text: "Sam Whitlock", from: "2026-10-19", until: null }
        ]
      },
      {
        name: "status",
        values: [
          { text: "Todo", from: "2026-10-03", until: "2026-10-06" },
          { text: "In Progress", from: "2026-10-06", until: "2026-10-14" },
          { text: "Todo", from: "2026-10-14", until: null }
        ]
      }
    ]
  }
]

/** Every day the histories above name, and the record of changes in the issue's text: none of them is a day an excerpt is dated. */
export const HISTORY_DAYS = ["2026-10-03", "2026-10-06", "2026-10-11", "2026-10-14", "2026-10-19"]
