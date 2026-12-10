import { SECRET_VALUE_SCHEMA } from "@kuroko/protocol"
import { expect } from "vitest"
import { type LlmEvent, ProviderError, type ProviderFailure, type ProviderName } from "../../src/models/types"
import { createAllowList } from "../../src/platform/http"
import { createTestPlatform, type RecordedExchange, type RecordedHttp, type TestPlatform } from "../../src/testing/index"

/** One event of a provider's stream as it is on the wire: its type, and whatever else that type of event carries. */
export interface WireEvent {
  type: string
  [field: string]: unknown
}

/** A key no provider ever issued. Every adapter under test is handed this one, so that wherever it turns up it can be told. */
export const API_KEY = "sk-made-up-4c1d9e7a02b658f3"

/** A made-up key that holds every character the protocol's rule for a key lets one hold. */
export function keyOfEveryCharacter(): string {
  const characters = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code))
  return `sk-${characters.filter((character) => SECRET_VALUE_SCHEMA.safeParse(`k${character}k`).success).join("")}-made-up`
}

/** The doubles an adapter is tested on: the network plays the recordings back, and only the given hosts may be asked. */
export function benchFor(hosts: readonly string[], recordings: RecordedExchange[] = []): TestPlatform {
  return createTestPlatform({ allowList: createAllowList([...hosts]), recordings })
}

/** A stream of server-sent events as a provider writes it: each event under the name of its type, closed by an empty line. */
export function sse(events: readonly WireEvent[]): string {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")
}

/** A recording of a POST that is answered with a stream, given as it is on the wire: a test can then end one badly. */
export function streamedAs(url: string, body: string): RecordedExchange {
  return { request: { method: "POST", url }, response: { status: 200, headers: { "content-type": "text/event-stream" }, body } }
}

/** A recording of a POST that is answered with a stream of events. */
export function streamed(url: string, events: readonly WireEvent[]): RecordedExchange {
  return streamedAs(url, sse(events))
}

/** A recording of a POST that is answered with JSON, under any status. */
export function answered(url: string, status: number, body: unknown, headers: Record<string, string> = {}): RecordedExchange {
  return {
    request: { method: "POST", url },
    response: { status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }
  }
}

/** A recording of a GET, which carries no body, answered with JSON under any status. */
export function answeredGet(url: string, status: number, body: unknown, headers: Record<string, string> = {}): RecordedExchange {
  return { ...answered(url, status, body, headers), request: { method: "GET", url } }
}

/** Reads a reply to its end. */
export async function eventsOf(reply: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const events: LlmEvent[] = []
  for await (const event of reply) events.push(event)
  return events
}

/** Reads a reply that is expected to fail: the events that came before it did, and what it failed with. */
export async function failedReply(reply: AsyncIterable<LlmEvent>): Promise<{ events: LlmEvent[]; error: unknown }> {
  const events: LlmEvent[] = []
  try {
    for await (const event of reply) events.push(event)
  } catch (error) {
    return { events, error }
  }
  throw new Error(`the reply ended after ${events.length} events without failing`)
}

/** What a call rejects with; fails the test when it resolves. */
export async function failureOf(call: Promise<unknown>): Promise<unknown> {
  const settled = await call.then(
    () => ({ resolved: true }) as const,
    (error: unknown) => ({ resolved: false, error }) as const
  )
  if (settled.resolved) throw new Error("the call resolved where it was expected to fail")
  return settled.error
}

/** What a call throws at once; fails the test when it returns. */
export function thrownBy(call: () => unknown): unknown {
  try {
    call()
  } catch (error) {
    return error
  }
  throw new Error("the call returned where it was expected to throw")
}

/** The bodies of the requests the network double kept, in order, read as the JSON they were sent as. */
export function bodiesOf(http: RecordedHttp): unknown[] {
  return http.requests.map((request): unknown => JSON.parse(request.body))
}

/**
 * Checks that a failure is a provider's, of this kind, with this status and this wait, and that it holds nothing more:
 * its message is made of those alone, and it keeps no cause that could quote what was sent or said.
 */
export function expectProviderError(
  error: unknown,
  expected: { provider: ProviderName; failure: ProviderFailure; status?: number; retryAfterMs?: number }
): void {
  expect(error).toBeInstanceOf(ProviderError)
  if (!(error instanceof ProviderError)) return
  const { provider, failure, status, retryAfterMs, cause, message } = error
  expect({ provider, failure, status, retryAfterMs, cause }).toEqual({
    status: undefined,
    retryAfterMs: undefined,
    ...expected,
    cause: undefined
  })
  expect(message).toBe(`${provider} call failed: ${failure}${status === undefined ? "" : ` (HTTP ${status})`}`)
}
