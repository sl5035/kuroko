import { RpcError, type Client } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { tellCoreOfWakes } from "../src/main/wake"
import { ownTestCore } from "./ownTestCore"

/** Stands in for Electron's power monitor: it keeps the listeners it is given, and `wake()` tells those of a wake as Electron does. */
function standInPower() {
  const listeners: [event: string, listener: () => void][] = []
  return {
    listeners,
    on: (event: string, listener: () => void): void => void listeners.push([event, listener]),
    wake(): void {
      for (const [event, listener] of listeners) if (event === "resume") listener()
    }
  }
}

/** The core's supervisor, as much as the wake uses: its connection while the core is ready, which the test gives it and takes away. */
function supervised(client: Pick<Client, "call"> | null = null) {
  return { client }
}

/** A connection with no core behind it, which keeps each call made on it and answers as the core does, or fails as a lost one does. */
function recordingClient({ lost = false } = {}) {
  const sent: [method: string, params: unknown][] = []
  const call = async (method: string, params: unknown): Promise<unknown> => {
    sent.push([method, params])
    if (lost) throw new RpcError("unavailable", `${method} was not sent: made-up message of a quokka-word connection`)
    return {}
  }
  return { sent, client: { call } as unknown as Pick<Client, "call"> }
}

/** The shell's telling of wakes on a stand-in for the power monitor, with what it wrote to the log. */
function telling(core: { client: Pick<Client, "call"> | null }) {
  const power = standInPower()
  const logged: unknown[][] = []
  tellCoreOfWakes({ power, core, logger: { warn: (...line: unknown[]) => void logged.push(line) } })
  return { power, logged }
}

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

const RESUMED = ["system.resumed", {}]

describe("the shell, each time the Mac wakes", () => {
  // Unlocking the screen and a change of the power's source are other events of the monitor, and none of them is a wake.
  it("listens for the wake alone", () => {
    const { power } = telling(supervised())

    expect(power.listeners.map(([event]) => event)).toEqual(["resume"])
  })

  it("calls system.resumed once for each wake, on the connection the core has then", async () => {
    const [first, second] = [recordingClient(), recordingClient()]
    const core = supervised(first.client)
    const { power, logged } = telling(core)

    power.wake()
    // The core was started again meanwhile: the supervisor has another connection.
    core.client = second.client
    power.wake()
    power.wake()
    await settle()

    expect(first.sent).toEqual([RESUMED])
    expect(second.sent).toEqual([RESUMED, RESUMED])
    expect(logged).toEqual([])
  })

  it("says nothing while the core is away, and nothing later for a wake it missed", async () => {
    const { sent, client } = recordingClient()
    const core = supervised()
    const { power, logged } = telling(core)

    power.wake()
    core.client = client
    await settle()
    const onceReady = [...sent]
    power.wake()
    await settle()

    expect(onceReady).toEqual([])
    // The next wake is told as one: the one before it is not made up for.
    expect(sent).toEqual([RESUMED])
    expect(logged).toEqual([])
  })

  it("logs a call that failed and tries nothing again", async () => {
    const { sent, client } = recordingClient({ lost: true })
    const { power, logged } = telling(supervised(client))

    power.wake()
    await settle()

    // The code alone: a failure's message may hold anything.
    expect(logged).toEqual([["core", "wake not told", { error: "unavailable" }]])
    expect(sent).toEqual([RESUMED])
  })

  // No stand-in for the core here: a whole core on a folder of the test's own, on the connection the shell would have to it.
  it("the core takes the call from a connection that is no window's", async () => {
    const { client } = await ownTestCore()
    const answers: unknown[] = []
    const call: Client["call"] = async (method, params) => {
      const answer = await client.call(method, params)
      answers.push(answer)
      return answer
    }
    const { power, logged } = telling(supervised({ call }))

    power.wake()
    // A core answers a connection in order: by this answer the wake's call has been answered too.
    await client.call("health", {})
    await settle()

    expect(answers).toEqual([{}])
    expect(logged).toEqual([])
  })
})
