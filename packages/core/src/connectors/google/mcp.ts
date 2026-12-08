import { z } from "zod"
import type { Clock } from "../../platform/clock"
import { KurokoError } from "../../platform/errors"
import type { Http } from "../../platform/http"
import { RateLimitedError, SchemaDriftError } from "../errors"
import { readBody, replyError, send, type Reply } from "../transport"

/** The version of the Model Context Protocol each call is written in and names. */
export const MCP_PROTOCOL_VERSION = "2026-07-28"
/** The tools of Google's calendar server Kuroko may call. Each only reads; no other name is ever sent. */
export const READ_TOOLS = ["list_events"] as const
export type ReadTool = (typeof READ_TOOLS)[number]

/** Thrown before anything is sent, for a tool's name outside READ_TOOLS. */
export class ToolNotAllowedError extends KurokoError {}

/** How a call Google's server answered without its result ended, in Kuroko's own words. */
export type CalendarCallCode = "tool_error" | "admin_blocked" | "approval_needed" | "rpc_error"

/** A call Google's calendar server answered without the tool's result. Its message is Kuroko's own words: nothing Google said is in it. */
export class CalendarCallError extends KurokoError {
  constructor(readonly code: CalendarCallCode) {
    super(`Google's calendar server answered the call with ${code}`)
  }
}

/** One account's way of calling Google's calendar server: JSON-RPC over plain HTTP, one request a call and no session. */
export interface McpClient {
  /** The tool's structured result. Rejects with ToolNotAllowedError, CalendarCallError or the transport's errors. */
  call(tool: ReadTool, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<unknown>
}

export interface McpOptions {
  /** The calendar server's address: Google's own, or a stand-in's. */
  url: string
  /** Kuroko's version, which each call names to the server. */
  version: string
  /** The account's access token, asked for at each call. */
  token(signal: AbortSignal): Promise<string>
  /** Drops the token held and takes a fresh one: asked once, after a 401. */
  renew(signal: AbortSignal): Promise<string>
}

const METHOD = "tools/call"
const EVENT_STREAM = "text/event-stream"
const ALLOWED: ReadonlySet<string> = new Set(READ_TOOLS)
// What Google's servers answer a call that waits for the user's approval, from a client that declared no way of asking for one.
const APPROVAL_NEEDED = -32021
// What Google's APIs write in a 403's body for a rate or a quota that ran out, read here too though its calendar server is not
// known to send them; any other 403 is no access.
const RATE_REASONS: ReadonlySet<string> = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"])
const ADMIN_POLICY_BLOCK = "AdminPolicyBlock"

// A tool's result, read with `z.object`: a member it gains is the server growing, while a kind of result not named here is
// one Kuroko cannot read. Of a failure only its kind is read, never its words.
const resultSchema = z.object({
  isError: z.boolean().optional(),
  resultType: z.enum(["complete", "input_required"]).optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  content: z.array(z.unknown()).optional(),
  _meta: z.unknown().optional()
})
// An answer to a JSON-RPC request. An error's message is Google's own text, so only its code is read.
const answerSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.number(),
  result: resultSchema.optional(),
  error: z.object({ code: z.number() }).optional()
})
const structuredSchema = z.record(z.string(), z.unknown())
const textItemSchema = z.object({ type: z.literal("text"), text: z.string() })
const idSchema = z.object({ id: z.unknown() })
// Where Google says why a tool failed or why a 403 refused. A detail of another shape gives no reason.
const reasonSchema = z.object({ reason: z.string() }).catch({ reason: "" })
const failureSchema = z.object({ "google.com/error": z.object({ details: z.array(reasonSchema) }) })
const refusalSchema = z.object({ error: z.object({ errors: z.array(reasonSchema) }) })

export function createMcpClient(seams: { http: Http; clock: Clock }, options: McpOptions): McpClient {
  const { url, version, token, renew } = options
  let lastId = 0

  /** Sends the call once, with `accessToken` and the client's next id. */
  async function ask(
    tool: ReadTool,
    args: Readonly<Record<string, unknown>>,
    accessToken: string,
    signal: AbortSignal
  ): Promise<{ reply: Reply; id: number }> {
    lastId += 1
    const id = lastId
    // No capability is declared: a call that waits for the user's approval is answered with an error, and no prompt is shown.
    const meta = {
      "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientInfo": { name: "Kuroko", version }
    }
    const body = JSON.stringify({ jsonrpc: "2.0", id, method: METHOD, params: { name: tool, arguments: args, _meta: meta } })
    const headers = {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: `application/json, ${EVENT_STREAM}`,
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
      // Google's servers refuse a call whose method and tool these two do not repeat, before they look at its token.
      "mcp-method": METHOD,
      "mcp-name": tool
    }
    return { reply: await send(seams, { url, method: "POST", headers, body }, signal), id }
  }

  return {
    async call(tool, args, signal) {
      // Checked at run time as well, since a caller may hold the name as any text: the message names the tools there are
      // instead of repeating it.
      if (!ALLOWED.has(tool)) {
        throw new ToolNotAllowedError(
          `no tool of that name may be called on Google's calendar server; those that may are: ${READ_TOOLS.join(", ")}`
        )
      }
      const first = await ask(tool, args, await token(signal), signal)
      // A token can stop working before its time, so it is renewed once: a second 401 is the grant's refusal.
      const answered = first.reply.status === 401 ? await ask(tool, args, await renew(signal), signal) : first
      return resultOf(answered.reply, answered.id)
    }
  }
}

/** The tool's structured result a reply carries, or the typed error the reply stands for. Its status is read before its body. */
function resultOf(reply: Reply, id: number): Record<string, unknown> {
  // Google words a rate or a quota that ran out in a 403's body, which by its status alone would read as no access.
  if (reply.limited === null && rateRefusal(reply)) throw new RateLimitedError(null)
  const failure = replyError(reply)
  if (failure !== null) throw failure
  const answer = readBody({ ...reply, body: answerText(reply, id) }, answerSchema)
  if (answer.id !== id) throw new SchemaDriftError("id")
  if (answer.error !== undefined) throw new CalendarCallError(answer.error.code === APPROVAL_NEEDED ? "approval_needed" : "rpc_error")
  const { result } = answer
  if (result === undefined) throw new SchemaDriftError("result")
  if (result.isError === true) throw new CalendarCallError(blockedByAdmin(result._meta) ? "admin_blocked" : "tool_error")
  if (result.resultType === "input_required") throw new CalendarCallError("approval_needed")
  return result.structuredContent ?? structuredText(result.content)
}

/** Whether a reply is a 403 whose body names a rate or a quota that ran out, in the form Google's APIs write one. */
function rateRefusal(reply: Reply): boolean {
  if (reply.status !== 403) return false
  const refusal = refusalSchema.safeParse(jsonOrNothing(reply.body))
  return refusal.success && refusal.data.error.errors.some(({ reason }) => RATE_REASONS.has(reason))
}

/**
 * The answer's text: the body, or of an event stream the data of the first event whose object has the request's id.
 * SchemaDriftError at `id` for a stream with none.
 */
function answerText(reply: Reply, id: number): string {
  if (!isEventStream(reply.headers.get("content-type"))) return reply.body
  const text = eventData(reply.body).find((data) => idSchema.safeParse(jsonOrNothing(data)).data?.id === id)
  if (text === undefined) throw new SchemaDriftError("id")
  return text
}

/** Whether a content type names an event stream, whatever its parameters. */
function isEventStream(contentType: string | null): boolean {
  return contentType?.split(";")[0]?.trim().toLowerCase() === EVENT_STREAM
}

/**
 * The data of each event of a stream, in order: its `data` lines joined by a line break, as a browser reads them. An event
 * that no empty line closes never ended, and is none.
 */
function eventData(stream: string): string[] {
  const lines = stream.split(/\r\n|\r|\n/)
  // What follows the last line break is no whole line.
  lines.pop()
  const events: string[] = []
  let data: string[] = []
  for (const line of lines) {
    if (line === "") {
      if (data.length > 0) events.push(data.join("\n"))
      data = []
    } else if (line === "data" || line.startsWith("data:")) {
      const value = line.slice("data:".length)
      data.push(value.startsWith(" ") ? value.slice(1) : value)
    }
  }
  return events
}

/** The structured result a result writes as the text of its first item, where it gives none of its own; SchemaDriftError otherwise. */
function structuredText(content: unknown[] | undefined): Record<string, unknown> {
  const item = textItemSchema.safeParse(content?.[0])
  const structured = structuredSchema.safeParse(item.success ? jsonOrNothing(item.data.text) : undefined)
  if (!structured.success) throw new SchemaDriftError("result.content.0.text")
  return structured.data
}

/** Whether the reasons Google gives for a tool's failure name an administrator's policy. */
function blockedByAdmin(meta: unknown): boolean {
  const told = failureSchema.safeParse(meta)
  return told.success && told.data["google.com/error"].details.some(({ reason }) => reason === ADMIN_POLICY_BLOCK)
}

/** A text read as JSON; undefined for one that is none. */
function jsonOrNothing(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text, which is Google's: what is no JSON is read as nothing, and none of it is kept.
    return undefined
  }
}
