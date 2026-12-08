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

  test("succeeds again once told to fail with nothing", async () => {
    const timeMachine = new MemoryTimeMachine()
    timeMachine.failWith(new Error("made-up failure"))
    await failureOf(timeMachine.exclude(["/made-up/home/db"]))

    timeMachine.failWith(undefined)

    await expect(timeMachine.exclude(["/made-up/home/db"])).resolves.toBeUndefined()
    expect(timeMachine.calls).toHaveLength(2)
  })
})
