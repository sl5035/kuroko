import type { CoreConnection } from "@kuroko/core/client"
import {
  createClient,
  EVENT_NAMES,
  EVENTS,
  METHOD_NAMES,
  METHODS,
  type ErrorCode,
  type MethodResult,
  RpcError,
  SECRET_NAMES,
  SETTING_KEYS,
  SETTINGS,
  WINDOW_EVENTS,
  WINDOW_METHODS,
  type Client
} from "@kuroko/protocol"
import { afterEach, describe, expect, it, vi } from "vitest"

type Handler = (event: unknown, ...args: unknown[]) => unknown

// Electron's ipcMain, reduced to keeping the handlers it is given.
const fake = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }))
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => fake.handlers.set(channel, handler), on: () => {} }
}))

import { RunAnswers } from "../src/main/answers/runAnswers"
import { screenQuestions } from "../src/main/answers/screen"
import { isFileAt, sourceOpener } from "../src/main/answers/sources"
import { registerIpc } from "../src/main/bridge"
import { relayCore } from "../src/main/bridge/core"
import { Supervisor } from "../src/main/supervisor/supervisor"
import type { CoreCallReply } from "../src/shared/ipc"
import { ownTestCore } from "./ownTestCore"

afterEach(() => {
  fake.handlers.clear()
  vi.restoreAllMocks()
})

// Typed by the protocol, so that a member the health result gains is asked for here by the compiler.
const HEALTH: MethodResult<"health"> = {
  status: "ok",
  coreVersion: "1.2.3",
  uptimeMs: 5,
  schemaVersion: 1,
  vectorSearch: true,
  eventLoopDelayMs: { p50: 1, p99: 2 },
  jobs: { pending: 0, running: 0, failed: 0 },
  sttProvider: null,
  session: "idle",
  models: { answer: true, embedding: true },
  vectors: { embedded: 0, waiting: 0 },
  notes: { read: 0, waiting: 0, failing: 0, failure: null, unembedded: 0 },
  backups: { newestAt: null, owed: false, failed: false, secondFolder: "none" }
}
/** Every setting as a new core has it, read from the protocol's table: the app keeps no list of the settings. */
const SETTINGS_AS_NEW = Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTINGS[key].default]))
/** The methods the protocol has and keeps from windows, which is most of them. */
const KEPT_FROM_WINDOWS = METHOD_NAMES.filter((name) => !WINDOW_METHODS.includes(name))
const UNAVAILABLE = { ok: false, error: { code: "unavailable" } }
/** The id of the process the stand-in for the supervisor's core runs in, which that core gives in its hello. */
const CORE_PID = 4001

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Timers that run when the test runs them: each is kept, with its wait, until it is cancelled. */
function heldTimers() {
  const waiting: Array<{ fn: () => void; ms: number }> = []
  const setTimer = (fn: () => void, ms: number): (() => void) => {
    const timer = { fn, ms }
    waiting.push(timer)
    return () => {
      if (waiting.includes(timer)) waiting.splice(waiting.indexOf(timer), 1)
    }
  }
  return { waiting, setTimer }
}

/**
 * A connection to the core, as much of one as the shell touches. `answer` is what the core makes of a call, and
 * `emit` what the connection does when the core sends an event: it tells whoever listens for that event.
 */
function fakeClient(answer: (method: string, params: unknown, options?: { signal?: AbortSignal }) => Promise<unknown> = async () => ({})) {
  const listeners = new Map<string, Array<(params: unknown) => void>>()
  let close = (): void => {}
  const closed = new Promise<void>((resolve) => {
    close = resolve
  })
  return {
    hello: { pid: CORE_PID },
    call: vi.fn(answer),
    on: vi.fn((event: string, listener: (params: unknown) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return () => {}
    }),
    subscribe: vi.fn(async (_topics: string[]): Promise<void> => {}),
    close: vi.fn(() => close()),
    closed,
    emit(event: string, params: unknown): void {
      for (const listener of listeners.get(event) ?? []) listener(params)
    },
    /** The events somebody listens for on this connection. */
    heard: (): string[] => [...listeners.keys()]
  }
}

type FakeClient = ReturnType<typeof fakeClient>

/** The real supervisor over stand-ins: a process the test ends, a socket the test answers, and timers the test runs. */
function supervised() {
  const timers: Array<() => void> = []
  const exits: Array<(code: number) => void> = []
  const attempts: Array<(client: CoreConnection) => void> = []
  const supervisor = new Supervisor({
    fork: () => ({ pid: () => CORE_PID, stop: () => {}, kill: () => {}, onExit: (listener) => void exits.push(listener) }),
    connect: () => new Promise<CoreConnection>((answer) => attempts.push(answer)),
    setTimer: (fn) => {
      timers.push(fn)
      return () => {
        if (timers.includes(fn)) timers.splice(timers.indexOf(fn), 1)
      }
    },
    now: () => 0,
    logger: { info: () => {}, warn: () => {}, error: () => {} }
  })

  /** The core answers on its socket, so the supervisor has `client` for its connection and the core is ready. */
  async function ready(client: FakeClient = fakeClient()): Promise<FakeClient> {
    attempts.at(-1)?.(client as unknown as CoreConnection)
    await settle()
    return client
  }

  /** The core's process ends by itself. */
  async function exit(): Promise<void> {
    exits.at(-1)?.(1)
    await settle()
  }

  /** The wait before the core is started again is over: the timer set last, at its exit, runs. */
  async function startAgain(): Promise<void> {
    timers.pop()?.()
    await settle()
  }

  return { supervisor, ready, exit, startAgain }
}

/** A shell that holds no meeting: everything the core says of its session is for the windows. */
const NO_MEETING = { interruptedBy: (): boolean => false }

/** The bridge's handlers over that supervisor, with `invoke` calling one as the panel's own top-level frame does. */
function bridge(core = supervised(), interruptedBy: (said: unknown) => boolean = NO_MEETING.interruptedBy) {
  const frame = {}
  const panel = { mainFrame: frame }
  const broadcast = vi.fn((_channel: string, _payload: unknown) => {})
  const logged: string[] = []
  const log = (level: string) => (scope: string, message: string, data?: unknown) =>
    void logged.push(`${level} [${scope}] ${message} ${JSON.stringify(data)}`)
  /** The deadlines of the calls that are with the core. */
  const deadlines = heldTimers()
  /** What the relay notes of answers, each call as it was made: these tests say whatever they like in an event. */
  const answers = {
    asked: vi.fn((_answerId: string) => {}),
    cited: vi.fn((_answerId: string, _citations: unknown) => {}),
    readBack: vi.fn((_answer: unknown) => {}),
    changed: vi.fn((_answerIds: readonly string[]) => {}),
    askedAmong: vi.fn((_answerIds: readonly string[]): string[] => []),
    forget: vi.fn((_answerId: string) => {})
  }
  const windows = { kindOf: (contents: unknown) => (contents === panel ? "chat" : null), broadcast, on: () => {} }
  const relay = relayCore({
    core: core.supervisor,
    meeting: { interruptedBy },
    answers,
    windows,
    setTimer: deadlines.setTimer,
    logger: { warn: log("warn"), error: log("error") }
  })
  registerIpc({
    core: core.supervisor,
    relay,
    windows,
    settings: { onChange: () => {}, on: () => {} },
    meeting: { onNotice: () => {} },
    capture: { onStatus: () => {} }
  } as never)

  const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const handler = fake.handlers.get(channel)
    if (!handler) throw new Error(`The bridge has no handler for ${channel}`)
    return handler({ sender: panel, senderFrame: frame }, ...args)
  }
  const call = async (method: unknown, params: unknown): Promise<CoreCallReply> =>
    (await invoke("core:call", method, params)) as CoreCallReply
  /** What every window was sent on a channel, oldest first. */
  const sent = (channel: string): unknown[] => broadcast.mock.calls.filter(([to]) => to === channel).map(([, payload]) => payload)

  return { core, relay, answers, invoke, call, sent, logged, deadlines: deadlines.waiting }
}

/** A bridge whose core is ready, with the connection the supervisor has to it. */
async function readyBridge(answer?: Parameters<typeof fakeClient>[0], interruptedBy?: (said: unknown) => boolean) {
  const made = bridge(supervised(), interruptedBy)
  made.core.supervisor.start()
  const client = await made.core.ready(fakeClient(answer))
  return { ...made, client }
}

describe("a window's call to the core", () => {
  it("reaches the core with what the method's schema made of the params, and comes back with the core's result", async () => {
    const { call, client, logged } = await readyBridge(async () => HEALTH)
    const sentByWindow = {}

    expect(await call("health", sentByWindow)).toStrictEqual({ ok: true, result: HEALTH })

    expect(client.call).toHaveBeenCalledExactlyOnceWith("health", {}, { signal: expect.any(AbortSignal) })
    // The schema's own object goes on, never the one the window sent.
    expect(client.call.mock.calls[0][1]).not.toBe(sentByWindow)
    expect(logged).toEqual([])
  })

  it.each(KEPT_FROM_WINDOWS)("is refused for %s, which the protocol keeps from windows, and never reaches the core", async (method) => {
    const { call, client, logged } = await readyBridge()

    expect(await call(method, {})).toStrictEqual({ ok: false, error: { code: "method_not_found" } })

    expect(client.call).not.toHaveBeenCalled()
    expect(logged).toEqual([`warn [bridge] call refused {"code":"method_not_found","method":"${method}"}`])
  })

  // The name is the window's own text, so the log does not repeat it.
  it.each(["no.such.method", "", "constructor", "__proto__", "HEALTH", " health"])(
    "is refused for %j, which the protocol does not have, the same way",
    async (method) => {
      const { call, client, logged } = await readyBridge()

      expect(await call(method, {})).toStrictEqual({ ok: false, error: { code: "method_not_found" } })

      expect(client.call).not.toHaveBeenCalled()
      expect(logged).toEqual(['warn [bridge] call refused {"code":"method_not_found"}'])
    }
  )

  it.each([[undefined], [null], [7], [["health"]], [{ method: "health" }]])(
    "is refused when what names the method is %j, which is not a text",
    async (method) => {
      const { call, client, logged } = await readyBridge()

      expect(await call(method, {})).toStrictEqual({ ok: false, error: { code: "invalid_request" } })

      expect(client.call).not.toHaveBeenCalled()
      expect(logged).toEqual(['warn [bridge] call refused {"code":"invalid_request"}'])
    }
  )

  it.each([[undefined], [null], ["text"], [[]], [{ planted: "Where is the launch plan?" }]])(
    "is refused with params %j, which the method's schema does not take, before it reaches the core",
    async (params) => {
      const { call, client, logged } = await readyBridge()

      expect(await call("health", params)).toStrictEqual({ ok: false, error: { code: "invalid_params" } })

      expect(client.call).not.toHaveBeenCalled()
      expect(logged).toEqual(['warn [bridge] call refused {"code":"invalid_params","method":"health"}'])
    }
  )

  it("is refused to a sender that is not one of the app's own top-level frames", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { client } = await readyBridge()
    const stranger = { sender: { mainFrame: {} }, senderFrame: {} }

    await expect(fake.handlers.get("core:call")?.(stranger, "health", {})).rejects.toThrow("Untrusted IPC sender")
    await expect(fake.handlers.get("core:state")?.(stranger)).rejects.toThrow("Untrusted IPC sender")

    expect(client.call).not.toHaveBeenCalled()
  })
})

describe("what a window is told when the core refuses or fails", () => {
  it("is the code of the core's error and the key of the words for it, and not a word of the developer's message", async () => {
    const { call, logged } = await readyBridge(async () => {
      throw new RpcError("not_configured", "no key is set for the role answer.fast", {
        messageKey: "errors.modelNotConfigured",
        details: { role: "answer.fast" }
      })
    })

    const reply = await call("health", {})

    expect(reply).toStrictEqual({ ok: false, error: { code: "not_configured", messageKey: "errors.modelNotConfigured" } })
    expect(JSON.stringify(reply)).not.toContain("answer.fast")
    expect(logged).toEqual([])
  })

  it("is the code alone when the core's error has no key", async () => {
    const { call } = await readyBridge(async () => {
      throw new RpcError("rate_limited", "the provider answered 429 to request 12")
    })

    expect(await call("health", {})).toStrictEqual({ ok: false, error: { code: "rate_limited" } })
  })

  it("is internal for any other failure, of which the log keeps the name and nothing it says", async () => {
    class SocketGoneError extends Error {
      override name = "SocketGoneError"
    }
    const { call, logged } = await readyBridge(async () => {
      throw new SocketGoneError("lost while asking: where is the launch plan?")
    })

    const reply = await call("health", {})

    expect(reply).toStrictEqual({ ok: false, error: { code: "internal" } })
    expect(logged).toEqual(['error [bridge] call failed {"method":"health","error":"SocketGoneError"}'])
  })

  it("is unavailable whenever the core is not ready: before it starts, while it starts, and once it has gone", async () => {
    const { core, call, logged } = bridge()
    expect(await call("health", {})).toStrictEqual(UNAVAILABLE)

    core.supervisor.start()
    expect(await call("health", {})).toStrictEqual(UNAVAILABLE)

    const client = await core.ready(fakeClient(async () => HEALTH))
    expect(await call("health", {})).toStrictEqual({ ok: true, result: HEALTH })

    await core.exit()
    expect(core.supervisor.state).toBe("restarting")
    expect(await call("health", {})).toStrictEqual(UNAVAILABLE)
    expect(client.call).toHaveBeenCalledOnce()
    // The window did nothing wrong, so none of this is logged as a refusal.
    expect(logged).toEqual([])
  })
})

// A core that is suspended or stuck answers nothing, and its connection stays open: only a deadline ends such a call.
describe("a window's call that the core does not answer", () => {
  /** The protocol's own client on a connection whose other end says nothing, unless the test speaks for it. */
  function silentCore() {
    const sent: string[] = []
    let receive = (_data: string): void => {}
    const client = createClient({
      send: (data) => void sent.push(String(data)),
      close: () => {},
      onMessage: (fn) => void (receive = fn),
      onClose: () => {}
    })
    const faults: RpcError[] = []
    client.onProtocolError((err) => faults.push(err))
    /** Answers the client's latest request for a method, as the core would. */
    const answer = (method: string, result: object): void => {
      const requests = sent.map((text) => JSON.parse(text) as { id: number; method: string })
      receive(JSON.stringify({ jsonrpc: "2.0", id: requests.findLast((request) => request.method === method)?.id, result }))
    }
    /** Refuses the client's latest request for a method, as the core would. */
    const refuse = (method: string, code: ErrorCode): void => {
      const requests = sent.map((text) => JSON.parse(text) as { id: number; method: string })
      const id = requests.findLast((request) => request.method === method)?.id
      receive(JSON.stringify({ jsonrpc: "2.0", id, error: new RpcError(code, "the core refused the call").toObject() }))
    }
    /** What the client was asked to send the core for a method: the params of each request, oldest first. */
    const asked = (method: string): unknown[] =>
      sent
        .map((text) => JSON.parse(text) as { method: string; params: unknown })
        .filter((request) => request.method === method)
        .map(({ params }) => params)
    return { client, faults, answer, refuse, asked }
  }

  function relayTo(client: Client) {
    const deadlines = heldTimers()
    const logger = { warn: vi.fn(), error: vi.fn() }
    const answers = new RunAnswers()
    const relay = relayCore({
      core: { client, onChange: () => {} },
      meeting: NO_MEETING,
      answers,
      windows: { broadcast: () => {} },
      setTimer: deadlines.setTimer,
      logger
    })
    return { relay, logger, answers, deadlines: deadlines.waiting }
  }

  const QUESTION = { question: "Who owns the billing migration?" }
  /** The first bytes of a JPEG, as base64: what the protocol takes as a picture of that kind. */
  const PICTURE = { mediaType: "image/jpeg", base64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64") } as const
  type Relay = ReturnType<typeof relayTo>["relay"]

  // The asker was told that the core is not running, so nobody follows an answer the core begins once it runs on:
  // it would be worked out, sent to a model and paid for unseen, and a picture of the screen would go with it.
  it.each([
    ["a window's question", (relay: Relay) => relay.call("answer.ask", QUESTION)],
    ["the shell's own question about the screen", (relay: Relay) => relay.ask({ ...QUESTION, image: PICTURE })]
  ])("has the core stop the answer it begins late for %s that was given up, and notes nothing of it", async (_whose, ask) => {
    const core = silentCore()
    const { relay, logger, answers, deadlines } = relayTo(core.client)
    let reply: CoreCallReply | undefined

    void ask(relay).then((given) => (reply = given))
    await settle()
    deadlines[0].fn()
    await settle()
    expect(reply).toStrictEqual(UNAVAILABLE)
    expect(core.asked("answer.cancel")).toEqual([])

    // The core runs on and takes the question, which was with it all along.
    core.answer("answer.ask", { answerId: "a7" })
    await settle()

    expect(core.asked("answer.cancel")).toEqual([{ answerId: "a7" }])
    // The cancelling has 15 seconds of its own.
    expect(deadlines.map(({ ms }) => ms)).toEqual([15_000])
    core.answer("answer.cancel", { cancelled: true })
    await settle()
    expect(deadlines).toEqual([])
    expect(answers.ids()).toEqual([])
    expect(logger.warn.mock.calls.slice(1)).toEqual([["bridge", "late answer stopped", { answerId: "a7", wasRunning: true }]])
    expect(logger.error).not.toHaveBeenCalled()
    expect(core.faults).toEqual([])
  })

  it("says in the log when the core does not stop an answer it began late: by the code, or that it answered nothing", async () => {
    const givenUp = async () => {
      const core = silentCore()
      const made = relayTo(core.client)
      void made.relay.call("answer.ask", QUESTION)
      await settle()
      made.deadlines[0].fn()
      await settle()
      core.answer("answer.ask", { answerId: "a8" })
      await settle()
      return { core, ...made }
    }

    const refused = await givenUp()
    refused.core.refuse("answer.cancel", "internal")
    await settle()
    expect(refused.logger.warn.mock.calls.slice(1)).toEqual([["bridge", "late answer not stopped", { answerId: "a8", code: "internal" }]])

    const silent = await givenUp()
    silent.deadlines[0].fn()
    await settle()
    expect(silent.logger.warn.mock.calls.slice(1)).toEqual([
      ["bridge", "call not answered", { method: "answer.cancel", waitedMs: 15_000 }],
      ["bridge", "late answer not stopped", { answerId: "a8", code: "unavailable" }]
    ])
  })

  it("stops nothing for a question the core refuses late, and nothing for one it took in time", async () => {
    const core = silentCore()
    const { relay, answers, deadlines } = relayTo(core.client)
    void relay.call("answer.ask", QUESTION)
    await settle()
    deadlines[0].fn()
    await settle()
    core.refuse("answer.ask", "unavailable")
    await settle()
    expect(core.asked("answer.cancel")).toEqual([])

    const taken = relay.call("answer.ask", QUESTION)
    await settle()
    core.answer("answer.ask", { answerId: "a9" })
    expect(await taken).toStrictEqual({ ok: true, result: { answerId: "a9" } })
    await settle()
    expect(core.asked("answer.cancel")).toEqual([])
    expect(answers.ids()).toEqual(["a9"])
    expect(deadlines).toEqual([])
  })

  it("is answered unavailable after 15 seconds and not sooner, and the answer that comes later is dropped", async () => {
    const core = silentCore()
    const { relay, logger, deadlines } = relayTo(core.client)
    let reply: CoreCallReply | undefined

    void relay.call("health", {}).then((given) => (reply = given))
    await settle()
    expect(reply).toBeUndefined()
    expect(deadlines.map(({ ms }) => ms)).toEqual([15_000])

    deadlines[0].fn()
    await settle()

    expect(reply).toStrictEqual(UNAVAILABLE)
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("bridge", "call not answered", { method: "health", waitedMs: 15_000 })
    expect(logger.error).not.toHaveBeenCalled()
    // The connection no longer waits for it: an answer that comes after all is for a call given up, and goes nowhere.
    core.answer("health", HEALTH)
    expect(core.faults).toEqual([])
  })

  it("is given up on the connection too, which a call left waiting there would fill for as long as the core said nothing", async () => {
    // As the protocol's client does: a call that is given up rejects, and is waited for no longer.
    const hung = (_method: string, _params: unknown, options?: { signal?: AbortSignal }): Promise<unknown> =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new RpcError("cancelled", "health call 2 was cancelled")))
      })
    const { call, client, deadlines, logged } = await readyBridge(hung)

    const reply = call("health", {})
    await settle()
    expect(client.call.mock.calls[0][2]?.signal?.aborted).toBe(false)
    deadlines[0].fn()

    expect(await reply).toStrictEqual(UNAVAILABLE)
    expect(client.call.mock.calls[0][2]?.signal?.aborted).toBe(true)
    expect(logged).toEqual(['warn [bridge] call not answered {"method":"health","waitedMs":15000}'])
  })

  it("leaves the connection to carry the calls made after it", async () => {
    const core = silentCore()
    const { relay, deadlines } = relayTo(core.client)
    void relay.call("health", {})
    await settle()
    deadlines[0].fn()
    await settle()

    const second = relay.call("health", {})
    await settle()
    core.answer("health", HEALTH)

    expect(await second).toStrictEqual({ ok: true, result: HEALTH })
    expect(deadlines).toEqual([])
  })

  it("has no deadline left once the core has answered, whatever the answer", async () => {
    const { call, deadlines } = await readyBridge(async () => HEALTH)
    await call("health", {})
    expect(deadlines).toEqual([])

    const failing = await readyBridge(async () => {
      throw new RpcError("rate_limited", "the provider answered 429 to request 12")
    })
    await failing.call("health", {})
    expect(failing.deadlines).toEqual([])
  })
})

// A quit waits for these before it stops the core: the page of a window that closes sends what it had still to save.
describe("the calls of windows that the core has still to answer", () => {
  it("are none while no window has asked, and none again once each has its answer", async () => {
    let answer = (_result: unknown): void => {}
    const { relay, call } = await readyBridge(() => new Promise((resolve) => (answer = resolve)))
    let settled = 0
    const count = (): void => void (settled += 1)

    void relay.settled().then(count)
    await settle()
    expect(settled).toBe(1)

    const reply = call("settings.update", { changes: { "answer.notes": "I lead QA" } })
    void relay.settled().then(count)
    await settle()
    expect(settled).toBe(1)

    answer({ settings: SETTINGS_AS_NEW })
    expect(await reply).toStrictEqual({ ok: true, result: { settings: SETTINGS_AS_NEW } })
    await settle()
    expect(settled).toBe(2)
  })

  it("are answered for it too when they are given up, refused or failed", async () => {
    const { relay, call, deadlines } = await readyBridge(() => new Promise(() => {}))
    let settled = false

    void call("health", {})
    void call("session.start", { keep: true })
    void call("health", { made: "up" })
    void relay.settled().then(() => (settled = true))
    await settle()
    expect(settled).toBe(false)

    deadlines[0].fn()
    await settle()
    expect(settled).toBe(true)
  })
})

describe("the core's state, for a window", () => {
  it("is what the supervisor says when the window asks: the state, and the reason for it", async () => {
    const { core, invoke } = bridge()
    expect(await invoke("core:state")).toEqual({ state: "stopped", reason: null })

    core.supervisor.start()
    expect(await invoke("core:state")).toEqual({ state: "starting", reason: "start_requested" })

    await core.ready()
    expect(await invoke("core:state")).toEqual({ state: "ready", reason: "connected" })
  })

  it("is sent to every window at each change, with the reason for the change", async () => {
    const { core, sent } = bridge()

    core.supervisor.start()
    await core.ready()
    await core.exit()
    await core.startAgain()
    await core.ready()
    void core.supervisor.stop()

    expect(sent("core:state")).toEqual([
      { state: "starting", reason: "start_requested" },
      { state: "ready", reason: "connected" },
      { state: "restarting", reason: "process_exited" },
      { state: "starting", reason: "restart_due" },
      { state: "ready", reason: "connected" },
      { state: "stopped", reason: "stop_requested" }
    ])
  })
})

describe("the core's events, for the windows", () => {
  it.each(WINDOW_EVENTS)("pass on %s, which the protocol marks for windows, with what it says", async (event) => {
    const { client, sent } = await readyBridge()
    const said = { said: "by the core" }

    client.emit(event, said)

    expect(sent("core:event")).toEqual([{ event, params: said }])
  })

  // A window takes an idle session for the end of the meeting, and of its own meeting the shell says what became of it.
  it("keep from the windows that a session ended when that only interrupts the shell's meeting, and nothing else", async () => {
    const stopped = { state: "idle", meetingId: "m1", reason: "stop" }
    const asked: unknown[] = []
    const { client, sent } = await readyBridge(undefined, (said) => {
      asked.push(said)
      return said === stopped
    })
    const finished = { state: "idle", meetingId: "m1", reason: "finish" }

    client.emit("session.state", stopped)
    client.emit("session.state", finished)
    client.emit("meetings.changed", { meetingId: "m1" })

    expect(sent("core:event")).toEqual([
      { event: "session.state", params: finished },
      { event: "meetings.changed", params: { meetingId: "m1" } }
    ])
    // Only what is said of the session is the meeting's to judge.
    expect(asked).toEqual([stopped, finished])
  })

  // The relay is handed the windows to tell and nothing else of them: a chip it passes on can show no window and take no focus.
  it("pass on the chip to every window as the core told it, in one message and nothing more", async () => {
    const core = supervised()
    const broadcast = vi.fn((_channel: string, _payload: unknown) => {})
    relayCore({
      core: core.supervisor,
      meeting: NO_MEETING,
      answers: { asked: () => {}, cited: () => {}, changed: () => {}, readBack: () => {}, askedAmong: () => [], forget: () => {} },
      windows: { broadcast },
      setTimer: heldTimers().setTimer,
      logger: { warn: () => {}, error: () => {} }
    })
    core.supervisor.start()
    const client = await core.ready()
    broadcast.mockClear()

    client.emit("suggestion.state", {
      chip: { answerId: "a1", meetingId: "m1", heard: "Who owns the billing migration now?" },
      paused: false
    })

    expect(broadcast).toHaveBeenCalledExactlyOnceWith("core:event", {
      event: "suggestion.state",
      params: { chip: { answerId: "a1", meetingId: "m1", heard: "Who owns the billing migration now?" }, paused: false }
    })
  })

  // Another part of the shell may have this connection send it an event that no window may hear.
  it("pass on no other event, though the connection tells of one", async () => {
    const { client, sent } = await readyBridge()
    const others = [...EVENT_NAMES.filter((name) => !WINDOW_EVENTS.includes(name)), "an.event.the.protocol.lacks"]

    for (const event of others) client.emit(event, { said: "by the core" })

    expect(sent("core:event")).toEqual([])
    expect(client.heard()).toEqual([...WINDOW_EVENTS])
  })

  it("are asked of the core when it is ready: exactly the ones the protocol marks for windows", async () => {
    const { client, logged } = await readyBridge()

    expect(client.subscribe).toHaveBeenCalledExactlyOnceWith([...WINDOW_EVENTS])
    expect(logged).toEqual([])
  })

  it("are asked for again after the core's process has gone and another has been started", async () => {
    const { core, client: first, sent } = await readyBridge()
    const [event] = WINDOW_EVENTS

    await core.exit()
    await core.startAgain()
    const second = await core.ready()

    expect(second.subscribe).toHaveBeenCalledExactlyOnceWith([...WINDOW_EVENTS])
    expect(first.subscribe).toHaveBeenCalledOnce()
    second.emit(event, { from: "the second core" })
    expect(sent("core:event")).toEqual([{ event, params: { from: "the second core" } }])
  })

  it("are asked for again when a connection that was lost has been made again", async () => {
    const { core, client: first } = await readyBridge()

    first.close()
    await settle()
    expect(core.supervisor.state).toBe("starting")
    const second = await core.ready()

    expect(second.subscribe).toHaveBeenCalledExactlyOnceWith([...WINDOW_EVENTS])
    expect(first.subscribe).toHaveBeenCalledOnce()
  })

  it("are asked of a core that was ready before the bridge was there", async () => {
    const core = supervised()
    core.supervisor.start()
    const client = await core.ready()

    bridge(core)

    expect(client.subscribe).toHaveBeenCalledExactlyOnceWith([...WINDOW_EVENTS])
    expect(client.heard()).toEqual([...WINDOW_EVENTS])
  })

  it("leave a line in the log when the core will not send them: the code of its refusal, and no more", async () => {
    const made = bridge()
    const client = fakeClient()
    client.subscribe.mockRejectedValue(new RpcError("unavailable", "connection closed before events.subscribe call 2 got a response"))
    made.core.supervisor.start()

    await made.core.ready(client)

    expect(made.logged).toEqual(['warn [bridge] events not subscribed to {"error":"unavailable"}'])
  })
})

// The shell holds no answer. Of the ones the app asks for it keeps the ids, and the addresses of their sources, which
// is all a window needs of it to read an answer back from the core and to have a source opened.
describe("what the relay notes of the answers the app asks for", () => {
  const QUESTION = { question: "Who owns the billing migration?" }
  /** The first bytes of a JPEG, as base64: what the protocol takes as a picture of that kind. */
  const PICTURE = { mediaType: "image/jpeg", base64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64") } as const
  const CITED = {
    answerId: "a1",
    citations: [
      {
        n: 1,
        chunkId: "c1",
        source: "linear",
        title: "ENG-101",
        url: "https://linear.example/issue/ENG-101",
        ts: "2026-11-03T10:00:00.000Z",
        visibility: "public"
      },
      {
        n: 2,
        chunkId: "c2",
        source: "meeting",
        title: "Cutover check-in",
        url: null,
        ts: "2026-11-04T10:00:00.000Z",
        visibility: "private"
      }
    ]
  }
  /** That answer as the core has it stored once it has ended: a line that cites its first source, and one that cites its second. */
  const STORED: MethodResult<"answer.get"> = {
    answerId: "a1",
    askedAt: "2026-11-05T09:00:00.000Z",
    question: QUESTION.question,
    state: "cited",
    reason: null,
    error: null,
    lines: [
      {
        n: 1,
        kind: "headline",
        text: "Maya Okafor owns the billing migration",
        citations: [1],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "not_confirmed",
        reason: "unavailable",
        confirmed: false
      },
      {
        n: 2,
        kind: "bullet",
        text: "The cutover is on the tenth",
        citations: [2],
        screenOnly: false,
        general: false,
        meeting: false,
        state: "not_confirmed",
        reason: "unavailable",
        confirmed: false
      }
    ],
    citations: [
      { n: 1, chunkId: "c1", source: "linear" },
      { n: 2, chunkId: "c2", source: "meeting" }
    ],
    timings: { retrievalMs: 12, firstTextMs: 300, firstLineMs: 420, firstConfirmedMs: null, totalMs: 900 },
    verdict: null,
    trail: []
  }
  const TICKET = "https://linear.example/issue/ENG-101"
  const THREAD = "https://slack.example/archives/C01/p1792492500000000"
  /** What the core says of an answer whose two sources both have an address: the ticket, and a thread of the team's chat. */
  const BOTH_LINKED = {
    answerId: "a1",
    citations: [
      CITED.citations[0],
      { n: 2, chunkId: "c3", source: "slack", title: "#billing-migration", url: THREAD, ts: "2026-11-04T10:00:00.000Z" }
    ]
  }
  /** The answer of those two as the core has it stored once it has ended, with a line for each of them likewise. */
  const BOTH_STORED: MethodResult<"answer.get"> = { ...STORED, citations: [STORED.citations[0], { n: 2, chunkId: "c3", source: "slack" }] }
  /** What the log gets of a source that was not opened because the shell has no address under that number of that answer. */
  const NOT_CITED = ["answers", "source not opened", { reason: "not_cited" }]
  /** A core that takes every question, and gives its answer this id. */
  const taking = (answerId: string) => async (method: string) => (method === "answer.ask" ? { answerId } : {})

  it("is the id the core gives the answer to a window's question", async () => {
    const { call, answers } = await readyBridge(taking("a1"))

    expect(await call("answer.ask", QUESTION)).toStrictEqual({ ok: true, result: { answerId: "a1" } })

    expect(answers.asked).toHaveBeenCalledExactlyOnceWith("a1")
  })

  it("is the id of an answer the shell asks for itself, which is asked as a window's is: checked, and with a deadline", async () => {
    const { relay, answers, client, deadlines } = await readyBridge(taking("a2"))
    const asked = relay.ask({ ...QUESTION, image: PICTURE })
    expect(deadlines.map(({ ms }) => ms)).toEqual([15_000])

    expect(await asked).toStrictEqual({ ok: true, result: { answerId: "a2" } })

    // A question stays with the connection when it is given up, for the answer the core may begin late to be heard and stopped.
    expect(client.call).toHaveBeenCalledExactlyOnceWith("answer.ask", { ...QUESTION, image: PICTURE }, {})
    expect(answers.asked).toHaveBeenCalledExactlyOnceWith("a2")
  })

  it("is nothing for a question the core did not take, or that never reached it", async () => {
    // The bridge made last is the one the handlers answer for, so the one a window calls through is made last.
    const away = bridge()
    const refusing = await readyBridge(() => Promise.reject(new RpcError("unavailable", "the core is stopping")))

    expect(await refusing.call("answer.ask", QUESTION)).toStrictEqual({ ok: false, error: { code: "unavailable" } })
    expect(await refusing.relay.ask({ question: "" })).toStrictEqual({ ok: false, error: { code: "invalid_params" } })
    expect(await away.relay.ask(QUESTION)).toStrictEqual(UNAVAILABLE)

    expect(refusing.answers.asked).not.toHaveBeenCalled()
    expect(away.answers.asked).not.toHaveBeenCalled()
  })

  it("is nothing for any other call, whatever its answer holds", async () => {
    const { call, answers } = await readyBridge(async () => ({ answerId: "a9" }))

    await call("answer.cancel", { answerId: "a9" })
    await call("answer.get", { answerId: "a9" })

    expect(answers.asked).not.toHaveBeenCalled()
  })

  // A window asks for a source to be opened once it has been told of it, so the shell has to know of it first.
  it("is the sources the core says an answer cites, noted before any window is told of them", async () => {
    const { client, answers, sent } = await readyBridge()
    const toldBefore: number[] = []
    answers.cited.mockImplementation(() => void toldBefore.push(sent("core:event").length))

    client.emit("answer.citations", CITED)

    expect(answers.cited).toHaveBeenCalledExactlyOnceWith("a1", CITED.citations)
    expect(toldBefore).toEqual([0])
    expect(sent("core:event")).toEqual([{ event: "answer.citations", params: CITED }])
  })

  it("is that an answer has gone, when the core answers a window that it has none with that id, and for no other refusal", async () => {
    const refusals = [new RpcError("unavailable", "the core is stopping"), new RpcError("not_found", "no answer has that id")]
    const { call, answers } = await readyBridge(() => Promise.reject(refusals.shift() ?? new Error("not asked for")))

    expect(await call("answer.get", { answerId: "a1" })).toStrictEqual({ ok: false, error: { code: "unavailable" } })
    expect(answers.forget).not.toHaveBeenCalled()
    expect(await call("answer.get", { answerId: "a1" })).toStrictEqual({ ok: false, error: { code: "not_found" } })

    expect(answers.forget).toHaveBeenCalledExactlyOnceWith("a1")
  })

  it("is asked of the core for each answer of the app's that the core says changed, and the one that is gone is let go of", async () => {
    const stored = { answerId: "a1", lines: [] }
    const { client, answers, sent } = await readyBridge(async (method, params) => {
      if (method !== "answer.get") return {}
      if ((params as { answerId: string }).answerId === "a1") return stored
      throw new RpcError("not_found", "no answer has that id")
    })
    answers.askedAmong.mockReturnValue(["a1", "a2"])
    const changed = { answerIds: ["a1", "elsewhere", "a2"] }

    client.emit("answers.changed", changed)
    await settle()

    expect(answers.askedAmong).toHaveBeenCalledExactlyOnceWith(changed.answerIds)

    // Every window hears of the change at once, and asks for itself: the shell asks only after the answers it lists.
    expect(sent("core:event")).toEqual([{ event: "answers.changed", params: changed }])
    expect(client.call.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["answer.get", { answerId: "a1" }],
      ["answer.get", { answerId: "a2" }]
    ])
    expect(answers.forget).toHaveBeenCalledExactlyOnceWith("a2")
  })

  // A window that hears that an answer changed is to find no address left of what it cited, whoever asked for it.
  it("is every answer the core says changed, asked for or only heard of, noted before any window is told of the change", async () => {
    const { client, answers, sent } = await readyBridge()
    const toldBefore: number[] = []
    answers.changed.mockImplementation(() => void toldBefore.push(sent("core:event").length))
    const changed = { answerIds: ["a1", "elsewhere"] }

    client.emit("answers.changed", changed)

    expect(answers.changed).toHaveBeenCalledExactlyOnceWith(changed.answerIds)
    // The core names the answers of its other clients too: being named makes none of them one the app asked for.
    expect(answers.asked).not.toHaveBeenCalled()
    expect(toldBefore).toEqual([0])
    expect(sent("core:event")).toEqual([{ event: "answers.changed", params: changed }])
  })

  it("is that a source of an answer which went with its meeting is opened no more, and that no window is listed that answer", async () => {
    const core = supervised()
    const answers = new RunAnswers()
    const relay = relayCore({
      core: core.supervisor,
      meeting: NO_MEETING,
      answers,
      windows: { broadcast: () => {} },
      setTimer: heldTimers().setTimer,
      logger: { warn: () => {}, error: () => {} }
    })
    core.supervisor.start()
    const gone = new Set<string>()
    const client = await core.ready(
      fakeClient(async (method, params) => {
        if (method === "answer.ask") return { answerId: "a1" }
        if (method === "answer.get" && gone.has((params as { answerId: string }).answerId)) {
          throw new RpcError("not_found", "no answer has that id")
        }
        return method === "answer.get" ? { ...STORED, lines: [] } : {}
      })
    )
    const opened: string[] = []
    const open = sourceOpener({
      answers,
      openExternal: async (url) => void opened.push(url),
      revealFile: (file) => void opened.push(file),
      isFile: isFileAt,
      logger: { warn: () => {} }
    })
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", CITED)
    const whileCited = await open({ answerId: "a1", n: 1 })

    // Named while the core still has it, the answer stays: what it lost is its lines, and with them every source it cited.
    client.emit("answers.changed", { answerIds: ["a1"] })
    await settle()
    const whileStored = { ids: answers.ids(), opened: await open({ answerId: "a1", n: 1 }) }
    gone.add("a1")
    client.emit("answers.changed", { answerIds: ["a1"] })
    await settle()

    expect(whileCited).toBe(true)
    expect(whileStored).toEqual({ ids: ["a1"], opened: false })
    expect(answers.ids()).toEqual([])
    expect(await open({ answerId: "a1", n: 1 })).toBe(false)
    expect(opened).toEqual(["https://linear.example/issue/ENG-101"])
  })

  it("is what the core has stored of an answer, each time one is read back: for a window, and for the shell itself", async () => {
    const { call, client, answers } = await readyBridge(async (method) => (method === "answer.get" ? STORED : {}))
    answers.askedAmong.mockReturnValue(["a1"])

    expect(await call("answer.get", { answerId: "a1" })).toStrictEqual({ ok: true, result: STORED })
    expect(answers.readBack.mock.calls).toEqual([[STORED]])
    client.emit("answers.changed", { answerIds: ["a1"] })
    await settle()

    expect(answers.readBack.mock.calls).toEqual([[STORED], [STORED]])
    expect(answers.forget).not.toHaveBeenCalled()
  })

  /**
   * The relay and what opens a source over the answers of one run, as the shell makes them, on a core that takes every
   * question as `a1` and gives `stored` each time that answer is read back. Nothing is opened but in `opened`.
   */
  async function readingBack(stored: MethodResult<"answer.get">) {
    const core = supervised()
    const answers = new RunAnswers()
    /** The deadlines of the calls that are with the core. */
    const deadlines = heldTimers()
    const relay = relayCore({
      core: core.supervisor,
      meeting: NO_MEETING,
      answers,
      windows: { broadcast: () => {} },
      setTimer: deadlines.setTimer,
      logger: { warn: () => {}, error: () => {} }
    })
    core.supervisor.start()
    const client = await core.ready(
      fakeClient(async (method) => {
        if (method === "answer.ask") return { answerId: "a1" }
        return method === "answer.get" ? stored : {}
      })
    )
    const opened: string[] = []
    const warn = vi.fn()
    const open = sourceOpener({
      answers,
      openExternal: async (url) => void opened.push(url),
      revealFile: (file) => void opened.push(file),
      isFile: isFileAt,
      logger: { warn }
    })
    /** Whether each of the answer's two sources was opened when a window asked for it, the ticket first. */
    const openBoth = async (): Promise<boolean[]> => [await open({ answerId: "a1", n: 1 }), await open({ answerId: "a1", n: 2 })]
    return { relay, client, answers, openBoth, opened, warn, deadlines: deadlines.waiting }
  }

  // A source the answer's model was sent is deleted: the core erases the answer's lines, keeps the answer and names it.
  it("is that a source of an answer which lost its lines is opened no more, and that the answer is still listed for a window", async () => {
    // The core goes on naming what such an answer cited, the deleted source among it.
    const { relay, client, answers, openBoth, opened, warn } = await readingBack({ ...BOTH_STORED, lines: [] })
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)
    const kept = [answers.sourceOf("a1", 1), answers.sourceOf("a1", 2)]

    client.emit("answers.changed", { answerIds: ["a1"] })
    await settle()

    expect(kept).toEqual([
      { url: TICKET, source: "linear" },
      { url: THREAD, source: "slack" }
    ])
    expect(await openBoth()).toEqual([false, false])
    expect(opened).toEqual([])
    // Each is refused as a source of an answer the app never asked for is.
    expect(warn.mock.calls).toEqual([NOT_CITED, NOT_CITED])
    expect(answers.ids()).toEqual(["a1"])
  })

  // The core names an answer only as it loses its lines or as it goes, so its word is enough: no read of it is waited for.
  it("is that no source of an answer the core says changed is opened from then on, whatever comes of the shell's read of it", async () => {
    const { relay, client, answers, openBoth, opened, deadlines } = await readingBack(BOTH_STORED)
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)
    // A core that is stuck says nothing more.
    client.call.mockReturnValue(new Promise(() => {}))

    client.emit("answers.changed", { answerIds: ["a1"] })
    await settle()
    const whileReading = await openBoth()
    deadlines[0].fn()
    await settle()

    expect(whileReading).toEqual([false, false])
    expect(await openBoth()).toEqual([false, false])
    expect(opened).toEqual([])
    expect(answers.ids()).toEqual(["a1"])
  })

  // The shell reads an answer back by itself only once the core has named it, which the core does as the answer loses its lines.
  it("is that an answer which a window reads back with its lines keeps its sources", async () => {
    const { relay, client, openBoth, opened } = await readingBack(BOTH_STORED)
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)

    await relay.call("answer.get", { answerId: "a1" })

    expect(await openBoth()).toEqual([true, true])
    expect(opened).toEqual([TICKET, THREAD])
  })

  // A read the core does not answer says nothing of the answer's lines, so what they cite is kept.
  it("is that an answer keeps its sources when a window's read of it is given up", async () => {
    const { relay, client, openBoth, opened, deadlines } = await readingBack(BOTH_STORED)
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)
    // A core that is stuck says nothing more.
    client.call.mockReturnValue(new Promise(() => {}))

    const reading = relay.call("answer.get", { answerId: "a1" })
    await settle()
    deadlines[0].fn()

    expect(await reading).toStrictEqual(UNAVAILABLE)
    expect(await openBoth()).toEqual([true, true])
    expect(opened).toEqual([TICKET, THREAD])
  })

  // A window reads an answer back as it ends, and again each time a core is ready: no event names what was erased meanwhile.
  // However an answer ends, it keeps the lines shown before: one that nothing is recorded for has shown none.
  it.each(["cited", "partial", "conflicting", "failed", "cancelled"] as const)(
    "is that an answer which ended as %s, read back with its lines and later with none, has neither of its sources opened any more",
    async (state) => {
      const stored: MethodResult<"answer.get"> = { ...BOTH_STORED, state, error: state === "failed" ? "provider_error" : null }
      const { relay, client, openBoth, opened } = await readingBack(stored)
      await relay.call("answer.ask", QUESTION)
      client.emit("answer.citations", BOTH_LINKED)
      await relay.call("answer.get", { answerId: "a1" })
      const whileItHadLines = await openBoth()

      client.call.mockResolvedValue({ ...stored, lines: [] })
      await relay.call("answer.get", { answerId: "a1" })

      expect(whileItHadLines).toEqual([true, true])
      expect(await openBoth()).toEqual([false, false])
      expect(opened).toEqual([TICKET, THREAD])
    }
  )

  // The core erases an answer's lines all at once. The shell holds itself to what an answer is read back as, a source at a time.
  it("is that an answer which is read back citing one of its two sources has that one opened, and the other no more", async () => {
    const { relay, client, openBoth, opened } = await readingBack({ ...BOTH_STORED, lines: [BOTH_STORED.lines[1]] })
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)

    await relay.call("answer.get", { answerId: "a1" })

    expect(await openBoth()).toEqual([false, true])
    expect(opened).toEqual([THREAD])
  })

  // An answer's lines are stored when it ends: a window that is made while one is worked out reads it back with none.
  it("is that an answer which is still worked out keeps the sources the core told of, though it is read back with no line", async () => {
    const { relay, client, openBoth, opened } = await readingBack({
      ...BOTH_STORED,
      state: "running",
      lines: [],
      citations: [],
      timings: null
    })
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)

    await relay.call("answer.get", { answerId: "a1" })

    expect(await openBoth()).toEqual([true, true])
    expect(opened).toEqual([TICKET, THREAD])
  })

  // A core that starts after one died ends the answer it was working out as interrupted. Read back, it has no line and no timings.
  it("is that an answer whose core died under it has neither of its sources opened any more once a window reads it back", async () => {
    const { relay, client, openBoth, opened } = await readingBack({
      ...BOTH_STORED,
      state: "failed",
      error: "interrupted",
      lines: [],
      citations: [],
      timings: null
    })
    await relay.call("answer.ask", QUESTION)
    client.emit("answer.citations", BOTH_LINKED)

    await relay.call("answer.get", { answerId: "a1" })

    expect(await openBoth()).toEqual([false, false])
    expect(opened).toEqual([])
  })

  it("is what opens a cited source: the address the core sent, for an answer the app asked for, and no other", async () => {
    const core = supervised()
    const answers = new RunAnswers()
    const relay = relayCore({
      core: core.supervisor,
      meeting: NO_MEETING,
      answers,
      windows: { broadcast: () => {} },
      setTimer: heldTimers().setTimer,
      logger: { warn: () => {}, error: () => {} }
    })
    core.supervisor.start()
    const client = await core.ready(fakeClient(taking("a1")))
    const opened: string[] = []
    const open = sourceOpener({
      answers,
      openExternal: async (url) => void opened.push(url),
      revealFile: (file) => void opened.push(file),
      isFile: isFileAt,
      logger: { warn: () => {} }
    })

    client.emit("answer.citations", CITED)
    // The core told of the answer's sources, and the app has not asked for that answer as far as the shell knows.
    expect(await open({ answerId: "a1", n: 1 })).toBe(false)
    await relay.call("answer.ask", QUESTION)

    expect(await open({ answerId: "a1", n: 1 })).toBe(true)
    expect(await open({ answerId: "a1", n: 2 })).toBe(false)
    expect(await open({ answerId: "a1", n: 3 })).toBe(false)
    expect(opened).toEqual(["https://linear.example/issue/ENG-101"])
    expect(answers.ids()).toEqual(["a1"])
  })

  // The core tells what it told so far of a chip's answer inside the call that opens the chip, so its sources come first.
  it("is the answer of a chip the core opened: listed for a window made again, its sources opened, and nothing of one refused", async () => {
    const core = supervised()
    const answers = new RunAnswers()
    const relay = relayCore({
      core: core.supervisor,
      meeting: NO_MEETING,
      answers,
      windows: { broadcast: () => {} },
      setTimer: heldTimers().setTimer,
      logger: { warn: () => {}, error: () => {} }
    })
    const opened: string[] = []
    const frame = {}
    const panel = { mainFrame: frame }
    registerIpc({
      core: core.supervisor,
      relay,
      answers,
      openSource: sourceOpener({
        answers,
        openExternal: async (url) => void opened.push(url),
        revealFile: (file) => void opened.push(file),
        isFile: isFileAt,
        logger: { warn: () => {} }
      }),
      windows: { kindOf: (contents: unknown) => (contents === panel ? "chat" : null), broadcast: () => {}, on: () => {} },
      settings: { onChange: () => {}, on: () => {} },
      meeting: { onNotice: () => {} },
      capture: { onStatus: () => {} }
    } as never)
    const invoke = async (channel: string, ...args: unknown[]): Promise<unknown> => {
      const handler = fake.handlers.get(channel)
      if (!handler) throw new Error(`The bridge has no handler for ${channel}`)
      return handler({ sender: panel, senderFrame: frame }, ...args)
    }
    const client = fakeClient()
    client.call.mockImplementation(async (method, params) => {
      if (method !== "suggestion.open") return {}
      const { answerId } = params as { answerId: string }
      client.emit("answer.citations", { ...CITED, answerId })
      if (answerId === "a1") return {}
      throw new RpcError("not_found", "no answer waits to be shown under that id")
    })
    core.supervisor.start()
    await core.ready(client)

    const shown = await invoke("core:call", "suggestion.open", { answerId: "a1" })
    const refused = await invoke("core:call", "suggestion.open", { answerId: "a2" })

    expect([shown, refused]).toStrictEqual([
      { ok: true, result: {} },
      { ok: false, error: { code: "not_found" } }
    ])
    expect(await invoke("answers:ids")).toEqual(["a1"])
    expect(await invoke("answers:open-source", { answerId: "a1", n: 1 })).toBe(true)
    // Its sources were told as for the other, and the app did not ask for it.
    expect(await invoke("answers:open-source", { answerId: "a2", n: 1 })).toBe(false)
    expect(opened).toEqual(["https://linear.example/issue/ENG-101"])
  })
})

// The bridge names no method and no event of its own. These read the protocol's tables on both sides, so marking
// a method or an event for windows there is all it takes, and a bridge that carried more or less would fail here.
describe("what the bridge carries, against what the protocol marks for windows", () => {
  it("is every method marked for windows, and no other", async () => {
    const { call, client } = await readyBridge()
    const carried: string[] = []

    for (const method of METHOD_NAMES) {
      client.call.mockClear()
      // Without params the call is judged all the same: a method the bridge carries gets as far as its schema.
      const reply = await call(method, undefined)
      const turnedAway = !reply.ok && reply.error.code === "method_not_found"
      if (!turnedAway) carried.push(method)
      else expect(client.call).not.toHaveBeenCalled()
    }

    expect(carried).toEqual(METHOD_NAMES.filter((name) => METHODS[name].window))
  })

  it("is every event marked for windows, and no other", async () => {
    const { client, sent } = await readyBridge()
    const marked = EVENT_NAMES.filter((name) => EVENTS[name].window)

    for (const event of EVENT_NAMES) client.emit(event, { from: event })

    expect(sent("core:event")).toEqual(marked.map((event) => ({ event, params: { from: event } })))
    expect(client.subscribe).toHaveBeenCalledExactlyOnceWith(marked)
  })

  // With nothing marked, every test above that runs through the marked ones would pass without testing anything.
  it("is not nothing: the protocol marks health for windows, and at least one event", () => {
    expect(WINDOW_METHODS).toContain("health")
    expect(WINDOW_EVENTS.length).toBeGreaterThan(0)
  })

  // Nor is what is kept from windows nothing: were it, the refusals above would have been tried on no method at all.
  it("keeps something from windows: the methods that stop the core, hand it a key, change any setting and run a meeting among them", () => {
    const runAMeeting = ["session.start", "session.pause", "session.resume", "session.finish", "session.discard"]

    expect(KEPT_FROM_WINDOWS).toEqual(expect.arrayContaining(["shutdown", "secrets.set", "settings.set", ...runAMeeting]))
  })
})

// No stand-in for the connection here: the protocol's own client, on the socket of a core started for the test.
describe("the relay on a real connection to a core", () => {
  async function relayed() {
    const core = await ownTestCore()
    const broadcast = vi.fn((_channel: string, _payload: unknown) => {})
    const logger = { warn: vi.fn(), error: vi.fn() }
    const { setTimer } = heldTimers()
    const answers = new RunAnswers()
    const relay = relayCore({
      core: { client: core.client, onChange: () => {} },
      meeting: NO_MEETING,
      answers,
      windows: { broadcast } as never,
      setTimer,
      logger
    })
    return { core, relay, answers, broadcast, logger }
  }

  it("answers a window's call with the core's own answer, and leaves a core alone that a window asks to shut down", async () => {
    const { core, relay, logger } = await relayed()

    expect(await relay.call("health", {})).toMatchObject({ ok: true, result: { status: "ok", vectorSearch: true } })
    expect(await relay.call("shutdown", {})).toStrictEqual({ ok: false, error: { code: "method_not_found" } })

    expect(await core.client.call("health", {})).toMatchObject({ status: "ok" })
    expect(logger.error).not.toHaveBeenCalled()
  })

  // The shell runs a meeting, and starts and stops the capture with it: a window asks the shell, on the meeting's channels.
  it("leaves the core's session alone when a window asks to start one, or to pause, resume, finish or discard the one that runs", async () => {
    const { core, relay, logger } = await relayed()
    const refused = { ok: false, error: { code: "method_not_found" } }

    const start = await relay.call("session.start", { source: "transcript", title: "The okapi review" })
    const before = await relay.call("session.get", {})
    const { meetingId } = await core.client.call("session.start", { source: "transcript" })
    const controls: CoreCallReply[] = []
    for (const control of ["session.pause", "session.resume", "session.finish", "session.discard"]) {
      controls.push(await relay.call(control, {}))
    }

    expect(start).toStrictEqual(refused)
    expect(before).toStrictEqual({ ok: true, result: { state: "idle", meetingId: null } })
    expect(controls).toStrictEqual([refused, refused, refused, refused])
    expect(await relay.call("session.get", {})).toStrictEqual({ ok: true, result: { state: "live", meetingId } })
    // Each refusal is logged, and the title the window sent with its start is in none of them.
    expect(logger.warn).toHaveBeenCalledTimes(5)
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("okapi")
  })

  // A key travels from the shell to the core. A window is told whether one is set, and can neither set one nor read one.
  it("tells a window which keys are set and never a key, and hands the core no key a window sends", async () => {
    const { core, relay } = await relayed()
    const key = "made-up-quoll-key-0123456789"
    const noneSet = SECRET_NAMES.map((name) => ({ name, set: false }))

    const fromWindow = await relay.call("secrets.set", { name: "openai.apiKey", value: "made-up-key-from-a-window" })
    const before = await relay.call("secrets.status", {})
    await core.client.call("secrets.set", { name: "openai.apiKey", value: key })
    const after = await relay.call("secrets.status", {})

    expect(fromWindow).toStrictEqual({ ok: false, error: { code: "method_not_found" } })
    expect(before).toStrictEqual({ ok: true, result: { secrets: noneSet } })
    expect(after).toStrictEqual({ ok: true, result: { secrets: [{ name: "openai.apiKey", set: true }, ...noneSet.slice(1)] } })
    expect(JSON.stringify(after)).not.toContain("quoll")
  })

  it("lets a window read the settings and change those it may, and tells every window which setting changed", async () => {
    const { relay, broadcast, logger } = await relayed()
    const notes = "The okapi team is mine."

    const anySetting = await relay.call("settings.set", { changes: { "answer.notes": notes } })
    const asNew = await relay.call("settings.get", {})
    const changed = await relay.call("settings.update", { changes: { "answer.notes": notes } })
    const unknown = await relay.call("settings.update", { changes: { "answer.mood": "cheerful" } })
    // The core answers in order, so by this answer the event of the change has reached the shell.
    await relay.call("health", {})

    expect(anySetting).toStrictEqual({ ok: false, error: { code: "method_not_found" } })
    expect(asNew).toStrictEqual({ ok: true, result: { settings: SETTINGS_AS_NEW } })
    expect(changed).toStrictEqual({ ok: true, result: { settings: { ...SETTINGS_AS_NEW, "answer.notes": notes } } })
    expect(unknown).toStrictEqual({ ok: false, error: { code: "invalid_params" } })
    expect(broadcast.mock.calls).toEqual([["core:event", { event: "settings.changed", params: { keys: ["answer.notes"] } }]])
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/okapi|cheerful|mood/)
  })

  // No stand-in for the core either: the ids are the core's own, and it has each answer stored under its id at once.
  it("asks the core a window's question and the shell's own about the screen, and notes each answer by the core's id for it", async () => {
    const { relay, answers, logger } = await relayed()
    const picture = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64")
    const askAboutScreen = screenQuestions({
      capture: async () => ({ base64: picture }),
      hideForCapture: () => () => {},
      ask: relay.ask,
      logger
    })

    const typed = await relay.call("answer.ask", { question: "Who owns the billing migration?" })
    const screen = await askAboutScreen("What is on my screen?")

    if (!typed.ok || !screen.ok) throw new Error("the core did not take both questions")
    const { answerId } = typed.result as MethodResult<"answer.ask">
    expect(answers.ids()).toEqual([answerId, screen.answerId])
    expect(await relay.call("answer.get", { answerId })).toMatchObject({
      ok: true,
      result: { question: "Who owns the billing migration?" }
    })
    expect(await relay.call("answer.get", { answerId: screen.answerId })).toMatchObject({
      ok: true,
      result: { question: "What is on my screen?" }
    })
  })

  it("has the core send its events, and passes on what a core that stops says of itself", async () => {
    const { core, relay, broadcast, logger } = await relayed()
    // The core answers in order, so this answer shows that it has dealt with the subscription sent before it.
    await relay.call("health", {})

    await core.core.stop()
    await core.client.closed

    expect(broadcast.mock.calls).toContainEqual(["core:event", { event: "core.status", params: { status: "stopping" } }])
    expect(logger.warn).not.toHaveBeenCalled()
  })
})
