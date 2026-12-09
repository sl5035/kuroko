import { describe, expect, test } from "vitest"
import { EXAMPLE_TOKEN, exampleSourceServer } from "./exampleSourceServer"

const DATE = "Sat, 10 Oct 2026 10:00:00 GMT"

/** What the stand-in answered, read to its end: the status, the headers, and the body as JSON, or null where there is none. */
interface Answer {
  status: number
  headers: Headers
  body: unknown
}

/** Asks the stand-in for a path with the token it takes, or with the credential a test gives; null brings none. */
async function ask(address: string, path: string, authorization: string | null = `Bearer ${EXAMPLE_TOKEN}`): Promise<Answer> {
  const response = await fetch(`${address}${path}`, { headers: authorization === null ? {} : { authorization } })
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text === "" ? null : JSON.parse(text) }
}

describe("exampleSourceServer", () => {
  test("answers the check and the feed as they are before the scenario's removals", async () => {
    const { address } = await exampleSourceServer()

    const me = await ask(address, "/v1/me")
    const page = await ask(address, "/v1/streams/tracker/pages/1")

    expect(me).toMatchObject({ status: 200, body: { id: "u1", name: "Maya Okafor" } })
    expect(page.status).toBe(200)
    expect(page.body).toMatchObject({
      items: [
        { id: "issue-2", state: "live" },
        { id: "issue-3", state: "live" }
      ],
      more: false
    })
  })

  test("answers the listing and by id as they are after the removals", async () => {
    const { address } = await exampleSourceServer()

    expect(await ask(address, "/v1/streams/tracker/ids/0")).toMatchObject({
      status: 200,
      body: { ids: [{ id: "issue-1", kind: "issue" }], more: false }
    })
    expect(await ask(address, "/v1/items/m1")).toMatchObject({ status: 200, body: { id: "m1", version: "2026-10-10T09:05:00.000Z" } })
    expect(await ask(address, "/v1/items/issue-2")).toMatchObject({ status: 410, body: null })
    expect(await ask(address, "/v1/items/issue-3")).toMatchObject({ status: 404, body: null })
  })

  test("answers by id for an object its file never asks for as the feed showed it last", async () => {
    const { address } = await exampleSourceServer()

    expect(await ask(address, "/v1/items/m4")).toMatchObject({
      status: 200,
      body: { id: "m4", kind: "message", version: "2026-10-10T09:10:00.000Z", state: "live", payload: { parentId: null } }
    })
    expect(await ask(address, "/v1/items/m2")).toMatchObject({
      status: 200,
      body: { id: "m2", version: "2026-10-10T09:06:00.000Z", state: "deleted", payload: null }
    })
  })

  test("answers a request that brings no token, or another, with 401, and a path it does not know with 500", async () => {
    const { address } = await exampleSourceServer()

    expect(await ask(address, "/v1/me", null)).toMatchObject({ status: 401, body: null })
    expect(await ask(address, "/v1/me", "Bearer another-made-up-token")).toMatchObject({ status: 401, body: null })
    expect(await ask(address, "/v1/unknown", null)).toMatchObject({ status: 401, body: null })
    expect(await ask(address, "/v1/unknown")).toMatchObject({ status: 500, body: null })
  })

  // The system's date would make every run's recording another file; the two last are what a real source sends beside.
  test("sends one date with every answer, and two headers no recording may keep, the second a count of its requests", async () => {
    const { address } = await exampleSourceServer()

    const answers = [await ask(address, "/v1/me"), await ask(address, "/v1/items/issue-2"), await ask(address, "/v1/unknown", null)]

    expect(answers.map(({ status }) => status)).toEqual([200, 410, 401])
    for (const { headers } of answers) {
      expect(headers.get("content-type")).toBe("application/json")
      expect(headers.get("date")).toBe(DATE)
      expect(headers.get("set-cookie")).toBe("session=made-up")
    }
    expect(answers.map(({ headers }) => headers.get("x-request-id"))).toEqual(["1", "2", "3"])
  })

  test("keeps the path of every request in order, whatever it answered and whatever the address asks for behind its path", async () => {
    const { address, asked } = await exampleSourceServer()

    await ask(address, "/v1/me?now=2026-10-10T09:04:00.000Z")
    await ask(address, "/v1/unknown", null)
    await ask(address, "/v1/streams/chat/pages/0")

    expect(asked).toEqual(["/v1/me", "/v1/unknown", "/v1/streams/chat/pages/0"])
  })
})
