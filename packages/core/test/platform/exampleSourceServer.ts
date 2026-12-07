import { once } from "node:events"
import http from "node:http"
import { onTestFinished } from "vitest"
import { z } from "zod"
import { loadRecordedSource, type RecordedResponse } from "../../src/testing/index"
import { portOf } from "./support"

/** The token the stand-in for the example source takes: made up, and of no vendor's form. */
export const EXAMPLE_TOKEN = "made-up-token"

// What the stand-in reads of a page of the feed, and of each of its items: the item's id, and when it changed.
const pageSchema = z.object({ items: z.array(z.unknown()) })
const itemSchema = z.object({ id: z.string(), changedAt: z.string() })

/**
 * The example source on a port of this Mac, answering as the file written for it has it: the feed and the check as they are
 * before the removals that only asking by id shows, the listing and the answers by id as after them. `asked` is the path of
 * every request, in order.
 */
export async function exampleSourceServer(): Promise<{ address: string; asked: string[] }> {
  const written = loadRecordedSource("example", "written")
  const feed = written.exchanges ?? []
  const byId = written.fetched?.exchanges ?? []
  // One date for every answer, the file's own: the system's would make each run's recording another file.
  const date = byId[0]?.response.headers?.date ?? ""
  const answers = new Map<string, RecordedResponse>()
  // A path is answered by the first response the file has for it, looked for in this order.
  for (const { request, response } of [...byId, ...(written.listing?.exchanges ?? []), ...(written.credential?.exchanges ?? []), ...feed]) {
    const path = new URL(request.url).pathname
    if (!answers.has(path)) answers.set(path, response)
  }
  // An object the file never asks for by id is still there, as the feed showed it last: its newest item, written as the feed wrote it.
  const items = feed
    .flatMap(({ response }) => pageSchema.parse(JSON.parse(response.body ?? "{}")).items)
    .map((item) => ({ ...itemSchema.parse(item), body: JSON.stringify(item) }))
  for (const { id, body } of items.toSorted((a, b) => (a.changedAt < b.changedAt ? 1 : -1))) {
    const path = `/v1/items/${id}`
    if (!answers.has(path)) answers.set(path, { status: 200, body })
  }
  const asked: string[] = []
  const address = await serving((request, response) => {
    const path = new URL(`http://localhost${request.url ?? "/"}`).pathname
    asked.push(path)
    const known = request.headers.authorization === `Bearer ${EXAMPLE_TOKEN}`
    const answer: RecordedResponse = known ? (answers.get(path) ?? { status: 500 }) : { status: 401 }
    // Beside what the example connector reads, two headers a real source also sends and no recording may keep.
    const headers = { "content-type": "application/json", date, "set-cookie": "session=made-up", "x-request-id": String(asked.length) }
    response.writeHead(answer.status, headers).end(answer.body ?? "")
  })
  return { address, asked }
}

/** A server on this Mac that takes every request and answers none: what a source that has stopped answering looks like to a request. */
export function silentServer(): Promise<string> {
  return serving(() => {})
}

/**
 * Starts a server on this Mac at a port of the system's choosing, to be closed with its connections when the test finishes,
 * and resolves to its address.
 */
async function serving(handle: http.RequestListener): Promise<string> {
  const server = http.createServer(handle)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${portOf(server)}`
}
