import type { CoreConnection } from "@kuroko/core/client"
import { describe, expect, it, vi } from "vitest"
import { Supervisor, type CoreProcess } from "../src/main/supervisor/supervisor"
import type { CoreState, CoreStateReason } from "../src/shared/types"

const SECOND = 1_000
const MINUTE = 60 * SECOND
/** The id of the first process a supervisor starts here; each one after it has the next id. */
const FIRST_PID = 4001
/** The id of a process the supervisor never started. */
const ANOTHER_PID = 7007

/** A process that ends when the test says so, and counts how often it was asked to end and how often killed. */
class FakeProcess implements CoreProcess {
  stops = 0
  kills = 0
  private listener: (code: number) => void = () => {}

  /** `id` is the process's id, which a test takes away to have a process that has not spawned yet. */
  constructor(public id: number | undefined) {}

  pid(): number | undefined {
    return this.id
  }
  stop(): void {
    this.stops += 1
  }
  kill(): void {
    this.kills += 1
  }
  onExit(listener: (code: number) => void): void {
    this.listener = listener
  }
  exit(code = 0): void {
    this.listener(code)
  }
}

/**
 * A connection to a core that said in its hello that it runs in the process `pid`: as much of one as the supervisor
 * touches, and a record of anything asked over it.
 */
function fakeClient(pid: number) {
  let close = (): void => {}
  const closed = new Promise<void>((resolve) => {
    close = resolve
  })
  return { hello: { pid }, call: vi.fn(async (_method: string, _params: object) => ({})), close: vi.fn(() => close()), closed }
}

type FakeClient = ReturnType<typeof fakeClient>

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** A supervisor on stand-ins: processes that the test ends, connection attempts it answers, and a clock it moves. */
function setup(options: { forkFails?: () => boolean } = {}) {
  let now = 0
  const timers: Array<{ due: number; fn: () => void }> = []
  const processes: FakeProcess[] = []
  /** How often a process was asked for, whether or not one could be started. */
  const starts = { asked: 0 }
  const attempts: Array<{ answer(client: CoreConnection): void; refuse(err: Error): void }> = []
  const logged: string[] = []
  const heard: Array<`${CoreState} ${CoreStateReason}`> = []
  /**
   * While `silent`, every connection attempt is refused as it is made. While `servedBy` is a process id, each is answered
   * as it is made by a core in that process, whose connections `served` keeps. `asked` counts every attempt.
   */
  const socket = { silent: false, servedBy: null as number | null, served: [] as FakeClient[], asked: 0 }
  const log = (level: string) => (scope: string, message: string, data?: unknown) =>
    void logged.push(`${level} [${scope}] ${message} ${JSON.stringify(data)}`)

  const supervisor = new Supervisor({
    fork: () => {
      starts.asked += 1
      if (options.forkFails?.()) throw Object.assign(new Error("too many processes"), { code: "EAGAIN" })
      const forked = new FakeProcess(FIRST_PID + processes.length)
      processes.push(forked)
      return forked
    },
    connect: () => {
      socket.asked += 1
      if (socket.silent) return Promise.reject(Object.assign(new Error("nothing listens"), { code: "ECONNREFUSED" }))
      if (socket.servedBy !== null) {
        const client = fakeClient(socket.servedBy)
        socket.served.push(client)
        return Promise.resolve(client as unknown as CoreConnection)
      }
      return new Promise<CoreConnection>((answer, refuse) => attempts.push({ answer, refuse }))
    },
    setTimer: (fn, ms) => {
      const timer = { due: now + ms, fn }
      timers.push(timer)
      return () => {
        if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1)
      }
    },
    now: () => now,
    logger: { info: log("info"), warn: log("warn"), error: log("error") }
  })
  supervisor.onChange((state, reason) => heard.push(`${state} ${reason}`))

  /** Moves the clock on, running each timer when it falls due and whatever that sets off. */
  async function pass(ms: number): Promise<void> {
    const end = now + ms
    await settle()
    for (;;) {
      const [next] = timers.filter((timer) => timer.due <= end).sort((a, b) => a.due - b.due)
      if (next === undefined) break
      timers.splice(timers.indexOf(next), 1)
      now = next.due
      next.fn()
      await settle()
    }
    now = end
  }

  /** A core answers the connection attempt that is waiting: the one in the newest process, unless the test brings another. */
  async function answer(client: FakeClient = fakeClient(FIRST_PID + processes.length - 1)): Promise<FakeClient> {
    attempts.at(-1)?.answer(client as unknown as CoreConnection)
    await settle()
    return client
  }

  /** Nothing listens yet for the connection attempt that is waiting. */
  async function refuse(code = "ECONNREFUSED"): Promise<void> {
    attempts.at(-1)?.refuse(Object.assign(new Error("nothing listens"), { code }))
    await settle()
  }

  /** The newest process ends. */
  async function exit(code = 1): Promise<void> {
    processes.at(-1)?.exit(code)
    await settle()
  }

  /** Whether a stop has finished, read once everything already settled has run. */
  async function finished(stopping: Promise<void>): Promise<boolean> {
    let done = false
    void stopping.then(() => (done = true))
    await settle()
    return done
  }

  return { supervisor, processes, starts, attempts, logged, heard, socket, pass, answer, refuse, exit, finished }
}

describe("starting the core", () => {
  it("starts its process, and hands out no connection until the core answers", () => {
    const { supervisor, processes, attempts, heard } = setup()
    expect(supervisor.state).toBe("stopped")

    supervisor.start()

    expect(processes).toHaveLength(1)
    expect(attempts).toHaveLength(1)
    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    expect(heard).toEqual(["starting start_requested"])
  })

  it("is ready once a connection is accepted, however many were refused before it", async () => {
    const { supervisor, attempts, heard, pass, answer, refuse } = setup()
    supervisor.start()

    for (const code of ["ENOENT", "ENOENT", "ECONNREFUSED"]) {
      await refuse(code)
      expect(supervisor.state).toBe("starting")
      await pass(50)
    }
    expect(attempts).toHaveLength(4)
    const client = await answer()

    expect(supervisor.state).toBe("ready")
    expect(supervisor.client).toBe(client)
    expect(heard).toEqual(["starting start_requested", "ready connected"])
  })

  it("tries the socket again a twentieth of a second after a refusal, not sooner", async () => {
    const { supervisor, attempts, pass, refuse } = setup()
    supervisor.start()
    await refuse()

    await pass(49)
    expect(attempts).toHaveLength(1)
    await pass(1)
    expect(attempts).toHaveLength(2)
  })

  it("starts one process however often it is asked to", () => {
    const { supervisor, processes } = setup()
    supervisor.start()
    supervisor.start()
    expect(processes).toHaveLength(1)
  })
})

describe("a core that never becomes ready", () => {
  it("is killed after 120 seconds and not sooner, and counted as a start that failed", async () => {
    const { supervisor, processes, heard, logged, socket, pass, exit } = setup()
    socket.silent = true
    supervisor.start()

    await pass(120 * SECOND - 1)
    expect(processes[0].kills).toBe(0)
    await pass(1)
    expect(processes[0].kills).toBe(1)
    expect(processes[0].stops).toBe(0)
    expect(supervisor.state).toBe("starting")
    expect(socket.asked).toBe(2_400)

    await pass(1 * SECOND)
    expect(socket.asked).toBe(2_400)
    await exit(9)
    expect(heard).toEqual(["starting start_requested", "restarting start_timed_out"])
    expect(logged).toContain('warn [core] not ready in time {"waitedMs":120000,"refusals":2400,"last":"ECONNREFUSED"}')
    await pass(1 * SECOND)
    expect(processes).toHaveLength(2)
  })

  // Before it serves its socket a core copies and migrates its database, which a large one takes its time over.
  it("is not what a slow core is taken for: one that first answers a second before the two minutes are up is ready, and stays", async () => {
    const { supervisor, processes, logged, socket, pass, answer } = setup()
    socket.silent = true
    supervisor.start()
    await pass(119 * SECOND - 1)
    socket.silent = false
    await pass(50)

    const client = await answer()
    await pass(10 * MINUTE)

    expect(supervisor.state).toBe("ready")
    expect(supervisor.client).toBe(client)
    expect(processes).toHaveLength(1)
    expect(processes[0]).toMatchObject({ stops: 0, kills: 0 })
    expect(logged.filter((line) => line.includes("not ready in time"))).toEqual([])
  })

  // An exit is remembered for two minutes, and each of these starts is waited for that long: the wait itself must not count.
  it("is given up on at the fifth start in a row that was not ready in time, after waits of 1, 2, 5 and 10 seconds", async () => {
    const { supervisor, processes, heard, logged, pass, exit } = setup()
    supervisor.start()

    for (const [index, seconds] of [1, 2, 5, 10].entries()) {
      await pass(120 * SECOND)
      await exit(9)
      expect(supervisor.state).toBe("restarting")
      await pass(seconds * SECOND - 1)
      expect(processes).toHaveLength(index + 1)
      await pass(1)
      expect(processes).toHaveLength(index + 2)
    }
    await pass(120 * SECOND)
    await exit(9)

    expect(supervisor.state).toBe("failed")
    expect(heard.filter((change) => change === "restarting start_timed_out")).toHaveLength(4)
    expect(heard.at(-1)).toBe("failed too_many_exits")
    expect(logged.at(-1)).toBe('error [core] state failed {"reason":"too_many_exits","code":9,"exits":5}')
    await pass(10 * MINUTE)
    expect(processes).toHaveLength(5)
    expect(supervisor.state).toBe("failed")
  })

  it("counts with the exits before it: four within seconds and one start that was never ready are five", async () => {
    const { supervisor, processes, heard, pass, exit } = setup()
    supervisor.start()
    for (const seconds of [1, 2, 5, 10]) {
      await exit()
      await pass(seconds * SECOND)
    }

    await pass(120 * SECOND)
    await exit(9)

    expect(processes).toHaveLength(5)
    expect(processes[4].kills).toBe(1)
    expect(heard.at(-1)).toBe("failed too_many_exits")
  })

  it("is not given up on when the core was ready for two minutes since the starts that were not: the count starts again", async () => {
    const { supervisor, processes, pass, answer, exit } = setup()
    supervisor.start()
    for (const seconds of [1, 2, 5, 10]) {
      await pass(120 * SECOND)
      await exit(9)
      await pass(seconds * SECOND)
    }
    await answer()
    expect(supervisor.state).toBe("ready")
    await pass(2 * MINUTE)

    await exit(1)
    await pass(1 * SECOND)
    await pass(120 * SECOND)
    await exit(9)

    expect(supervisor.state).toBe("restarting")
    await pass(2 * SECOND - 1)
    expect(processes).toHaveLength(6)
    await pass(1)
    expect(processes).toHaveLength(7)
  })

  it("is not ready when a connection is accepted after it was killed: that connection is closed", async () => {
    const { supervisor, heard, pass, answer, exit } = setup()
    supervisor.start()
    await pass(120 * SECOND)

    const late = await answer()

    expect(late.close).toHaveBeenCalledOnce()
    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    await exit(9)
    expect(heard).toEqual(["starting start_requested", "restarting start_timed_out"])
  })
})

// A core says in its hello which process it runs in. One that holds the data folder from another process than the
// shell's own answers on the same socket, and is neither the shell's to use nor the shell's to stop.
describe("a core that answers from another process than the one the shell started", () => {
  it("is not used: its connection is closed with nothing asked over it, and the core stays unready", async () => {
    const { supervisor, heard, answer } = setup()
    supervisor.start()

    const other = await answer(fakeClient(ANOTHER_PID))

    expect(other.close).toHaveBeenCalledOnce()
    expect(other.call).not.toHaveBeenCalled()
    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    expect(heard).toEqual(["starting start_requested"])
  })

  it("is tried past like a refused connection: the socket is asked again a twentieth of a second later, and the shell's own core is taken", async () => {
    const { supervisor, attempts, heard, logged, pass, answer } = setup()
    supervisor.start()
    await answer(fakeClient(ANOTHER_PID))

    await pass(49)
    expect(attempts).toHaveLength(1)
    await pass(1)
    expect(attempts).toHaveLength(2)
    const own = await answer()

    expect(supervisor.state).toBe("ready")
    expect(supervisor.client).toBe(own)
    expect(own.close).not.toHaveBeenCalled()
    expect(heard).toEqual(["starting start_requested", "ready connected"])
    expect(logged.at(-1)).toBe('info [core] state ready {"reason":"connected","refusals":1}')
  })

  it("does not hold the deadline off: when no other core ever answers, the shell's own process is killed in time, and the log says what answered", async () => {
    const { supervisor, processes, heard, logged, socket, pass, exit } = setup()
    socket.servedBy = ANOTHER_PID
    supervisor.start()

    await pass(120 * SECOND - 1)
    expect(processes[0].kills).toBe(0)
    await pass(1)

    expect(processes[0]).toMatchObject({ stops: 0, kills: 1 })
    expect(socket.served).toHaveLength(2_400)
    for (const client of socket.served) expect(client.close).toHaveBeenCalledOnce()
    expect(supervisor.client).toBeNull()
    expect(logged).toContain('warn [core] not ready in time {"waitedMs":120000,"refusals":2400,"last":"not_own_core"}')
    await exit(9)
    expect(heard).toEqual(["starting start_requested", "restarting start_timed_out"])
  })

  it("is not the core of a process that has not spawned: a process without an id has no core to answer for it", async () => {
    const { supervisor, processes, answer } = setup()
    supervisor.start()
    processes[0].id = undefined

    const early = await answer(fakeClient(FIRST_PID))

    expect(early.close).toHaveBeenCalledOnce()
    expect(supervisor.state).toBe("starting")
  })

  it("is told from the shell's own at every connection: one that answers after the shell's own lost its connection is not used", async () => {
    const { supervisor, heard, pass, answer } = setup()
    supervisor.start()
    const own = await answer()
    own.close()
    await settle()

    const other = await answer(fakeClient(ANOTHER_PID))
    expect(other.close).toHaveBeenCalledOnce()
    expect(supervisor.client).toBeNull()
    await pass(50)
    const ownAgain = await answer()

    expect(supervisor.client).toBe(ownAgain)
    expect(heard).toEqual(["starting start_requested", "ready connected", "starting connection_lost", "ready connected"])
  })

  it("is told by the process the shell started last: the id of the one before it is another process's now", async () => {
    const { supervisor, processes, pass, answer, exit } = setup()
    supervisor.start()
    await answer()
    await exit()
    await pass(1 * SECOND)
    expect(processes).toHaveLength(2)

    const stale = await answer(fakeClient(FIRST_PID))
    expect(stale.close).toHaveBeenCalledOnce()
    expect(supervisor.state).toBe("starting")
    await pass(50)
    const own = await answer(fakeClient(FIRST_PID + 1))

    expect(supervisor.client).toBe(own)
  })

  it("is left alone when the shell stops: the signals go to the shell's own process, and nothing was asked over the connection", async () => {
    const { supervisor, processes, answer, exit, finished } = setup()
    supervisor.start()
    const other = await answer(fakeClient(ANOTHER_PID))

    const stopping = supervisor.stop()
    await exit(0)

    expect(await finished(stopping)).toBe(true)
    expect(processes[0]).toMatchObject({ stops: 1, kills: 0 })
    expect(other.call).not.toHaveBeenCalled()
  })
})

describe("a core whose process goes without being asked to", () => {
  it("is started again after 1 second, then 2, then 5, then 10", async () => {
    const { supervisor, processes, heard, pass, exit } = setup()
    supervisor.start()

    for (const [index, seconds] of [1, 2, 5, 10].entries()) {
      await exit()
      expect(supervisor.state).toBe("restarting")
      await pass(seconds * SECOND - 1)
      expect(processes).toHaveLength(index + 1)
      await pass(1)
      expect(processes).toHaveLength(index + 2)
      expect(supervisor.state).toBe("starting")
    }
    expect(heard.slice(0, 3)).toEqual(["starting start_requested", "restarting process_exited", "starting restart_due"])
  })

  it("is no longer looked for on the socket: a refusal that arrives after it went is not followed by another try", async () => {
    const { supervisor, processes, socket, pass, refuse, exit } = setup()
    supervisor.start()

    await exit()
    await refuse()

    await pass(1 * SECOND - 1)
    expect(socket.asked).toBe(1)
    await pass(1)
    expect(processes).toHaveLength(2)
    expect(socket.asked).toBe(2)
  })

  it("takes its timers with it: no try that was due is made, and its deadline kills nothing", async () => {
    const { supervisor, processes, logged, socket, pass, refuse, exit } = setup()
    supervisor.start()
    await refuse()

    await exit()
    await pass(1 * SECOND - 1)
    expect(socket.asked).toBe(1)

    // Past the deadline of the process that went, and to that of the one started in its place a second after it.
    await pass(120 * SECOND + 1)
    expect(processes).toHaveLength(2)
    expect(processes[0].kills).toBe(0)
    expect(processes[1].kills).toBe(1)
    expect(logged.filter((line) => line.includes("not ready in time"))).toHaveLength(1)
  })

  it("is started again whatever its exit status was, a clean one included", async () => {
    const { supervisor, processes, pass, answer, exit } = setup()
    supervisor.start()
    await answer()

    await exit(0)

    expect(supervisor.state).toBe("restarting")
    await pass(1 * SECOND)
    expect(processes).toHaveLength(2)
  })

  it("hands out no connection once the process has gone, and closes the one it had", async () => {
    const { supervisor, answer, exit } = setup()
    supervisor.start()
    const client = await answer()

    await exit()

    expect(supervisor.client).toBeNull()
    expect(client.close).toHaveBeenCalledOnce()
  })

  it("is given up on at the fifth exit inside two minutes, and stays failed", async () => {
    const { supervisor, processes, heard, logged, pass, exit } = setup()
    supervisor.start()
    for (const seconds of [1, 2, 5, 10]) {
      await exit()
      await pass(seconds * SECOND)
    }
    expect(processes).toHaveLength(5)

    await exit(1)

    expect(supervisor.state).toBe("failed")
    expect(heard.at(-1)).toBe("failed too_many_exits")
    expect(logged.at(-1)).toBe('error [core] state failed {"reason":"too_many_exits","code":1,"exits":5}')
    await pass(10 * MINUTE)
    expect(processes).toHaveLength(5)
    expect(supervisor.state).toBe("failed")
    expect(supervisor.client).toBeNull()
  })

  it("is not given up on when its earlier exits are more than two minutes old: the count starts again", async () => {
    const { supervisor, processes, pass, answer, exit } = setup()
    supervisor.start()
    for (const seconds of [1, 2, 5, 10]) {
      await exit()
      await pass(seconds * SECOND)
    }
    await answer()
    await pass(2 * MINUTE)

    await exit()

    expect(supervisor.state).toBe("restarting")
    await pass(1 * SECOND - 1)
    expect(processes).toHaveLength(5)
    await pass(1)
    expect(processes).toHaveLength(6)
  })

  it("is started again a second after its process could not be started at all", async () => {
    let failing = true
    const { supervisor, processes, heard, logged, pass } = setup({ forkFails: () => failing })

    supervisor.start()

    expect(heard).toEqual(["restarting spawn_failed"])
    expect(logged).toContain('error [core] the process could not be started {"error":"EAGAIN"}')
    failing = false
    await pass(1 * SECOND)
    expect(processes).toHaveLength(1)
    expect(supervisor.state).toBe("starting")
  })

  it("counts a process that could not be started like one that went: the waits grow, and the fifth failure is the last", async () => {
    const { supervisor, starts, heard, logged, pass } = setup({ forkFails: () => true })

    supervisor.start()

    for (const [index, seconds] of [1, 2, 5, 10].entries()) {
      expect(supervisor.state).toBe("restarting")
      await pass(seconds * SECOND - 1)
      expect(starts.asked).toBe(index + 1)
      await pass(1)
      expect(starts.asked).toBe(index + 2)
    }
    expect(supervisor.state).toBe("failed")
    expect(heard).toEqual([...Array<string>(4).fill("restarting spawn_failed"), "failed too_many_exits"])
    expect(logged.at(-1)).toBe('error [core] state failed {"reason":"too_many_exits","exits":5}')
    await pass(10 * MINUTE)
    expect(starts.asked).toBe(5)
    expect(supervisor.state).toBe("failed")
  })
})

describe("a connection that closes while the process lives on", () => {
  it("is made again, with no connection handed out meanwhile", async () => {
    const { supervisor, processes, heard, answer } = setup()
    supervisor.start()
    const first = await answer()

    first.close()
    await settle()

    expect(supervisor.state).toBe("starting")
    expect(supervisor.client).toBeNull()
    const second = await answer()
    expect(supervisor.client).toBe(second)
    expect(processes).toHaveLength(1)
    expect(heard).toEqual(["starting start_requested", "ready connected", "starting connection_lost", "ready connected"])
  })

  // The socket of a core that is killed can close before its exit is reported, and nothing tells the two apart.
  it("is taken for one to make again until the process is seen to have gone, which is then said as well", async () => {
    const { supervisor, processes, heard, socket, pass, answer, exit } = setup()
    supervisor.start()
    const client = await answer()

    client.close()
    await settle()
    await exit(9)

    expect(heard).toEqual(["starting start_requested", "ready connected", "starting connection_lost", "restarting process_exited"])
    await pass(1 * SECOND - 1)
    expect(socket.asked).toBe(2)
    await pass(1)
    expect(processes).toHaveLength(2)
    expect(heard.at(-1)).toBe("starting restart_due")
  })

  it("ends the process when it cannot be made again within 120 seconds", async () => {
    const { supervisor, processes, socket, pass, answer } = setup()
    supervisor.start()
    const client = await answer()
    await pass(1 * MINUTE)

    socket.silent = true
    client.close()
    await pass(120 * SECOND - 1)
    expect(processes[0].kills).toBe(0)
    await pass(1)

    expect(processes[0].kills).toBe(1)
  })
})

describe("stopping the core", () => {
  it("asks the process of a ready core to end, and is done when it has gone", async () => {
    const { supervisor, processes, heard, pass, answer, exit, finished } = setup()
    supervisor.start()
    await answer()

    const stopping = supervisor.stop()

    expect(processes[0]).toMatchObject({ stops: 1, kills: 0 })
    expect(supervisor.state).toBe("stopped")
    expect(supervisor.client).toBeNull()
    expect(await finished(stopping)).toBe(false)

    await exit(0)

    expect(await finished(stopping)).toBe(true)
    await pass(1 * MINUTE)
    expect(processes).toHaveLength(1)
    expect(processes[0]).toMatchObject({ stops: 1, kills: 0 })
    expect(heard).toEqual(["starting start_requested", "ready connected", "stopped stop_requested"])
  })

  // A signal reaches the shell's own process whether or not its core still answers, and a call would wait for an answer.
  it("asks nothing over the connection: a signal reaches the process the shell started, and no other core", async () => {
    const { supervisor, pass, answer, exit } = setup()
    supervisor.start()
    const client = await answer()

    void supervisor.stop()
    await pass(1 * MINUTE)
    await exit(0)

    expect(client.call).not.toHaveBeenCalled()
  })

  it("takes the connection closing as part of the stop, not as a connection to make again", async () => {
    const { supervisor, heard, socket, pass, answer, exit, finished } = setup()
    supervisor.start()
    const client = await answer()

    const stopping = supervisor.stop()
    client.close()
    await pass(1 * SECOND)

    expect(supervisor.state).toBe("stopped")
    expect(socket.asked).toBe(1)
    await exit(0)
    expect(await finished(stopping)).toBe(true)
    expect(heard).toEqual(["starting start_requested", "ready connected", "stopped stop_requested"])
  })

  it("kills a ready core that ignores the signal, five seconds after sending it and once only", async () => {
    const { supervisor, processes, pass, answer, exit, finished } = setup()
    supervisor.start()
    await answer()

    const stopping = supervisor.stop()
    await pass(5 * SECOND - 1)
    expect(processes[0].kills).toBe(0)
    await pass(1)

    expect(processes[0]).toMatchObject({ stops: 1, kills: 1 })
    expect(await finished(stopping)).toBe(false)
    await pass(1 * MINUTE)
    expect(processes[0]).toMatchObject({ stops: 1, kills: 1 })
    await exit(9)
    expect(await finished(stopping)).toBe(true)
  })

  it("asks a core that is still starting to end by signal, and ignores the connection it accepts afterwards", async () => {
    const { supervisor, processes, heard, socket, pass, answer, exit, finished } = setup()
    supervisor.start()

    const stopping = supervisor.stop()

    expect(processes[0]).toMatchObject({ stops: 1, kills: 0 })
    expect(await finished(stopping)).toBe(false)
    const late = await answer()
    expect(late.close).toHaveBeenCalledOnce()
    expect(late.call).not.toHaveBeenCalled()
    expect(supervisor.client).toBeNull()
    expect(socket.asked).toBe(1)

    await exit(0)

    expect(await finished(stopping)).toBe(true)
    await pass(1 * MINUTE)
    expect(processes).toHaveLength(1)
    expect(processes[0]).toMatchObject({ stops: 1, kills: 0 })
    expect(heard).toEqual(["starting start_requested", "stopped stop_requested"])
  })

  it("kills a core that was still starting and ignores the signal, five seconds after sending it and once only", async () => {
    const { supervisor, processes, logged, pass, exit, finished } = setup()
    supervisor.start()

    const stopping = supervisor.stop()
    await pass(5 * SECOND - 1)
    expect(processes[0].kills).toBe(0)
    await pass(1)
    expect(processes[0].kills).toBe(1)

    await pass(1 * MINUTE)
    expect(processes[0]).toMatchObject({ stops: 1, kills: 1 })
    expect(logged.filter((line) => line.includes("not ready in time"))).toEqual([])
    expect(await finished(stopping)).toBe(false)
    await exit(9)
    expect(await finished(stopping)).toBe(true)
  })

  it("stops trying the socket of a core that is still starting, whatever the try under way comes to", async () => {
    const { supervisor, socket, pass, refuse } = setup()
    supervisor.start()

    void supervisor.stop()
    await refuse()
    await pass(1 * MINUTE)

    expect(socket.asked).toBe(1)
  })

  it("makes no try that was already due when the stop was asked for", async () => {
    const { supervisor, socket, pass, refuse } = setup()
    supervisor.start()
    await refuse()

    void supervisor.stop()
    await pass(1 * MINUTE)

    expect(socket.asked).toBe(1)
  })

  it("is done at once while the core waits to be started again, and that start never comes", async () => {
    const { supervisor, processes, heard, pass, exit, finished } = setup()
    supervisor.start()
    await exit()
    expect(supervisor.state).toBe("restarting")

    expect(await finished(supervisor.stop())).toBe(true)

    await pass(1 * MINUTE)
    expect(processes).toHaveLength(1)
    expect(heard.at(-1)).toBe("stopped stop_requested")
  })

  it("does not start the core again when its process goes by itself during the stop", async () => {
    const { supervisor, processes, logged, pass, answer, exit, finished } = setup()
    supervisor.start()
    await answer()

    const stopping = supervisor.stop()
    await exit(1)

    expect(await finished(stopping)).toBe(true)
    expect(supervisor.state).toBe("stopped")
    expect(logged.at(-1)).toBe('info [core] process exited {"code":1}')
    await pass(1 * MINUTE)
    expect(processes).toHaveLength(1)
    expect(processes[0].kills).toBe(0)
  })

  it("only waits for a core it had already set about killing: no signal, and no second kill", async () => {
    const { supervisor, processes, socket, pass, exit, finished } = setup()
    socket.silent = true
    supervisor.start()
    await pass(120 * SECOND)
    expect(processes[0].kills).toBe(1)

    const stopping = supervisor.stop()
    await pass(1 * MINUTE)

    expect(processes[0]).toMatchObject({ stops: 0, kills: 1 })
    expect(await finished(stopping)).toBe(false)
    await exit(9)
    expect(await finished(stopping)).toBe(true)
  })

  it("is the same stop however often it is asked for", async () => {
    const { supervisor, processes, answer } = setup()
    supervisor.start()
    await answer()

    expect(supervisor.stop()).toBe(supervisor.stop())
    expect(processes[0].stops).toBe(1)
  })

  it("leaves nothing to start: neither a later start nor a core that was never started", async () => {
    const started = setup()
    started.supervisor.start()
    await started.answer()
    void started.supervisor.stop()
    await started.exit(0)
    started.supervisor.start()
    await started.pass(1 * MINUTE)
    expect(started.processes).toHaveLength(1)

    const never = setup()
    expect(await never.finished(never.supervisor.stop())).toBe(true)
    never.supervisor.start()
    await never.pass(1 * MINUTE)
    expect(never.processes).toHaveLength(0)
    expect(never.heard).toEqual(["stopped stop_requested"])
  })

  it("leaves a core that had failed stopped, with nothing to wait for", async () => {
    const { supervisor, heard, pass, exit, finished } = setup()
    supervisor.start()
    for (const seconds of [1, 2, 5, 10]) {
      await exit()
      await pass(seconds * SECOND)
    }
    await exit()
    expect(supervisor.state).toBe("failed")

    expect(await finished(supervisor.stop())).toBe(true)
    expect(heard.at(-1)).toBe("stopped stop_requested")
  })
})

describe("what the supervisor says of the core's state", () => {
  it("is the state with the reason the core came to it, which is none before its first start", async () => {
    const { supervisor, pass, answer, exit } = setup()
    expect(supervisor.status).toEqual({ state: "stopped", reason: null })

    supervisor.start()
    expect(supervisor.status).toEqual({ state: "starting", reason: "start_requested" })
    await answer()
    expect(supervisor.status).toEqual({ state: "ready", reason: "connected" })
    await exit()
    expect(supervisor.status).toEqual({ state: "restarting", reason: "process_exited" })
    await pass(1 * SECOND)
    expect(supervisor.status).toEqual({ state: "starting", reason: "restart_due" })
    void supervisor.stop()
    expect(supervisor.status).toEqual({ state: "stopped", reason: "stop_requested" })
  })

  // The start is over before anything that asks is set up, so the reason has to be there to read afterwards.
  it("is still the reason of a start that failed at once, for whoever asks later", () => {
    const { supervisor } = setup({ forkFails: () => true })

    supervisor.start()

    expect(supervisor.status).toEqual({ state: "restarting", reason: "spawn_failed" })
  })
})

describe("what the supervisor logs", () => {
  it("is every change of state with its reason, and no more than counts and codes beside it", async () => {
    const { supervisor, logged, pass, answer, refuse, exit } = setup()
    supervisor.start()
    await refuse("ENOENT")
    await pass(50)
    await answer()
    await exit(1)
    await pass(1 * SECOND)
    await answer()
    void supervisor.stop()
    await exit(0)

    expect(logged).toEqual([
      'info [core] state starting {"reason":"start_requested"}',
      'info [core] state ready {"reason":"connected","refusals":1}',
      'warn [core] state restarting {"reason":"process_exited","code":1,"delayMs":1000}',
      'info [core] state starting {"reason":"restart_due"}',
      'info [core] state ready {"reason":"connected","refusals":0}',
      'info [core] state stopped {"reason":"stop_requested"}',
      'info [core] process exited {"code":0}'
    ])
  })
})
