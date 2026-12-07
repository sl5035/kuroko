import fs from "node:fs"
import { ScriptedSource, type TestCore } from "@kuroko/core/testing"
import { describe, expect, it, onTestFinished } from "vitest"
import { ownTempHome, ownTestCore } from "./ownTestCore"
import { stoppedAfterTest } from "./stoppedAfterTest"

/**
 * Checks, once the test is over, that each core it was to have of its own has stopped and that the core's folder is gone.
 * Call it first: what is registered first for the end of a test runs last, after everything the helpers registered.
 */
function goneAfterTest(): Promise<TestCore>[] {
  const starting: Promise<TestCore>[] = []
  onTestFinished(async () => {
    for (const testCore of await Promise.all(starting)) {
      await expect(testCore.client.call("health", {})).rejects.toMatchObject({ code: "unavailable" })
      expect(fs.existsSync(testCore.home)).toBe(false)
    }
  })
  return starting
}

describe("ownTestCore", () => {
  // A test that fails once its core runs ends as this one does: with nothing in its own lines that stops the core.
  it("stops the core and removes its folder when its test finishes", async () => {
    const starting = goneAfterTest()

    starting.push(ownTestCore())

    const { client, home } = await starting[0]
    expect(await client.call("health", {})).toMatchObject({ status: "ok" })
    expect(fs.existsSync(home)).toBe(true)
  })

  // A test whose time runs out while its core starts ends as this one does: with the start still going on.
  it("stops the core and removes its folder when its test finishes while the core is still starting", () => {
    const starting = goneAfterTest()

    starting.push(ownTestCore())
  })

  // A meeting is carried on in the core that is started on the folder of one that stopped: two cores, one folder.
  it("stops each core that ran on one folder of the test's own, also one the test had stopped itself, and removes the folder", async () => {
    const starting = goneAfterTest()
    const temp = ownTempHome()

    starting.push(ownTestCore({}, temp))
    const first = await starting[0]
    first.client.close()
    await first.core.stop()
    starting.push(ownTestCore({}, temp))

    expect(first.home).toBe(temp.home)
    expect(await (await starting[1]).client.call("health", {})).toMatchObject({ status: "ok" })
  })

  // The core's own connectors are no part of what a test of the app may import: a scripted source brings them along.
  it("starts a core on a scripted source's registry, which then answers for the fixture", async () => {
    const tracker = new ScriptedSource()
    const { client } = await ownTestCore({ devMethods: true, connectors: tracker.registry })

    await client.call("sources.connect", { source: "fixture" })

    expect(tracker.builds).toHaveLength(1)
  })
})

describe("ownTempHome", () => {
  it("removes the folder when its test finishes, with whatever the test left in it", () => {
    const homes: string[] = []
    onTestFinished(() => expect(homes.map((home) => fs.existsSync(home))).toEqual([false]))

    const { home, paths } = ownTempHome()
    homes.push(home)
    fs.writeFileSync(paths.socket, "")

    expect(fs.existsSync(paths.socket)).toBe(true)
  })
})

describe("stoppedAfterTest", () => {
  /** What was stopped, by name, held against `names` once the test is over: registered first, that check runs last. */
  function stops(names: string[]) {
    const stopped: string[] = []
    onTestFinished(() => expect(stopped).toEqual(names))
    return { stopped, stop: async ({ name }: { name: string }): Promise<void> => void stopped.push(name) }
  }

  it("hands on what was started, and stops it in the way it is told once the test finishes", async () => {
    const { stopped, stop } = stops(["a server"])

    const started = await stoppedAfterTest(Promise.resolve({ name: "a server" }), stop)

    expect(started).toEqual({ name: "a server" })
    expect(stopped).toEqual([])
  })

  it("stops what is still starting when its test finishes", () => {
    const { stop } = stops(["a server"])
    let started = (_server: { name: string }): void => {}
    const starting = new Promise<{ name: string }>((resolve) => (started = resolve))

    void stoppedAfterTest(starting, stop)

    // Registered last, so that it runs first: the start is over only once the test is.
    onTestFinished(() => started({ name: "a server" }))
  })

  it("has nothing to stop when the start failed, and leaves the failure to whoever awaits the start", async () => {
    const { stop } = stops([])

    const started = stoppedAfterTest(Promise.reject<{ name: string }>(new Error("the port is taken")), stop)

    await expect(started).rejects.toThrow("the port is taken")
  })
})
