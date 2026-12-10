import { describe, expect, test } from "vitest"
import { MemoryTimeMachine } from "../../src/testing/index"

/** What a call rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("MemoryTimeMachine", () => {
  test("records the folders of each call, in order, as they were when it was made", async () => {
    const timeMachine = new MemoryTimeMachine()
    const folders = ["/made-up/home/db", "/made-up/home/backups"]

    await timeMachine.exclude(folders)
    folders.push("/made-up/elsewhere")
    await timeMachine.exclude(["/made-up/second/Kuroko backups"])

    expect(timeMachine.calls).toEqual([["/made-up/home/db", "/made-up/home/backups"], ["/made-up/second/Kuroko backups"]])
  })

  test("starts with no call, and each one keeps its own", async () => {
    const first = new MemoryTimeMachine()
    const second = new MemoryTimeMachine()

    await first.exclude(["/made-up/home/db"])

    expect(second.calls).toEqual([])
  })

  test("rejects each call with the error it was told to fail with, and records the call all the same", async () => {
    const timeMachine = new MemoryTimeMachine()
    const error = new Error("made-up failure")
    timeMachine.failWith(error)

    expect(await failureOf(timeMachine.exclude(["/made-up/home/db"]))).toBe(error)
    expect(await failureOf(timeMachine.exclude(["/made-up/home/backups"]))).toBe(error)
    expect(timeMachine.calls).toEqual([["/made-up/home/db"], ["/made-up/home/backups"]])
  })

  test("keeps each later call waiting once told to hold them, as tmutil waits for Spotlight, until its caller's signal ends it", async () => {
    const timeMachine = new MemoryTimeMachine()
    timeMachine.hold()
    const stop = new AbortController()
    const call = failureOf(timeMachine.exclude(["/made-up/home/db"], stop.signal))
    void failureOf(timeMachine.exclude(["/made-up/home/backups"]))
    expect(timeMachine.waiting).toBe(2)
    const reason = new Error("made-up stop")

    stop.abort(reason)

    expect(await call).toBe(reason)
    expect(timeMachine.waiting).toBe(1)
    expect(timeMachine.calls).toEqual([["/made-up/home/db"], ["/made-up/home/backups"]])
  })

  test("tells a test once a call is held, never for one that went through, and at once when one is held already", async () => {
    const timeMachine = new MemoryTimeMachine()
    let told = false
    const telling = timeMachine.whenWaiting().then(() => {
      told = true
    })
    await timeMachine.exclude(["/made-up/home/db"])
    await Promise.resolve()
    expect(told).toBe(false)

    timeMachine.hold()
    void failureOf(timeMachine.exclude(["/made-up/home/backups"]))

    await telling
    expect(told).toBe(true)
    await expect(timeMachine.whenWaiting()).resolves.toBeUndefined()
  })

  test("rejects at once, with its reason, a call whose signal aborted before it was made, held or not", async () => {
    const timeMachine = new MemoryTimeMachine()
    const stop = new AbortController()
    const reason = new Error("made-up stop")
    stop.abort(reason)

    expect(await failureOf(timeMachine.exclude(["/made-up/home/db"], stop.signal))).toBe(reason)
    timeMachine.hold()
    expect(await failureOf(timeMachine.exclude(["/made-up/home/db"], stop.signal))).toBe(reason)
    expect(timeMachine.waiting).toBe(0)
  })

  test("succeeds again once told to fail with nothing", async () => {
    const timeMachine = new MemoryTimeMachine()
    timeMachine.failWith(new Error("made-up failure"))
    await failureOf(timeMachine.exclude(["/made-up/home/db"]))

    timeMachine.failWith(undefined)

    await expect(timeMachine.exclude(["/made-up/home/db"])).resolves.toBeUndefined()
    expect(timeMachine.calls).toHaveLength(2)
  })
})
