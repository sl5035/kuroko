import { once } from "node:events"
import { createServer } from "node:http"
import { describe, expect, onTestFinished, test } from "vitest"
import { createAllowList, type Fetch, HostNotAllowedError, type RateProfile } from "../../src/platform/http"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { liveNetwork, recordingHttp, standingClock } from "../../src/testing/recorder/live"
import { portOf } from "./support"

const AT = Date.parse("2026-10-10T10:00:00.000Z")
const ME = "https://api.example.test/v1/me"
// One budget that is waited for, as a source that counts by the hour tells of its limit.
const PROFILE: RateProfile = {
  budgets: [{ resource: "core", remainingHeader: "x-ratelimit-remaining", resetHeader: "x-ratelimit-reset" }],
  resourceHeader: null,
  resetUnit: "seconds",
  limitedUntilReset: true
}

/** A network of the test's own, which answers every request with `answer` and counts how often it was asked. */
function answering(answer: Response): { network: Fetch; asked(): number } {
  let calls = 0
  const network: Fetch = () => {
    calls += 1
    return Promise.resolve(answer)
  }
  return { network, asked: () => calls }
}

/** A server on this Mac that answers every request by sending it elsewhere; closed when the test finishes. */
async function redirectingServer(): Promise<{ host: string; asked: string[] }> {
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(request.url ?? "")
    response.writeHead(302, { location: "/v1/elsewhere" }).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return { host: `127.0.0.1:${portOf(server)}`, asked }
}

describe("standingClock", () => {
  test("tells the time of one clock and waits on the other", () => {
    const moment = new FakeClock(AT)
    const timers = new FakeClock()
    const clock = standingClock(moment, timers)
    let fired = false
    clock.setTimeout(() => (fired = true), 1_000)

    moment.advance(60_000)
    expect(fired).toBe(false)
    timers.advance(999)
    expect(fired).toBe(false)
    timers.advance(1)

    expect(fired).toBe(true)
    expect(new Date(clock.now()).toISOString()).toBe("2026-10-10T10:01:00.000Z")
  })

  test("measures and sleeps on the timers' clock, and a sleep that is called off ends with its signal's reason", async () => {
    const moment = new FakeClock(AT)
    const timers = new FakeClock()
    const clock = standingClock(moment, timers)
    const calledOff = new AbortController()
    const reason = new Error("the read was called off")
    let woke = false
    let ended: unknown = "still asleep"
    void clock.sleep(1_000).then(() => (woke = true))
    void clock.sleep(5_000, calledOff.signal).catch((err: unknown) => (ended = err))

    moment.advance(60_000)
    timers.advance(999)
    await clock.turn()
    expect(woke).toBe(false)
    expect(clock.monotonic()).toBe(999)
    timers.advance(1)
    await clock.turn()
    expect(woke).toBe(true)
    expect(ended).toBe("still asleep")

    calledOff.abort(reason)
    await clock.turn()
    expect(ended).toBe(reason)
  })

  test("does not fire a timer that was cancelled", () => {
    const timers = new FakeClock()
    let fired = false
    const cancel = standingClock(new FakeClock(AT), timers).setTimeout(() => (fired = true), 1_000)

    cancel()
    timers.advance(1_000)

    expect(fired).toBe(false)
  })

  test("tells the time zone of the clock whose time it tells, not of the one it waits on", () => {
    expect(standingClock(new FakeClock(AT, "Asia/Tokyo"), new FakeClock()).timeZone()).toBe("Asia/Tokyo")
    expect(standingClock(new FakeClock(AT), new FakeClock(0, "Asia/Tokyo")).timeZone()).toBe("UTC")
  })
})

describe("liveNetwork", () => {
  test("refuses a host that is off the list before anything leaves", async () => {
    const logger = new MemoryLogger()
    const network = liveNetwork({ allowList: createAllowList(), clock: new FakeClock(), logger })

    await expect(network(ME)).rejects.toBeInstanceOf(HostNotAllowedError)

    expect(logger.records).toEqual([{ level: "warn", scope: "http", event: "refused", fields: { host: "api.example.test" } }])
  })

  // A redirect could lead off the list: whoever asked is handed the 3xx, and decides.
  test("asks a host on the list, and hands back a redirect as it came", async () => {
    const { host, asked } = await redirectingServer()
    const logger = new MemoryLogger()
    const network = liveNetwork({ allowList: createAllowList([host]), clock: new FakeClock(), logger })

    const response = await network(`http://${host}/v1/me`)

    expect(response.status).toBe(302)
    expect(response.headers.get("location")).toBe("/v1/elsewhere")
    expect(asked).toEqual(["/v1/me"])
    expect(logger.records).toEqual([
      { level: "info", scope: "http", event: "request", fields: { host, method: "GET", status: 302, durationMs: 0 } }
    ])
  })
})

describe("recordingHttp", () => {
  test("hands back the very response its network answered, so the seam knows it again", async () => {
    const answer = new Response("{}", { status: 200 })
    const { network, asked } = answering(answer)
    const http = recordingHttp(
      { allowList: createAllowList(["api.example.test"]), clock: new FakeClock(AT), logger: new MemoryLogger() },
      network
    )

    const response = await http.fetch(ME)

    expect(response).toBe(answer)
    expect(http.limited(response)).toBeNull()
    expect(asked()).toBe(1)
  })

  test("reads a response by the rate profile its host was allowed with, as the seam of a core does", async () => {
    const refusal = new Response(null, { status: 429, headers: { "retry-after": "60", "x-ratelimit-remaining": "0" } })
    const allowList = createAllowList()
    allowList.allow("api.example.test", PROFILE)
    const http = recordingHttp({ allowList, clock: new FakeClock(AT), logger: new MemoryLogger() }, answering(refusal).network)

    const response = await http.fetch(ME)

    expect(http.limited(response)).toEqual({ retryAt: AT + 60_000, resource: "core" })
    expect(http.rateLimit("api.example.test", "core").remaining).toBe(0)
  })

  test("refuses a host that is off the list before its network is asked", async () => {
    const { network, asked } = answering(new Response("{}"))
    const http = recordingHttp({ allowList: createAllowList(), clock: new FakeClock(AT), logger: new MemoryLogger() }, network)

    await expect(http.fetch(ME)).rejects.toBeInstanceOf(HostNotAllowedError)

    expect(asked()).toBe(0)
  })
})
