import path from "node:path"
import { connectCore } from "@kuroko/core/client"
import { ScriptedStt } from "@kuroko/core/testing"
import {
  AUDIO_CHANNEL_MICROPHONE,
  AUDIO_CHANNEL_SYSTEM,
  buildErrorResponse,
  buildNotification,
  buildSuccessResponse,
  createClient,
  decodeAudioFrame,
  RpcError,
  type AudioChannel,
  type AudioFrame,
  type EventParams,
  type SecretName
} from "@kuroko/protocol"
import { describe, expect, it, onTestFinished } from "vitest"
import { relayCore, type CoreRelay } from "../src/main/bridge/core"
import type { CaptureManagerStatus, CaptureOptions } from "../src/main/capture/manager"
import { MeetingController, type MeetingConnection, type MeetingStanding } from "../src/main/meeting/controller"
import { finishBeforeQuit } from "../src/main/quit"
import { handOverKeys, type KeyHandOver } from "../src/main/vault/handOver"
import { keychainBox } from "../src/main/vault/secretBox"
import { Vault } from "../src/main/vault/vault"
import { meetingReducer, NO_MEETING, type MeetingAction, type MeetingStanding as WindowStanding } from "../src/renderer/lib/meetingState"
import type { CoreCallReply, CoreEvent, MeetingReply } from "../src/shared/ipc"
import type { MeetingNotice } from "../src/shared/meeting"
import type { CoreState, CoreStatus } from "../src/shared/types"
import { manualTimers } from "./manualTimers"
import { ownTempHome, ownTestCore } from "./ownTestCore"

type Said = EventParams<"session.state">

const DONE: MeetingReply = { ok: true }
/** No answer is asked for in these tests, so the relay has nothing to note of one. */
const NO_ANSWERS = {
  asked: (): void => {},
  cited: (): void => {},
  changed: (): void => {},
  readBack: (): void => {},
  askedAmong: (): string[] => [],
  forget: (): void => {}
}
const FRAME_SAMPLES = 320
/** The calendar event of a made-up meeting whose cue the user clicked. */
const CALENDAR_EVENT = { accountId: "acct-google", eventId: "evt-made-up-1" }

function refusedWith(code: string, messageKey?: string): MeetingReply {
  return { ok: false, error: messageKey === undefined ? { code } : { code, messageKey } } as MeetingReply
}

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** The frame of 20 ms with this number on the capture's clock, whose samples say where on that clock they lie. */
function frame(channel: AudioChannel, index: number): AudioFrame {
  const firstSample = index * FRAME_SAMPLES
  return { channel, firstSample, samples: Int16Array.from({ length: FRAME_SAMPLES }, (_, at) => (firstSample + at) % 30_000) }
}

/**
 * The core's end of a connection, played by the test under the protocol's own client: it answers the session's methods
 * with the core's events in the core's order, and keeps every call it is sent and every frame, as its bytes decode.
 */
function scriptedCore(name = "meeting") {
  let deliver: (data: string | Uint8Array) => void = () => {}
  let closed = (): void => {}
  let subscribed = false
  let muted = false
  let state: "idle" | "live" | "paused" | "finishing" = "idle"
  let meetingId = ""
  let begun = 0
  const asked: Array<{ method: string; params: Record<string, unknown> }> = []
  const frames: AudioFrame[] = []
  let unwritten = 0
  const holding = new Set<string>()
  const held: Array<() => void> = []
  const refusals = new Map<string, RpcError>()
  /** The calls to finish that wait for the session's last words. */
  const finishing: number[] = []

  const send = (message: unknown): void => deliver(JSON.stringify(message))
  const tell = (said: Said["state"], reason: Said["reason"]): void => {
    if (subscribed) send(buildNotification("session.state", { state: said, meetingId, reason }))
  }
  const conflict = (): RpcError => new RpcError("conflict", `the session is ${state}`)

  function finished(): void {
    if (state !== "finishing") return
    state = "idle"
    tell("idle", "finish")
    for (const id of finishing.splice(0)) send(buildSuccessResponse(id, { meetingId, lines: 0 }))
  }

  function start(params: Record<string, unknown>): { meetingId: string } {
    if (state !== "idle") throw conflict()
    begun += 1
    meetingId = typeof params.continues === "string" ? params.continues : `${name}-${begun}`
    state = "live"
    tell("starting", "start")
    tell("live", "start")
    return { meetingId }
  }

  function finish(id: number): void {
    if (state === "idle") throw conflict()
    finishing.push(id)
    if (state === "finishing") return
    state = "finishing"
    tell("finishing", "finish")
    if (holding.has("session.finish")) held.push(finished)
    else finished()
  }

  function discard(): void {
    if (state === "idle") throw conflict()
    state = "idle"
    tell("idle", "discard")
    const cancelled = new RpcError("cancelled", "the session was discarded while it was finishing")
    for (const id of finishing.splice(0)) send(buildErrorResponse(id, cancelled))
  }

  /** What the core's session makes of a call: its events, in the order the core sends them, and then its answer. */
  function serve(id: number, method: string, params: Record<string, unknown>): void {
    const refusal = refusals.get(method)
    if (refusal !== undefined) throw refusal
    let result: unknown = {}
    if (method === "events.subscribe") {
      subscribed = true
      result = { topics: params.topics }
    } else if (method === "session.get") {
      result = { state, meetingId: state === "idle" ? null : meetingId }
    } else if (method === "session.start") {
      result = start(params)
    } else if (method === "session.pause") {
      if (state === "live") tell((state = "paused"), "pause")
      else if (state !== "paused") throw conflict()
    } else if (method === "session.resume") {
      if (state === "paused") tell((state = "live"), "resume")
      else if (state !== "live") throw conflict()
    } else if (method === "session.finish") {
      finish(id)
      return
    } else if (method === "session.discard") {
      discard()
    } else {
      throw new RpcError("method_not_found", `the scripted core has no ${method}`)
    }
    send(buildSuccessResponse(id, result))
  }

  function receive(text: string): void {
    const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: Record<string, unknown> }
    asked.push({ method, params })
    if (muted) return
    const answer = (): void => {
      try {
        serve(id, method, params)
      } catch (err) {
        if (!(err instanceof RpcError)) throw err
        send(buildErrorResponse(id, err))
      }
    }
    // A finish that is held has begun all the same: only its end waits.
    if (holding.has(method) && method !== "session.finish") held.push(answer)
    // A socket answers in a later turn, never inside the call that sends.
    else queueMicrotask(answer)
  }

  const connection = createClient({
    send(data) {
      if (typeof data === "string") receive(data)
      else frames.push(decodeAudioFrame(data))
    },
    close: () => closed(),
    onMessage(fn) {
      deliver = fn
    },
    onClose(fn) {
      closed = fn
    }
  })
  const client: MeetingConnection = { ...connection, bufferedAmount: () => unwritten }

  return {
    client,
    /** Says how many bytes this connection was sent that the core has not read yet. */
    leavesUnread(bytes: number): void {
      unwritten = bytes
    },
    asked,
    frames,
    /** The methods asked for from the `from`th call on, in order. */
    methods: (from = 0): string[] => asked.slice(from).map(({ method }) => method),
    /** Has the core refuse a method with an error from now on, or serve it again. */
    refuse(method: string, error: RpcError | null): void {
      if (error === null) refusals.delete(method)
      else refusals.set(method, error)
    },
    /** Has the answers to a method wait until `release`. */
    hold: (method: string): void => void holding.add(method),
    release(): void {
      holding.clear()
      for (const answer of held.splice(0)) answer()
    },
    /** A core that is stuck: it takes what it is sent and answers nothing more. */
    mute(): void {
      muted = true
    },
    /** The core's session changes without this connection asking: the core pauses it, or another client begins or ends one, `of` its own. */
    say(said: "live" | "paused" | "idle", reason: Said["reason"], of = meetingId): void {
      state = said
      meetingId = of
      tell(said, reason)
    },
    /** The connection closes, as it does when the core's process goes. */
    close: (): void => closed()
  }
}

type ScriptedCore = ReturnType<typeof scriptedCore>

/** The core's supervisor, as much of it as the controller uses: the test says how the core is doing. */
function supervised() {
  const listeners: Array<(state: CoreState, reason: "connected") => void> = []
  const core = {
    state: "stopped" as CoreState,
    client: null as MeetingConnection | null,
    onChange: (listener: (state: CoreState, reason: "connected") => void): void => void listeners.push(listener),
    /** The core comes to a state, with its connection when that is ready, and every listener is told. */
    becomes(state: CoreState, client: MeetingConnection | null = null): void {
      core.state = state
      core.client = state === "ready" ? client : null
      for (const listener of listeners) listener(state, "connected")
    }
  }
  return core
}

/** The capture manager, as much of it as the controller uses. Like the real one it starts nothing while a capture runs. */
function captureStandIn() {
  let listener = (_said: CaptureManagerStatus): void => {}
  const capture = {
    running: null as CaptureOptions | null,
    starts: [] as CaptureOptions[],
    stops: 0,
    start(options: CaptureOptions): void {
      if (capture.running !== null) return
      capture.running = options
      capture.starts.push(options)
    },
    stop(): void {
      if (capture.running === null) return
      capture.running = null
      capture.stops += 1
      listener({ status: "stopped", reason: "asked" })
    },
    onStatus(heard: (said: CaptureManagerStatus) => void): void {
      listener = heard
    },
    /** The capture says something of itself. One that says it stopped runs no more. */
    say(said: CaptureManagerStatus): void {
      if (said.status === "stopped") capture.running = null
      listener(said)
    }
  }
  return capture
}

/** The hand-over of the keys as a test lets it go: a connection's wait ends when the test says it was sent them. */
function heldKeys() {
  const waits = new Map<unknown, { done: Promise<void>; sent(): void }>()
  const waitOf = (client: unknown) => {
    let wait = waits.get(client)
    if (wait === undefined) {
      let sent = (): void => {}
      const done = new Promise<void>((resolve) => {
        sent = resolve
      })
      wait = { done, sent }
      waits.set(client, wait)
    }
    return wait
  }
  return { handedOver: (client: unknown): Promise<void> => waitOf(client).done, sent: (client: unknown): void => waitOf(client).sent() }
}

/** A controller over stand-ins, with the core ready on a scripted connection unless the test wants it otherwise. */
function setup({
  ready = true,
  keys = { handedOver: () => Promise.resolve() }
}: { ready?: boolean; keys?: Pick<KeyHandOver, "handedOver"> } = {}) {
  const core = scriptedCore()
  const supervisor = supervised()
  const capture = captureStandIn()
  const timers = manualTimers()
  const logged: string[] = []
  const log = (level: string) => (scope: string, message: string, data?: unknown) =>
    void logged.push(`${level} [${scope}] ${message} ${JSON.stringify(data)}`)
  const wanted: CaptureOptions = { source: "both", deviceId: "" }
  const controller = new MeetingController({
    core: supervisor,
    capture,
    captureOptions: () => ({ ...wanted }),
    setTimer: timers.setTimer,
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
    keys
  })
  const notices: MeetingNotice[] = []
  controller.onNotice((notice) => notices.push(notice))
  if (ready) supervisor.becomes("ready", core.client)
  /** The core's process goes: its connection closes, and the supervisor waits to start it again. */
  const coreGoes = (from: ScriptedCore = core): void => {
    from.close()
    supervisor.becomes("restarting")
  }
  return { core, supervisor, capture, timers, logged, wanted, controller, notices, coreGoes }
}

/** What a window was sent, and what it asked the core as the meeting hook does: under `asked`, with the answer under `read`. */
type Heard = [channel: string, payload: unknown]

/**
 * The windows of a shell, which keep all they are sent. Like the meeting hook, they ask the core where its session
 * stands each time the shell says that the core is ready, through the relay once the test has made it.
 */
function askingWindows(relay: () => CoreRelay | undefined) {
  const sent: Heard[] = []
  const broadcast = (channel: string, payload: unknown): void => {
    sent.push([channel, payload])
    if (channel !== "core:state" || (payload as CoreStatus).state !== "ready") return
    sent.push(["asked", null])
    const answer = relay()?.call("session.get", {})
    void answer?.then((reply) => sent.push(["read", reply]))
  }
  return { sent, windows: { broadcast } }
}

/** What the meeting hook makes of something a window heard, or null where it changes nothing of where the meeting stands. */
function taken(channel: string, payload: unknown, at: number): MeetingAction | null {
  if (channel === "asked") return { type: "asked" }
  if (channel === "read") {
    const reply = payload as CoreCallReply<"session.get">
    return reply.ok ? { type: "read", ...reply.result, at } : null
  }
  if (channel === "core:state") {
    const { state } = payload as CoreStatus
    return state === "failed" || state === "stopped" ? { type: "ended" } : null
  }
  if (channel === "meeting:notice") {
    const { code } = payload as MeetingNotice
    if (code === "meeting_ended") return { type: "ended" }
    return code === "core_lost" ? { type: "waiting" } : null
  }
  const said = payload as CoreEvent
  if (channel !== "core:event" || said.event !== "session.state") return null
  return { type: "said", state: said.params.state, meetingId: said.params.meetingId, at }
}

/** Where a window's meeting stands after all it heard, each message taken as the meeting hook takes it. */
function windowAfter(heard: Heard[]): WindowStanding {
  return heard.reduce((standing, [channel, payload], at) => {
    const action = taken(channel, payload, at)
    return action === null ? standing : meetingReducer(standing, action)
  }, NO_MEETING)
}

const CONTROLS = ["start", "pause", "resume", "finish", "discard"] as const
type Control = (typeof CONTROLS)[number]

/** A controller whose meeting stands as asked, with the calls that are still with the core by then. */
async function standingAt(standing: MeetingStanding) {
  const made = setup()
  const { core, controller, coreGoes } = made
  const pending: Array<Promise<MeetingReply>> = []
  if (standing === "starting") {
    core.hold("session.start")
    pending.push(controller.start({ keep: true }))
    await settle()
  } else if (standing !== "idle") {
    expect(await controller.start({ keep: true })).toEqual(DONE)
  }
  if (standing === "paused") expect(await controller.pause()).toEqual(DONE)
  if (standing === "finishing") {
    core.hold("session.finish")
    pending.push(controller.finish())
    await settle()
  }
  if (standing === "waiting") coreGoes()
  expect(controller.standing).toBe(standing)
  return { ...made, pending, asked: core.asked.length }
}

function control({ controller }: { controller: MeetingController }, name: Control): Promise<MeetingReply> {
  return name === "start" ? controller.start({ keep: true }) : controller[name]()
}

interface Outcome {
  reply: MeetingReply
  /** What the core is asked for it. */
  asks: string[]
  standing: MeetingStanding
}

const refusedHere = (standing: MeetingStanding, code = "conflict"): Outcome => ({ reply: refusedWith(code), asks: [], standing })
const asked = (method: string, standing: MeetingStanding, reply: MeetingReply = DONE): Outcome => ({ reply, asks: [method], standing })

// What each control comes to in each standing. Where the core is asked, its own rules decide: it takes a pause of a
// session that is paused already for done, and refuses one of a session that is finishing.
const OUTCOMES: Record<MeetingStanding, Record<Control, Outcome>> = {
  idle: {
    start: asked("session.start", "live"),
    pause: refusedHere("idle"),
    resume: refusedHere("idle"),
    finish: refusedHere("idle"),
    discard: refusedHere("idle")
  },
  starting: {
    start: refusedHere("starting"),
    pause: refusedHere("starting"),
    resume: refusedHere("starting"),
    finish: refusedHere("starting"),
    discard: refusedHere("starting")
  },
  live: {
    start: refusedHere("live"),
    pause: asked("session.pause", "paused"),
    resume: asked("session.resume", "live"),
    finish: asked("session.finish", "idle"),
    discard: asked("session.discard", "idle")
  },
  paused: {
    start: refusedHere("paused"),
    pause: asked("session.pause", "paused"),
    resume: asked("session.resume", "live"),
    finish: asked("session.finish", "idle"),
    discard: asked("session.discard", "idle")
  },
  finishing: {
    start: refusedHere("finishing"),
    pause: asked("session.pause", "finishing", refusedWith("conflict")),
    resume: asked("session.resume", "finishing", refusedWith("conflict")),
    // It joins the finish that is under way, and is answered with it.
    finish: asked("session.finish", "idle"),
    discard: asked("session.discard", "idle")
  },
  waiting: {
    start: refusedHere("waiting"),
    pause: refusedHere("waiting", "unavailable"),
    resume: refusedHere("waiting", "unavailable"),
    // Ended in the shell, with nothing asked of a core that is not there.
    finish: { reply: DONE, asks: [], standing: "idle" },
    discard: refusedHere("waiting", "unavailable")
  }
}

describe("a meeting's controls, in every standing", () => {
  for (const standing of Object.keys(OUTCOMES) as MeetingStanding[]) {
    for (const name of CONTROLS) {
      const expected = OUTCOMES[standing][name]
      it(`${name} while ${standing}: ${expected.reply.ok ? "done" : expected.reply.error.code}, then ${expected.standing}`, async () => {
        const made = await standingAt(standing)
        const { core, controller, capture, pending } = made

        const answer = control(made, name)
        await settle()
        // A finish that joins one under way is answered only when that one is.
        if (standing === "finishing" && name === "finish") core.release()

        expect(await answer).toEqual(expected.reply)
        expect(core.methods(made.asked)).toEqual(expected.asks)
        expect(controller.standing).toBe(expected.standing)
        // The capture runs exactly while the meeting is live, or waits for its core as a live one.
        expect(capture.running !== null).toBe(expected.standing === "live" || (expected.standing === "waiting" && standing === "waiting"))

        core.release()
        await Promise.all(pending)
      })
    }
  }
})

describe("starting a meeting", () => {
  it("asks the core for a session that takes audio, and starts the capture only once the core has accepted it", async () => {
    const { core, controller, capture, wanted } = setup()
    core.hold("session.start")

    const starting = controller.start({ keep: false })
    await settle()
    expect(core.asked.at(-1)).toEqual({ method: "session.start", params: { keep: false, source: "audio" } })
    expect(capture.starts).toEqual([])

    core.release()
    expect(await starting).toEqual(DONE)
    expect(capture.starts).toEqual([wanted])
    expect(controller.standing).toBe("live")
  })

  it("names to the core the calendar event a cue was clicked for, so that the core matches the meeting to it", async () => {
    const { core, controller } = setup()

    expect(await controller.start({ keep: true, event: CALENDAR_EVENT })).toEqual(DONE)

    expect(core.asked.at(-1)).toEqual({ method: "session.start", params: { keep: true, source: "audio", event: CALENDAR_EVENT } })
  })

  it("listens for what the core says of its session on each connection, before it starts one there", async () => {
    const { core } = setup()
    await settle()
    expect(core.asked).toEqual([{ method: "events.subscribe", params: { topics: ["session.state"] } }])
  })

  // A core refuses a session it holds no key for, and one that has just become ready may still be without its keys.
  it("is asked of the core only once its connection was sent the keys", async () => {
    const keys = heldKeys()
    const { core, controller } = setup({ keys })

    const starting = controller.start({ keep: true })
    await settle()
    expect(core.methods()).toEqual(["events.subscribe"])
    expect(controller.standing).toBe("starting")

    keys.sent(core.client)
    expect(await starting).toEqual(DONE)
    expect(core.methods()).toEqual(["events.subscribe", "session.start"])
  })

  // Nothing but the start itself ends a start: one left standing here would have every later one refused as a conflict.
  it("is refused as unavailable when its core went while the keys were on their way, and leaves nothing running", async () => {
    const keys = heldKeys()
    const { core, supervisor, controller, capture, coreGoes } = setup({ keys })

    const starting = controller.start({ keep: true })
    await settle()
    coreGoes()
    keys.sent(core.client)

    expect(await starting).toEqual(refusedWith("unavailable"))
    expect(core.methods()).toEqual(["events.subscribe"])
    expect(capture.starts).toEqual([])
    expect(controller.standing).toBe("idle")

    // And the next start, in the core that is started in its place, is a start like any other.
    const next = scriptedCore()
    supervisor.becomes("ready", next.client)
    keys.sent(next.client)
    expect(await controller.start({ keep: true })).toEqual(DONE)
    expect(next.methods()).toEqual(["events.subscribe", "session.start"])
  })

  // No key for speech-to-text, or a provider that is named and not set up: the core says which, and nothing runs.
  it("answers a start the core refuses with the core's code and message key, and leaves nothing running", async () => {
    const { core, controller, capture, notices } = setup()
    core.refuse("session.start", new RpcError("not_configured", "no key is set for speech-to-text", { messageKey: "stt.noKey" }))

    expect(await controller.start({ keep: true })).toEqual(refusedWith("not_configured", "stt.noKey"))

    expect(controller.standing).toBe("idle")
    expect(capture.starts).toEqual([])
    expect(notices).toEqual([])
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 0))
    expect(core.frames).toEqual([])

    // And the next start, once the core takes one, is a start like any other.
    core.refuse("session.start", null)
    expect(await controller.start({ keep: true })).toEqual(DONE)
    expect(capture.starts).toHaveLength(1)
  })

  it("keeps the words of the core's refusal, which are a developer's, out of what a window is told and out of the log", async () => {
    const { core, controller, logged } = setup()
    core.refuse("session.start", new RpcError("not_configured", "set quokka.apiKey"))

    const reply = await controller.start({ keep: true })

    expect(reply).toEqual(refusedWith("not_configured"))
    expect(JSON.stringify([reply, logged])).not.toContain("quokka")
    expect(logged).toEqual(['warn [meeting] start refused {"code":"not_configured"}'])
  })

  it("is refused as unavailable while the core is not ready, with nothing asked of it", async () => {
    const { core, supervisor, controller, capture } = setup({ ready: false })
    expect(await controller.start({ keep: true })).toEqual(refusedWith("unavailable"))

    supervisor.becomes("ready", core.client)
    supervisor.becomes("restarting")
    expect(await controller.start({ keep: true })).toEqual(refusedWith("unavailable"))

    expect(core.methods()).toEqual(["events.subscribe"])
    expect(capture.starts).toEqual([])
    expect(controller.standing).toBe("idle")
  })

  it("is given up as unavailable when the core has not answered within 15 seconds", async () => {
    const { core, controller, capture, timers } = setup()
    await settle()
    core.mute()
    let reply: MeetingReply | undefined

    void controller.start({ keep: true }).then((answered) => (reply = answered))
    await settle()
    timers.advance(14_999)
    await settle()
    expect(reply).toBeUndefined()
    expect(controller.standing).toBe("starting")

    timers.advance(1)
    await settle()
    expect(reply).toEqual(refusedWith("unavailable"))
    expect(controller.standing).toBe("idle")
    expect(capture.starts).toEqual([])
    expect(timers.pending()).toBe(0)
  })

  // The call is given up here and stays with the core, which serves it once it runs on: for no meeting the shell has.
  it("has the core erase the session it begins after all for a start that was given up, and can then be asked for again", async () => {
    const { core, controller, capture, timers, logged } = setup()
    await settle()
    core.hold("session.start")
    const starting = controller.start({ keep: true })
    await settle()
    timers.advance(15_000)
    expect(await starting).toEqual(refusedWith("unavailable"))

    core.release()
    await settle()

    // The user was told that nothing started, so nothing of it is left: no meeting without a line among the kept ones.
    expect(core.methods().slice(-2)).toEqual(["session.start", "session.discard"])
    expect(controller.standing).toBe("idle")
    expect(capture.starts).toEqual([])
    expect(logged).toContain('warn [meeting] started late {"meetingId":"meeting-1","endedWith":"session.discard"}')
    expect(await controller.start({ keep: true })).toEqual(DONE)
    expect(capture.starts).toHaveLength(1)
  })

  it("asks nothing more of a core that refuses a start only after it was given up, or whose late session is over already", async () => {
    /** A start that was given up, with the core still to answer it. */
    async function givenUp() {
      const made = setup()
      await settle()
      made.core.hold("session.start")
      const starting = made.controller.start({ keep: true })
      await settle()
      made.timers.advance(15_000)
      expect(await starting).toEqual(refusedWith("unavailable"))
      return made
    }

    const refusing = await givenUp()
    refusing.core.refuse("session.start", new RpcError("not_configured", "no key is set for speech-to-text"))
    refusing.core.release()
    await settle()
    expect(refusing.core.methods()).toEqual(["events.subscribe", "session.start"])
    expect(refusing.controller.standing).toBe("idle")

    // Another client ended the session before the shell got to it: a session the core has by now is not this start's.
    const ended = await givenUp()
    ended.core.release()
    ended.core.say("idle", "finish")
    await settle()
    expect(ended.core.methods()).toEqual(["events.subscribe", "session.start"])
  })

  // Given up, the question stays with the core: one that answers it after all does send what it says of its session.
  it("is taken again on a connection whose core said only late that it sends what it says of its session", async () => {
    const { core, supervisor, controller, timers } = setup({ ready: false })
    core.hold("events.subscribe")
    supervisor.becomes("ready", core.client)
    await settle()
    timers.advance(15_000)
    await settle()
    expect(await controller.start({ keep: true })).toEqual(refusedWith("unavailable"))

    core.release()
    await settle()

    expect(await controller.start({ keep: true })).toEqual(DONE)
    expect(controller.standing).toBe("live")
  })

  // Unheard, the core could pause or end the session and the capture would run on.
  it("is refused when the core would not send what it says of its session", async () => {
    const core = scriptedCore()
    core.refuse("events.subscribe", new RpcError("internal", "no subscriptions today"))
    const supervisor = supervised()
    const capture = captureStandIn()
    const controller = new MeetingController({
      core: supervisor,
      capture,
      captureOptions: () => ({ source: "both", deviceId: "" }),
      setTimer: manualTimers().setTimer,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      keys: { handedOver: () => Promise.resolve() }
    })
    supervisor.becomes("ready", core.client)

    expect(await controller.start({ keep: true })).toEqual(refusedWith("internal"))
    expect(core.methods()).toEqual(["events.subscribe"])
    expect(capture.starts).toEqual([])
  })

  it("is refused as unavailable, with nothing left running, when the core goes the moment it has answered", async () => {
    const { core, supervisor, controller, capture } = setup()
    core.hold("session.start")
    const starting = controller.start({ keep: true })
    await settle()

    // The answer is on its way when the supervisor says the core has gone.
    core.release()
    supervisor.becomes("restarting")

    expect(await starting).toEqual(refusedWith("unavailable"))
    expect(controller.standing).toBe("idle")
    expect(capture.starts).toEqual([])
  })
})

describe("the frames of a meeting", () => {
  it("are each encoded as the protocol's audio frame and sent on the shell's own connection, in the order they were captured", async () => {
    const { core, controller } = setup()
    await controller.start({ keep: true })
    const captured = [
      frame(AUDIO_CHANNEL_MICROPHONE, 0),
      frame(AUDIO_CHANNEL_SYSTEM, 0),
      frame(AUDIO_CHANNEL_MICROPHONE, 1),
      frame(AUDIO_CHANNEL_SYSTEM, 1),
      frame(AUDIO_CHANNEL_SYSTEM, 2),
      frame(AUDIO_CHANNEL_MICROPHONE, 2)
    ]

    for (const heard of captured) controller.hear(heard)

    expect(core.frames).toEqual(captured)
    // The channel is the speaker, so each frame keeps its own: the microphone is the user, system audio everyone else.
    expect(core.frames.map(({ channel }) => channel)).toEqual([0, 1, 0, 1, 1, 0])
  })

  it("go nowhere while no meeting is live: before one starts, while one is paused, and once it has ended", async () => {
    const { core, controller } = setup()
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 0))
    await controller.start({ keep: true })
    await controller.pause()
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 1))
    await controller.resume()
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 2))
    await controller.finish()
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 3))

    expect(core.frames).toEqual([frame(AUDIO_CHANNEL_MICROPHONE, 2)])
  })

  it("are in no log, and neither is anything else of a meeting but its id and where it stands", async () => {
    const { controller, logged } = setup()
    await controller.start({ keep: true })
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 0))
    await controller.pause()
    await controller.finish()

    expect(logged).toEqual([
      'info [meeting] started {"meetingId":"meeting-1","keep":true}',
      'info [meeting] live {"meetingId":"meeting-1"}',
      'info [meeting] paused {"meetingId":"meeting-1"}',
      'info [meeting] finishing {"meetingId":"meeting-1"}',
      'info [meeting] ended {"meetingId":"meeting-1"}'
    ])
  })
})

describe("the capture of a meeting", () => {
  it("stops when the meeting is paused, starts again when it is resumed, and stops when it is finished", async () => {
    const { controller, capture } = setup()
    await controller.start({ keep: true })
    expect(capture.running).not.toBeNull()

    await controller.pause()
    expect(capture.running).toBeNull()
    await controller.resume()
    expect(capture.running).not.toBeNull()
    await controller.finish()
    expect(capture.running).toBeNull()
    expect(capture.starts).toHaveLength(2)
    expect(capture.stops).toBe(2)
  })

  it("stops when the meeting is discarded, which the core is asked to erase", async () => {
    const { core, controller, capture, notices } = setup()
    await controller.start({ keep: true })

    expect(await controller.discard()).toEqual(DONE)

    expect(core.asked.at(-1)).toEqual({ method: "session.discard", params: {} })
    expect(capture.running).toBeNull()
    expect(controller.standing).toBe("idle")
    expect(notices).toEqual([])
    // Nothing of it is left to start from: the next meeting is another.
    await controller.start({ keep: true })
    expect(core.asked.at(-1)).toEqual({ method: "session.start", params: { keep: true, source: "audio" } })
  })

  // The core pauses a session whose provider refused the key or kept failing, which closes the streams it bills for.
  it("stops when the core pauses the session by itself, and starts again when the user resumes", async () => {
    const { core, controller, capture } = setup()
    await controller.start({ keep: true })

    core.say("paused", "stt_auth")
    expect(controller.standing).toBe("paused")
    expect(capture.running).toBeNull()

    expect(await controller.resume()).toEqual(DONE)
    expect(capture.running).not.toBeNull()
  })

  it("stops when another client of the core ends the session, and the meeting is over here as well", async () => {
    const { core, controller, capture, notices } = setup()
    await controller.start({ keep: true })

    core.say("idle", "discard")

    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
    expect(notices).toEqual([])
    expect(await controller.pause()).toEqual(refusedWith("conflict"))
  })

  it("is left alone by what the core says of a session that is not this meeting's", async () => {
    const { core, controller, capture } = setup()
    await controller.start({ keep: true })
    await controller.finish()
    const stops = capture.stops

    // Another client's session, of which this connection hears as of any.
    core.client.on("session.state", () => {})
    core.say("live", "start")
    core.say("paused", "pause")

    expect(controller.standing).toBe("idle")
    expect(capture.starts).toHaveLength(1)
    expect(capture.stops).toBe(stops)
  })

  it("is started again on what is wanted now when the source or the microphone changes while it runs, and not otherwise", async () => {
    const { controller, capture, wanted } = setup()
    controller.sourceChanged()
    expect(capture.starts).toEqual([])
    await controller.start({ keep: true })

    controller.sourceChanged()
    expect(capture.starts).toHaveLength(1)

    wanted.deviceId = "usb-microphone"
    controller.sourceChanged()
    expect(capture.starts).toEqual([
      { source: "both", deviceId: "" },
      { source: "both", deviceId: "usb-microphone" }
    ])
    expect(capture.running).toEqual({ source: "both", deviceId: "usb-microphone" })

    // While the meeting is paused nothing runs, and a resume takes what is wanted then.
    await controller.pause()
    wanted.source = "system"
    controller.sourceChanged()
    expect(capture.running).toBeNull()
    await controller.resume()
    expect(capture.running).toEqual({ source: "system", deviceId: "usb-microphone" })
  })

  it("tells the windows what it says of its sources and of its window, as codes, while a meeting is on", async () => {
    const { controller, capture, notices } = setup()
    capture.say({ status: "failed", source: "microphone", code: "denied", reopening: false })
    expect(notices).toEqual([])

    await controller.start({ keep: true })
    capture.say({ status: "starting" })
    capture.say({ status: "opened", source: "system" })
    capture.say({ status: "failed", source: "microphone", code: "denied", reopening: false })
    capture.say({ status: "started" })
    capture.say({ status: "failed", source: "system", code: "unreadable", reopening: true })
    capture.say({ status: "swapped", source: "microphone", fellBack: true })
    capture.say({ status: "waiting", source: "microphone" })
    capture.say({ status: "silent", source: "system" })
    capture.say({ status: "heard", source: "system" })
    capture.say({ status: "restarting", reason: "renderer_gone" })
    capture.say({ status: "started" })

    // That a capture starts and that it runs are said too: a window then lets go of what was said before of the
    // sources, and of the capture being started again.
    expect(notices).toEqual([
      { code: "capture_starting" },
      { code: "source_opened", source: "system" },
      { code: "source_failed", source: "microphone", failure: "denied", reopening: false },
      { code: "capture_running" },
      { code: "source_failed", source: "system", failure: "unreadable", reopening: true },
      { code: "source_swapped", source: "microphone", fellBack: true },
      { code: "source_waiting", source: "microphone" },
      { code: "source_silent", source: "system" },
      { code: "source_heard", source: "system" },
      { code: "capture_restarting" },
      { code: "capture_running" }
    ])
  })

  // A session that hears nothing would keep its streams open, which a provider bills for.
  it("pauses the meeting when it ends by itself, tells the windows why, and is tried again by a resume", async () => {
    const { core, controller, capture, notices } = setup()
    await controller.start({ keep: true })

    capture.say({ status: "stopped", reason: "no_source" })
    await settle()

    expect(core.asked.at(-1)).toEqual({ method: "session.pause", params: {} })
    expect(controller.standing).toBe("paused")
    expect(notices).toEqual([{ code: "capture_ended", reason: "no_source" }])

    expect(await controller.resume()).toEqual(DONE)
    expect(capture.starts).toHaveLength(2)
  })

  it("is said to have paused the meeting only once the core has taken the pause", async () => {
    const { core, controller, capture, notices } = setup()
    await controller.start({ keep: true })
    core.hold("session.pause")

    capture.say({ status: "stopped", reason: "window_failed" })
    await settle()
    expect(notices).toEqual([])

    core.release()
    await settle()
    expect(controller.standing).toBe("paused")
    expect(notices).toEqual([{ code: "capture_ended", reason: "window_failed" }])
  })

  // Live in the core and unheard, the session keeps its streams open, and a window that says "paused" offers no Resume.
  it("has the pause asked for again every five seconds while the core refuses it, and the windows told that it is not paused", async () => {
    const { core, controller, capture, timers, notices, logged } = setup()
    await controller.start({ keep: true })
    core.refuse("session.pause", new RpcError("internal", "the status of the meeting could not be written"))
    const pauses = (): number => core.methods().filter((method) => method === "session.pause").length

    capture.say({ status: "stopped", reason: "window_failed" })
    await settle()

    expect(pauses()).toBe(1)
    expect(controller.standing).toBe("live")
    expect(notices).toEqual([{ code: "pause_refused" }])
    expect(logged).toContain('warn [meeting] pause refused {"meetingId":"meeting-1","code":"internal"}')

    timers.advance(4_999)
    await settle()
    expect(pauses()).toBe(1)
    timers.advance(1)
    await settle()
    expect(pauses()).toBe(2)
    expect(controller.standing).toBe("live")

    core.refuse("session.pause", null)
    timers.advance(5_000)
    await settle()
    expect(pauses()).toBe(3)
    expect(controller.standing).toBe("paused")
    expect(notices.at(-1)).toEqual({ code: "capture_ended", reason: "window_failed" })

    // Taken, the pause is asked for no more.
    timers.advance(60_000)
    await settle()
    expect(pauses()).toBe(3)
    expect(timers.pending()).toBe(0)
  })

  it("has a pause the core refused asked for no more once the meeting is over, or is captured again", async () => {
    /** A live meeting whose capture ended by itself, and whose core has refused the pause for it once. */
    async function unpaused() {
      const made = setup()
      await made.controller.start({ keep: true })
      made.core.refuse("session.pause", new RpcError("internal", "the status of the meeting could not be written"))
      made.capture.say({ status: "stopped", reason: "no_source" })
      await settle()
      expect(made.notices).toEqual([{ code: "pause_refused" }])
      return made
    }

    const over = await unpaused()
    expect(await over.controller.finish()).toEqual(DONE)
    expect(over.timers.pending()).toBe(0)

    // A resume has the capture started again, and a meeting that is heard is not paused.
    const resumed = await unpaused()
    expect(await resumed.controller.resume()).toEqual(DONE)
    expect(resumed.capture.running).not.toBeNull()
    const asked = resumed.core.asked.length
    resumed.timers.advance(5_000)
    await settle()
    expect(resumed.core.asked).toHaveLength(asked)
    expect(resumed.controller.standing).toBe("live")
  })
})

// A core that is suspended or stuck keeps its connection open, so nothing says that it has gone.
describe("a core that answers nothing in a meeting", () => {
  /** A live meeting whose core then takes what it is sent and answers nothing, and what became of the control asked of it. */
  async function unanswered(control: "pause" | "finish" | "discard") {
    const made = setup()
    await made.controller.start({ keep: true })
    made.core.mute()
    const outcome: { reply?: MeetingReply } = {}
    void made.controller[control]().then((reply) => (outcome.reply = reply))
    await settle()
    made.timers.advance(14_999)
    await settle()
    expect(outcome.reply).toBeUndefined()
    expect(made.capture.running).not.toBeNull()
    made.timers.advance(1)
    await settle()
    return { ...made, outcome }
  }

  it("has a finish end the meeting in the shell after 15 seconds: the capture stops, and the windows are told", async () => {
    const { controller, capture, notices, outcome } = await unanswered("finish")

    expect(outcome.reply).toEqual(DONE)
    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
    expect(notices.at(-1)).toEqual({ code: "meeting_ended", kept: true, reason: "core_silent" })
  })

  it.each(["pause", "discard"] as const)(
    "has a %s end the meeting in the shell as well, and answers that it was not done",
    async (control) => {
      const { controller, capture, notices, outcome } = await unanswered(control)

      expect(outcome.reply).toEqual(refusedWith("unavailable"))
      expect(controller.standing).toBe("idle")
      expect(capture.running).toBeNull()
      expect(notices.at(-1)).toEqual({ code: "meeting_ended", kept: true, reason: "core_silent" })
    }
  )

  // A core that wakes does what it was asked: a session it then paused would be nobody's to resume or to end.
  it("asks the core to finish the session after a pause it did not answer, and after no other control", async () => {
    expect((await unanswered("pause")).core.methods().at(-1)).toBe("session.finish")
    expect((await unanswered("finish")).core.methods().filter((method) => method === "session.finish")).toHaveLength(1)
    expect((await unanswered("discard")).core.methods().at(-1)).toBe("session.discard")
  })

  // Nothing in the shell holds that session any more, so the log is the one place its refusal can be read.
  it("logs the code of a refusal to finish the session it was asked to end after that pause", async () => {
    const { core, controller, timers, logged } = setup()
    await controller.start({ keep: true })
    core.hold("session.pause")
    core.refuse("session.finish", new RpcError("internal", "the status of the meeting could not be written"))

    const paused = controller.pause()
    await settle()
    timers.advance(15_000)
    expect(await paused).toEqual(refusedWith("unavailable"))
    await settle()

    expect(logged).toContain('warn [meeting] session not ended {"method":"session.finish","code":"internal"}')
  })

  it("leaves a paused meeting as it is when a resume is not answered: nothing of it is captured", async () => {
    const { core, controller, capture, timers, notices } = setup()
    await controller.start({ keep: true })
    await controller.pause()
    core.mute()

    const resumed = controller.resume()
    await settle()
    timers.advance(15_000)

    expect(await resumed).toEqual(refusedWith("unavailable"))
    expect(controller.standing).toBe("paused")
    expect(capture.running).toBeNull()
    expect(notices).toEqual([])
  })

  // Left waiting there, the call would be held by the connection for as long as a core that says nothing stays connected.
  it("has the connection give a pause up too after 15 seconds: not at 14,999 ms", async () => {
    const { core, supervisor, controller, timers } = setup({ ready: false })
    const signals: Array<AbortSignal | undefined> = []
    const connection: MeetingConnection = {
      ...core.client,
      call(method, params, options) {
        if (method === "session.pause") signals.push(options?.signal)
        return core.client.call(method, params, options)
      }
    }
    supervisor.becomes("ready", connection)
    await controller.start({ keep: true })
    core.mute()
    void controller.pause()
    await settle()

    timers.advance(14_999)
    expect(signals.map((signal) => signal?.aborted)).toEqual([false])

    timers.advance(1)
    expect(signals.map((signal) => signal?.aborted)).toEqual([true])
  })

  it("is sent no frame while more than five seconds of audio wait to be written to it: the last five seconds are kept instead", async () => {
    const { core, controller } = setup()
    await controller.start({ keep: true })
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 0))

    // Five seconds of both channels, as 16-bit samples, are 320,000 bytes.
    core.leavesUnread(320_001)
    for (let index = 1; index <= 300; index++) controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, index))
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 300))
    expect(core.frames).toHaveLength(1)

    // Once the core has read on, what was kept goes first, in the order it was captured, and then the live frames.
    core.leavesUnread(320_000)
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 301))
    expect(core.frames.map(({ channel, firstSample }) => `${channel}@${firstSample / FRAME_SAMPLES}`)).toEqual([
      "0@0",
      ...Array.from({ length: 249 }, (_, index) => `0@${51 + index}`),
      "0@300",
      "1@300",
      "0@301"
    ])
  })

  it("is not sent, once it reads again, what was kept of a meeting that was paused since", async () => {
    const { core, controller } = setup()
    await controller.start({ keep: true })
    core.leavesUnread(320_001)
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 0))
    core.leavesUnread(0)
    await controller.pause()
    await controller.resume()

    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 500))

    expect(core.frames.map(({ firstSample }) => firstSample / FRAME_SAMPLES)).toEqual([500])
  })
})

describe("a core that goes away in a meeting", () => {
  it("leaves the capture running and the meeting waiting, and the windows are told", async () => {
    const { controller, capture, notices, coreGoes } = setup()
    await controller.start({ keep: true })

    coreGoes()

    expect(controller.standing).toBe("waiting")
    expect(capture.running).not.toBeNull()
    expect(capture.stops).toBe(0)
    expect(notices).toEqual([{ code: "core_lost" }])
  })

  it("is sent the frames kept meanwhile first, in the order they were captured, when it is back, and then the live ones", async () => {
    const { core, supervisor, controller, capture, coreGoes } = setup()
    await controller.start({ keep: true })
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 0))
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 0))
    coreGoes()

    const kept = [
      frame(AUDIO_CHANNEL_MICROPHONE, 1),
      frame(AUDIO_CHANNEL_SYSTEM, 1),
      frame(AUDIO_CHANNEL_SYSTEM, 2),
      frame(AUDIO_CHANNEL_MICROPHONE, 2),
      frame(AUDIO_CHANNEL_MICROPHONE, 3)
    ]
    for (const heard of kept) controller.hear(heard)
    // Nothing of them went to the connection that closed.
    expect(core.frames).toHaveLength(2)

    const next = scriptedCore()
    supervisor.becomes("starting")
    supervisor.becomes("ready", next.client)
    // One more is captured while the core is asked to carry the meeting on.
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 3))
    await settle()

    // The same meeting, which the core left interrupted with every line it had.
    expect(next.asked).toEqual([
      { method: "events.subscribe", params: { topics: ["session.state"] } },
      { method: "session.start", params: { keep: true, source: "audio", continues: "meeting-1" } }
    ])
    expect(controller.standing).toBe("live")
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 4))
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 4))

    // Both channels count from one clock, and at one moment of it the microphone's frame goes first.
    expect(next.frames).toEqual([
      frame(AUDIO_CHANNEL_MICROPHONE, 1),
      frame(AUDIO_CHANNEL_SYSTEM, 1),
      frame(AUDIO_CHANNEL_MICROPHONE, 2),
      frame(AUDIO_CHANNEL_SYSTEM, 2),
      frame(AUDIO_CHANNEL_MICROPHONE, 3),
      frame(AUDIO_CHANNEL_SYSTEM, 3),
      frame(AUDIO_CHANNEL_MICROPHONE, 4),
      frame(AUDIO_CHANNEL_SYSTEM, 4)
    ])
    // The capture ran on through all of it: it was neither stopped nor started a second time.
    expect(capture.starts).toHaveLength(1)
    expect(capture.stops).toBe(0)
  })

  it("keeps the last five seconds of each channel, and lets go of what is older", async () => {
    const { supervisor, controller, coreGoes } = setup()
    await controller.start({ keep: true })
    coreGoes()

    // Five seconds are 250 frames of 20 ms. The microphone is sent exactly that, and system audio one frame more.
    for (let index = 0; index < 250; index++) controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, index))
    for (let index = 0; index < 251; index++) controller.hear(frame(AUDIO_CHANNEL_SYSTEM, index))
    const next = scriptedCore()
    supervisor.becomes("ready", next.client)
    await settle()

    const sent = (channel: AudioChannel): number[] =>
      next.frames.filter((heard) => heard.channel === channel).map(({ firstSample }) => firstSample / FRAME_SAMPLES)
    expect(sent(AUDIO_CHANNEL_MICROPHONE)).toEqual(Array.from({ length: 250 }, (_, index) => index))
    expect(sent(AUDIO_CHANNEL_SYSTEM)).toEqual(Array.from({ length: 250 }, (_, index) => index + 1))
  })

  it("is carried on paused when it was paused: the core is asked to pause it again, and nothing is captured", async () => {
    const { supervisor, controller, capture, coreGoes } = setup()
    await controller.start({ keep: true })
    await controller.pause()
    coreGoes()
    expect(controller.standing).toBe("waiting")
    expect(capture.running).toBeNull()

    const next = scriptedCore()
    supervisor.becomes("ready", next.client)
    await settle()

    expect(next.methods()).toEqual(["events.subscribe", "session.start", "session.pause"])
    expect(controller.standing).toBe("paused")
    expect(capture.starts).toHaveLength(1)
    expect(next.frames).toEqual([])
    expect(await controller.resume()).toEqual(DONE)
    expect(capture.running).not.toBeNull()
  })

  // Begun live, the session would keep its streams open for a meeting nothing is captured for.
  it("is asked again to pause a meeting it carries on paused, while it refuses that pause", async () => {
    const { supervisor, controller, capture, timers, notices, coreGoes } = setup()
    await controller.start({ keep: true })
    await controller.pause()
    coreGoes()

    const next = scriptedCore()
    next.refuse("session.pause", new RpcError("internal", "the status of the meeting could not be written"))
    supervisor.becomes("ready", next.client)
    await settle()
    expect(next.methods()).toEqual(["events.subscribe", "session.start", "session.pause"])
    expect(controller.standing).toBe("paused")
    expect(capture.running).toBeNull()
    expect(notices.at(-1)).toEqual({ code: "pause_refused" })

    next.refuse("session.pause", null)
    timers.advance(4_999)
    await settle()
    expect(next.methods()).toHaveLength(3)
    timers.advance(1)
    await settle()
    expect(next.methods().slice(3)).toEqual(["session.pause"])
    expect(controller.standing).toBe("paused")
    expect(timers.pending()).toBe(0)
  })

  // A meeting that is not kept goes with its core, so there is nothing of it to carry on in.
  it("begins another meeting that is not kept in place of one that was not kept, with the frames kept meanwhile", async () => {
    const { supervisor, controller, coreGoes, logged } = setup()
    await controller.start({ keep: false })
    coreGoes()
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 7))

    const next = scriptedCore("another")
    supervisor.becomes("ready", next.client)
    await settle()

    expect(next.asked.at(-1)).toEqual({ method: "session.start", params: { keep: false, source: "audio" } })
    expect(next.frames).toEqual([frame(AUDIO_CHANNEL_SYSTEM, 7)])
    expect(controller.standing).toBe("live")
    expect(logged.at(-2)).toBe('info [meeting] carried on {"meetingId":"another-1","kept":false,"resumeAs":"live"}')
    // And it is that meeting the core's word is taken of from then on.
    next.say("paused", "stt_failed")
    expect(controller.standing).toBe("paused")
  })

  // The next core matches the meeting again by the event its cue was clicked for, once a read of that calendar ends well.
  it("is carried on with the calendar event it was started with, whether it was kept or not", async () => {
    for (const keep of [true, false]) {
      const { supervisor, controller, coreGoes } = setup()
      await controller.start({ keep, event: CALENDAR_EVENT })
      coreGoes()

      const next = scriptedCore("another")
      supervisor.becomes("ready", next.client)
      await settle()

      const params = keep
        ? { keep, source: "audio", continues: "meeting-1", event: CALENDAR_EVENT }
        : { keep, source: "audio", event: CALENDAR_EVENT }
      expect(next.asked.at(-1)).toEqual({ method: "session.start", params })
      expect(controller.standing).toBe("live")
    }
  })

  it("waits on when the core goes again before it has carried the meeting on, and asks the next one", async () => {
    const { supervisor, controller, capture, notices, coreGoes } = setup()
    await controller.start({ keep: true })
    coreGoes()
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 1))

    const second = scriptedCore()
    second.hold("session.start")
    supervisor.becomes("ready", second.client)
    await settle()
    coreGoes(second)
    await settle()
    expect(controller.standing).toBe("waiting")
    expect(capture.running).not.toBeNull()

    const third = scriptedCore()
    supervisor.becomes("ready", third.client)
    await settle()

    expect(third.asked.at(-1)).toEqual({ method: "session.start", params: { keep: true, source: "audio", continues: "meeting-1" } })
    expect(third.frames).toEqual([frame(AUDIO_CHANNEL_MICROPHONE, 1)])
    expect(controller.standing).toBe("live")
    // Told once that the core went: the meeting was waiting already when it went again.
    expect(notices).toEqual([{ code: "core_lost" }])
  })

  it("waits for the next core from the moment its own says that it is stopping", async () => {
    const { core, supervisor, controller, capture } = setup()
    await controller.start({ keep: true })

    // A core that is asked to stop leaves the meeting interrupted, says so, and only then goes.
    core.say("idle", "stop")
    expect(controller.standing).toBe("waiting")
    expect(capture.running).not.toBeNull()
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 5))
    expect(core.frames).toEqual([])

    core.close()
    supervisor.becomes("restarting")
    const next = scriptedCore()
    supervisor.becomes("ready", next.client)
    await settle()
    expect(next.frames).toEqual([frame(AUDIO_CHANNEL_SYSTEM, 5)])
    expect(controller.standing).toBe("live")
  })

  it("is carried on only once the new connection was sent the keys", async () => {
    const keys = heldKeys()
    const { core, supervisor, controller, notices, coreGoes } = setup({ keys })
    keys.sent(core.client)
    await controller.start({ keep: true })
    coreGoes()

    const next = scriptedCore()
    supervisor.becomes("ready", next.client)
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 1))
    await settle()
    expect(next.methods()).toEqual(["events.subscribe"])
    expect(next.frames).toEqual([])
    expect(controller.standing).toBe("waiting")
    expect(notices).toEqual([{ code: "core_lost" }])

    keys.sent(next.client)
    await settle()

    expect(next.asked).toEqual([
      { method: "events.subscribe", params: { topics: ["session.state"] } },
      { method: "session.start", params: { keep: true, source: "audio", continues: "meeting-1" } }
    ])
    expect(next.frames).toEqual([frame(AUDIO_CHANNEL_SYSTEM, 1)])
    expect(controller.standing).toBe("live")
  })

  it("is not begun in the core when it was finished while the keys were on their way", async () => {
    const keys = heldKeys()
    const { core, supervisor, controller, notices, coreGoes } = setup({ keys })
    keys.sent(core.client)
    await controller.start({ keep: true })
    coreGoes()
    const next = scriptedCore()
    supervisor.becomes("ready", next.client)
    await settle()

    expect(await controller.finish()).toEqual(DONE)
    keys.sent(next.client)
    await settle()

    // Neither a session to carry it on in, nor a finish of one: the connection is open, and would have taken both.
    expect(next.methods()).toEqual(["events.subscribe"])
    expect(notices).toEqual([{ code: "core_lost" }, { code: "meeting_ended", kept: true, reason: "core_away" }])
  })

  it("asks nothing of a core that went while its keys were on their way, and is carried on in the next", async () => {
    const keys = heldKeys()
    const { core, supervisor, controller, coreGoes } = setup({ keys })
    keys.sent(core.client)
    await controller.start({ keep: true })
    coreGoes()
    const second = scriptedCore()
    supervisor.becomes("ready", second.client)
    await settle()
    // The supervisor lets go of it, and its connection stays open: a closed one would keep no call, whoever made it.
    supervisor.becomes("restarting")

    const third = scriptedCore()
    supervisor.becomes("ready", third.client)
    keys.sent(third.client)
    await settle()
    expect(second.methods()).toEqual(["events.subscribe"])
    expect(third.methods()).toEqual(["events.subscribe", "session.start"])
    expect(controller.standing).toBe("live")

    // The wait for the keys of the core that went ends only now, and changes nothing.
    keys.sent(second.client)
    await settle()
    expect(second.methods()).toEqual(["events.subscribe"])
    expect(third.methods()).toEqual(["events.subscribe", "session.start"])
  })

  // A connection that has closed refuses every call by itself. One left open shows that the controller makes none.
  it("asks nothing of a connection the supervisor let go of while its keys were on their way, though it still takes calls", async () => {
    const keys = heldKeys()
    const { core, supervisor, controller, coreGoes } = setup({ keys })
    keys.sent(core.client)
    await controller.start({ keep: true })
    coreGoes()
    const second = scriptedCore()
    supervisor.becomes("ready", second.client)
    await settle()

    supervisor.becomes("restarting")
    keys.sent(second.client)
    await settle()

    expect(second.methods()).toEqual(["events.subscribe"])
    expect(controller.standing).toBe("waiting")
  })

  it("ends the meeting here when the core that is back will not carry it on, and tells the windows why, and that it was kept", async () => {
    const { supervisor, controller, capture, notices, coreGoes, logged } = setup()
    await controller.start({ keep: true })
    coreGoes()

    // A core that has just started holds no key until it is handed one.
    const next = scriptedCore()
    next.refuse("session.start", new RpcError("not_configured", "no key is set for speech-to-text"))
    supervisor.becomes("ready", next.client)
    await settle()

    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
    expect(notices).toEqual([{ code: "core_lost" }, { code: "meeting_ended", kept: true, reason: "not_carried_on" }])
    expect(logged).toContain('error [meeting] not carried on {"meetingId":"meeting-1","code":"not_configured"}')
  })

  // Erased, a meeting that is carried on would lose the lines it had before its core went.
  it("has the core finish the session it begins after all for a meeting it was given up on carrying on", async () => {
    const { supervisor, controller, capture, timers, notices, coreGoes } = setup()
    await controller.start({ keep: true })
    coreGoes()
    const next = scriptedCore()
    next.hold("session.start")
    supervisor.becomes("ready", next.client)
    await settle()
    timers.advance(15_000)
    await settle()
    expect(controller.standing).toBe("idle")
    expect(notices.at(-1)).toEqual({ code: "meeting_ended", kept: true, reason: "not_carried_on" })

    next.release()
    await settle()

    expect(next.methods()).toEqual(["events.subscribe", "session.start", "session.finish"])
    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
  })

  it("has the session ended that the core began for a meeting the user ended here meanwhile", async () => {
    const { supervisor, controller, capture, coreGoes } = setup()
    await controller.start({ keep: true })
    coreGoes()

    const next = scriptedCore()
    next.hold("session.start")
    supervisor.becomes("ready", next.client)
    await settle()
    expect(await controller.finish()).toEqual(DONE)
    next.release()
    await settle()

    expect(next.methods()).toEqual(["events.subscribe", "session.start", "session.finish"])
    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
  })

  it("ends a meeting that was being finished: its lines are stored, and nothing more of it is captured", async () => {
    const { core, controller, capture, notices, coreGoes } = setup()
    await controller.start({ keep: true })
    core.hold("session.finish")
    const finishing = controller.finish()
    await settle()

    coreGoes()

    expect(await finishing).toEqual(DONE)
    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
    expect(notices).toEqual([{ code: "meeting_ended", kept: true, reason: "core_away" }])
  })
})

/** A shell whose relay and controller were made in the order asked for, with everything the two send the windows. */
function shell(first: "controller" | "relay") {
  const core = scriptedCore()
  const supervisor = supervised()
  const capture = captureStandIn()
  const timers = manualTimers()
  const quiet = { info: () => {}, warn: () => {}, error: () => {} }
  const made: { controller?: MeetingController; relay?: CoreRelay } = {}
  const { sent, windows } = askingWindows(() => made.relay)
  const parts = {
    controller(): void {
      made.controller = new MeetingController({
        core: supervisor,
        capture,
        captureOptions: () => ({ source: "both", deviceId: "" }),
        setTimer: timers.setTimer,
        logger: quiet,
        keys: { handedOver: () => Promise.resolve() }
      })
      made.controller.onNotice((notice) => windows.broadcast("meeting:notice", notice))
    },
    relay(): void {
      const meeting = { interruptedBy: (said: Said): boolean => made.controller?.interruptedBy(said) ?? false }
      made.relay = relayCore({ core: supervisor, meeting, answers: NO_ANSWERS, windows, setTimer: timers.setTimer, logger: quiet })
    }
  }
  parts[first]()
  parts[first === "relay" ? "controller" : "relay"]()
  const { controller } = made
  if (controller === undefined) throw new Error("the shell was made without its controller")
  supervisor.becomes("ready", core.client)
  return { core, supervisor, capture, controller, sent, window: (): WindowStanding => windowAfter(sent) }
}

// The relay passes on what the core says of its session, and a window takes an idle session for the end of the meeting.
describe("what the windows hear of a core that stops under a meeting", () => {
  // Listeners hear an event in the order they were set, and the windows must be shown the same whichever is first.
  describe.each(["controller", "relay"] as const)("when the %s hears the core first", (first) => {
    it("leaves the meeting on screen while the shell waits to carry it on, and Stop then ends it there", async () => {
      const { core, capture, controller, sent, window } = shell(first)
      await controller.start({ keep: true })
      const before = window()
      expect(before).toMatchObject({ state: "live", meetingId: "meeting-1" })

      core.say("idle", "stop")

      expect(controller.standing).toBe("waiting")
      expect(capture.running).not.toBeNull()
      expect(window()).toEqual({ ...before, waiting: true })
      expect(sent).toContainEqual(["meeting:notice", { code: "core_lost" }])

      expect(await controller.finish()).toEqual(DONE)
      expect(window()).toMatchObject({ state: "idle", meetingId: null })
    })

    it("keeps the meeting's clock when the next core carries it on", async () => {
      const { core, supervisor, controller, window } = shell(first)
      await controller.start({ keep: false })
      const { since } = window()

      core.say("idle", "stop")
      core.close()
      supervisor.becomes("restarting")
      supervisor.becomes("ready", scriptedCore("another").client)
      await settle()

      expect(controller.standing).toBe("live")
      expect(window()).toMatchObject({ state: "live", meetingId: "another-1", since })
    })

    it("shows that a session is over which the shell does not carry on: another client's, and its own that was being finished", async () => {
      const others = shell(first)
      await settle()
      others.core.say("live", "start", "replay-1")
      expect(others.window()).toMatchObject({ state: "live", meetingId: "replay-1" })
      others.core.say("idle", "stop")
      expect(others.window()).toMatchObject({ state: "idle", meetingId: null })

      const own = shell(first)
      await own.controller.start({ keep: true })
      own.core.hold("session.finish")
      const finishing = own.controller.finish()
      await settle()
      own.core.say("idle", "stop")
      expect(own.controller.standing).toBe("idle")
      expect(own.window()).toMatchObject({ state: "idle", meetingId: null })
      // The finish is answered once the core's connection has closed, as it does after those words.
      own.core.close()
      expect(await finishing).toEqual(DONE)
    })

    it("still leaves the meeting on screen when the core it is being carried on in stops before it has answered", async () => {
      const { core, supervisor, controller, window } = shell(first)
      await controller.start({ keep: false })
      core.close()
      supervisor.becomes("restarting")
      const second = scriptedCore("second")
      second.hold("session.start")
      supervisor.becomes("ready", second.client)
      await settle()

      // The session the second core began is none the shell knows the id of yet.
      second.say("live", "start", "second-1")
      second.say("idle", "stop")

      expect(controller.standing).toBe("waiting")
      expect(window()).toMatchObject({ state: "live", meetingId: "second-1" })
    })
  })

  // Its session is over before the shell has taken the meeting up, and the windows were told so.
  it("has a start refused whose core said that it is stopping the moment it had answered", async () => {
    const { core, capture, controller, sent, window } = shell("controller")
    core.hold("session.start")
    const starting = controller.start({ keep: true })
    await settle()

    core.release()
    core.say("idle", "stop")

    expect(await starting).toEqual(refusedWith("unavailable"))
    expect(controller.standing).toBe("idle")
    expect(capture.starts).toEqual([])
    expect(window()).toMatchObject({ state: "idle", meetingId: null })
    expect(sent.filter(([channel]) => channel === "meeting:notice")).toEqual([])
  })
})

// A core that is killed says nothing more, and the one started in its place says nothing of the session it does not have.
describe("what the windows show of a session that went with its core without a word", () => {
  describe.each(["controller", "relay"] as const)("when the %s hears the core first", (first) => {
    it("is that it is over, once the core started in its place has said that it has none", async () => {
      const { core, supervisor, controller, window } = shell(first)
      await settle()
      core.say("live", "start", "replay-1")
      const shown = window()
      expect(shown).toMatchObject({ state: "live", meetingId: "replay-1" })

      core.close()
      supervisor.becomes("restarting")
      // Until a core is ready nothing says what became of the session.
      expect(window()).toEqual(shown)
      supervisor.becomes("ready", scriptedCore("next").client)
      await settle()

      expect(controller.standing).toBe("idle")
      expect(window()).toMatchObject({ state: "idle", meetingId: null, since: null })
    })

    it("is that it is over, once the core is started no more", async () => {
      const { core, supervisor, window } = shell(first)
      await settle()
      core.say("live", "start", "replay-1")
      core.close()

      supervisor.becomes("failed")

      expect(window()).toMatchObject({ state: "idle", meetingId: null, since: null })
    })

    it("is that the shell's own start is over, which the core announced and went before answering", async () => {
      const { core, supervisor, controller, window } = shell(first)
      core.hold("session.start")
      const starting = controller.start({ keep: true })
      await settle()
      core.say("live", "start", "meeting-1")
      expect(window()).toMatchObject({ state: "live", meetingId: "meeting-1" })

      core.close()
      supervisor.becomes("restarting")
      expect((await starting).ok).toBe(false)
      supervisor.becomes("ready", scriptedCore("next").client)
      await settle()

      expect(controller.standing).toBe("idle")
      expect(window()).toMatchObject({ state: "idle", meetingId: null })
    })

    it("is still the meeting the shell carries on, which that core has not begun a session for when it is asked", async () => {
      const { core, supervisor, controller, window } = shell(first)
      await controller.start({ keep: true })
      const { since } = window()
      core.close()
      supervisor.becomes("restarting")
      const next = scriptedCore("next")
      next.hold("session.start")
      supervisor.becomes("ready", next.client)
      await settle()

      // The core has answered the window that it has no session: the shell's start of one is still with it.
      expect(controller.standing).toBe("waiting")
      expect(window()).toMatchObject({ state: "live", meetingId: "meeting-1", since })
      next.release()
      await settle()

      expect(controller.standing).toBe("live")
      expect(window()).toMatchObject({ state: "live", meetingId: "meeting-1", since })
    })
  })
})

describe("a core that is given up on in a meeting", () => {
  it("ends the meeting in the shell, stops the capture, and has the windows told that the core is no longer started", async () => {
    const { core, supervisor, controller, capture, notices } = setup()
    await controller.start({ keep: true })
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 0))

    core.close()
    supervisor.becomes("failed")

    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
    expect(notices).toEqual([{ code: "meeting_ended", kept: true, reason: "core_stopped" }])
    // Nothing is kept for a core that will not be back, and the next start is refused until the app is started again.
    controller.hear(frame(AUDIO_CHANNEL_MICROPHONE, 1))
    expect(await controller.start({ keep: true })).toEqual(refusedWith("unavailable"))
  })

  it("ends a meeting that was waiting for it, and says of one that was not kept that it was not", async () => {
    const { supervisor, controller, capture, notices, coreGoes } = setup()
    await controller.start({ keep: false })
    coreGoes()
    supervisor.becomes("starting")
    expect(controller.standing).toBe("waiting")

    supervisor.becomes("failed")

    expect(controller.standing).toBe("idle")
    expect(capture.running).toBeNull()
    expect(notices).toEqual([{ code: "core_lost" }, { code: "meeting_ended", kept: false, reason: "core_stopped" }])
  })
})

describe("quitting during a meeting", () => {
  /** Electron's quit, as much as the quit hook uses: before-quit, which the hook holds up, and then the exit. */
  function quitOf(made: ReturnType<typeof setup>) {
    const done: string[] = []
    let hook = (_event: { preventDefault(): void }): void => {}
    const app = {
      exited: false,
      on: (_event: string, listener: typeof hook): void => void (hook = listener),
      quit(): void {
        let prevented = false
        hook({ preventDefault: () => (prevented = true) })
        if (!prevented) app.exited = true
      }
    }
    finishBeforeQuit(app as never, {
      // No settings window is open, and no window has a call with the core.
      windows: { closeSettings: async () => {} },
      relay: { settled: async () => {} },
      meeting: made.controller,
      // No sound check runs: the setup guide is not open.
      soundCheck: { stop: () => {} },
      capture: { stop: () => void done.push(`capture stopped, running ${made.capture.running !== null}`) },
      core: { stop: async () => void done.push(`core stopped after ${made.core.methods().at(-1)}`) },
      setTimer: made.timers.setTimer,
      logger: { error: () => {} }
    })
    return { app, done }
  }

  it("finishes the meeting in the core first, which stops the capture, and only then stops the core", async () => {
    const made = setup()
    const { app, done } = quitOf(made)
    await made.controller.start({ keep: true })
    made.core.hold("session.finish")

    app.quit()
    await settle()
    // The core is waiting for the meeting's last words: nothing is stopped yet but the capture, which a finish stops.
    expect(made.core.methods().at(-1)).toBe("session.finish")
    expect(made.capture.running).toBeNull()
    expect(done).toEqual([])
    expect(app.exited).toBe(false)

    made.core.release()
    await settle()
    await settle()
    expect(done).toEqual(["capture stopped, running false", "core stopped after session.finish"])
    expect(made.controller.standing).toBe("idle")
    expect(app.exited).toBe(true)
  })

  it("ends a meeting whose core is away in the shell at once, and goes on", async () => {
    const made = setup()
    const { app, done } = quitOf(made)
    await made.controller.start({ keep: true })
    made.coreGoes()

    app.quit()
    await settle()
    await settle()

    expect(made.notices).toEqual([{ code: "core_lost" }, { code: "meeting_ended", kept: true, reason: "core_away" }])
    expect(made.capture.running).toBeNull()
    expect(done).toHaveLength(2)
    expect(app.exited).toBe(true)
  })
})

// No stand-in for the core here: the protocol's own client on the socket of a core started for the test, whose
// speech-to-text provider is the scripted one.
describe("a meeting in a real core", () => {
  const KEY = "made-up-key-for-a-scripted-provider"

  /**
   * A controller whose connection to the core is its own, as the shell's is, with the capture a stand-in. `keysOn` makes
   * the hand-over of the keys on that shell's supervisor, as the entry does. Without it there are none to wait for.
   */
  async function shellOn(socketPath: string, keysOn?: (supervisor: ReturnType<typeof supervised>) => KeyHandOver) {
    const connection = await connectCore({ socketPath, client: "kuroko-shell" })
    onTestFinished(() => connection.close())
    const supervisor = supervised()
    const keys = keysOn === undefined ? { handedOver: () => Promise.resolve() } : keysOn(supervisor)
    const capture = captureStandIn()
    const notices: MeetingNotice[] = []
    const { setTimer } = manualTimers()
    const logger = { info: () => {}, warn: () => {}, error: () => {} }
    const controller = new MeetingController({
      core: supervisor,
      capture,
      captureOptions: () => ({ source: "both", deviceId: "" }),
      setTimer,
      logger,
      keys
    })
    controller.onNotice((notice) => notices.push(notice))
    // The windows of that shell: what its relay passes on to them of the core, and what the controller tells them.
    const made: { relay?: CoreRelay } = {}
    const { sent, windows } = askingWindows(() => made.relay)
    controller.onNotice((notice) => windows.broadcast("meeting:notice", notice))
    made.relay = relayCore({ core: supervisor, meeting: controller, answers: NO_ANSWERS, windows, setTimer, logger })
    supervisor.becomes("ready", connection)
    return { connection, supervisor, capture, controller, notices, window: (): WindowStanding => windowAfter(sent) }
  }

  /** A stand-in Keychain whose opening waits, from the moment the test says so until the test lets it go on. */
  function slowKeychain() {
    const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
    let gate: Promise<void> = Promise.resolve()
    let open = (): void => {}
    return {
      isAsyncEncryptionAvailable: () => Promise.resolve(true),
      encryptStringAsync: (value: string) => Promise.resolve(flipped(Buffer.from(value))),
      async decryptStringAsync(sealed: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
        await gate
        return { result: flipped(sealed).toString(), shouldReEncrypt: false }
      },
      hold(): void {
        gate = new Promise((resolve) => {
          open = resolve
        })
      },
      release: (): void => open()
    }
  }

  /**
   * Waits for what the shell does over its connection, with no look at a clock: a core answers in order, so each
   * answer awaited here is one more turn in which the calls the shell made before it were answered.
   */
  async function reached(connection: Pick<MeetingConnection, "call">, there: () => boolean): Promise<void> {
    while (!there()) await connection.call("session.get", {})
  }

  /** The samples of a channel's frames, one after the other. */
  function samplesOf(frames: AudioFrame[]): number[] {
    return frames.flatMap(({ samples }) => [...samples])
  }

  /** The names a core says it holds a key under. */
  async function heldBy(client: Pick<MeetingConnection, "call">): Promise<SecretName[]> {
    const { secrets } = await client.call("secrets.status", {})
    return secrets.filter(({ set }) => set).map(({ name }) => name)
  }

  it("is refused while the core holds no key, and with one sends each channel's frames to a stream of its own, in order", async () => {
    const stt = new ScriptedStt({ scripts: [[{ fromSample: 0, toSample: 1_600, text: "We ship on Friday.", turnEnd: true }]] })
    const core = await ownTestCore({ stt })
    const { connection, capture, controller } = await shellOn(core.core.socketPath)

    expect(await controller.start({ keep: true })).toEqual(refusedWith("not_configured"))
    expect(capture.starts).toEqual([])
    expect(controller.standing).toBe("idle")

    await core.client.call("secrets.set", { name: "assemblyai.apiKey", value: KEY })
    expect(await controller.start({ keep: true })).toEqual(DONE)
    expect(capture.running).not.toBeNull()
    const system = Array.from({ length: 10 }, (_, index) => frame(AUDIO_CHANNEL_SYSTEM, index))
    const microphone = Array.from({ length: 10 }, (_, index) => frame(AUDIO_CHANNEL_MICROPHONE, index))
    for (let index = 0; index < 10; index++) {
      controller.hear(system[index])
      controller.hear(microphone[index])
    }
    // The core answers in order, so by this answer it has taken every frame sent before it.
    const { meetingId } = await connection.call("session.get", {})

    expect(stt.streams).toHaveLength(2)
    expect([...stt.stream(0).samples]).toEqual(samplesOf(system))
    expect([...stt.stream(1).samples]).toEqual(samplesOf(microphone))

    expect(await controller.finish()).toEqual(DONE)
    expect(capture.running).toBeNull()
    expect(controller.standing).toBe("idle")
    // What was said on the other side's channel is a line of the meeting the core keeps, and no line is the shell's.
    const kept = await core.client.call("meetings.get", { meetingId: meetingId ?? "" })
    expect(kept.meeting).toMatchObject({ status: "finished", keep: true })
    expect(kept.lines).toMatchObject([{ channel: "system", text: "We ship on Friday.", echo: false }])
  })

  it("is carried on in the core that is started after its own stopped: the same meeting, with the frames kept meanwhile first", async () => {
    const temp = ownTempHome()
    const first = await ownTestCore({ stt: new ScriptedStt() }, temp)
    await first.client.call("secrets.set", { name: "assemblyai.apiKey", value: KEY })
    const shell = await shellOn(first.core.socketPath)
    const { supervisor, capture, controller, notices, window } = shell
    expect(await controller.start({ keep: true })).toEqual(DONE)
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 0))
    const { meetingId } = await shell.connection.call("session.get", {})
    await reached(shell.connection, () => window().state === "live")
    const shown = window()

    // The core stops under the meeting, as one does that is asked to end, and its process goes.
    first.client.close()
    await first.core.stop()
    await shell.connection.closed
    supervisor.becomes("restarting")
    expect(controller.standing).toBe("waiting")
    // The core said that its session was over before it went. No window was told so: the meeting is still on screen.
    expect(window()).toEqual({ ...shown, waiting: true })
    const kept = [frame(AUDIO_CHANNEL_SYSTEM, 1), frame(AUDIO_CHANNEL_SYSTEM, 2)]
    for (const heard of kept) controller.hear(heard)

    // The next core starts on the same folder, and is handed its key before the shell's connection is ready.
    const stt = new ScriptedStt()
    const second = await ownTestCore({ stt }, temp)
    await second.client.call("secrets.set", { name: "assemblyai.apiKey", value: KEY })
    const connection = await connectCore({ socketPath: second.core.socketPath, client: "kuroko-shell" })
    onTestFinished(() => connection.close())
    supervisor.becomes("ready", connection)
    await reached(connection, () => controller.standing === "live")
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 3))

    expect(await connection.call("session.get", {})).toEqual({ state: "live", meetingId })
    expect(window()).toEqual({ ...shown, waiting: true })
    expect([...stt.stream(0).samples]).toEqual(samplesOf([...kept, frame(AUDIO_CHANNEL_SYSTEM, 3)]))
    expect(capture.starts).toHaveLength(1)
    expect(capture.stops).toBe(0)
    expect(notices).toEqual([{ code: "core_lost" }])
    expect(await controller.finish()).toEqual(DONE)
    expect((await second.client.call("meetings.get", { meetingId: meetingId ?? "" })).meeting.status).toBe("finished")
  })

  it("is carried on in a core that is ready before its key was opened: the core has the key before it is asked for the session", async () => {
    const temp = ownTempHome()
    const keychain = slowKeychain()
    const vault = new Vault(path.join(temp.home, "vault.json"), { box: keychainBox(keychain), logger: { warn: () => {} } })
    await vault.set("assemblyai.apiKey", KEY)
    // No core is handed its key by the test here: each has it from the vault alone, through the shell's hand-over.
    const first = await ownTestCore({ stt: new ScriptedStt() }, temp)
    const shell = await shellOn(first.core.socketPath, (supervisor) =>
      handOverKeys({ vault, core: supervisor, logger: { warn: () => {} } })
    )
    const { supervisor, controller, notices } = shell
    expect(await controller.start({ keep: true })).toEqual(DONE)
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 0))
    const { meetingId } = await shell.connection.call("session.get", {})

    first.client.close()
    await first.core.stop()
    await shell.connection.closed
    supervisor.becomes("restarting")
    expect(controller.standing).toBe("waiting")
    const kept = [frame(AUDIO_CHANNEL_SYSTEM, 1), frame(AUDIO_CHANNEL_SYSTEM, 2)]
    for (const heard of kept) controller.hear(heard)

    // The next core is ready while the Keychain has yet to open the key.
    keychain.hold()
    const stt = new ScriptedStt()
    const second = await ownTestCore({ stt }, temp)
    const connection = await connectCore({ socketPath: second.core.socketPath, client: "kuroko-shell" })
    onTestFinished(() => connection.close())
    supervisor.becomes("ready", connection)
    // Three answers of that core: by the third, a controller that did not wait for the keys has been refused the session
    // and has ended the meeting. One that waits stands as it did after any number of them.
    for (let answers = 0; answers < 3; answers++) await connection.call("session.get", {})

    const whileHeld = {
      standing: controller.standing,
      notices: [...notices],
      held: await heldBy(second.client),
      session: await second.client.call("session.get", {})
    }
    expect(whileHeld).toEqual({
      standing: "waiting",
      notices: [{ code: "core_lost" }],
      held: [],
      session: { state: "idle", meetingId: null }
    })

    keychain.release()
    // A meeting that was ended instead never stands live: the wait is for whatever comes after waiting.
    await reached(connection, () => controller.standing !== "waiting")

    expect(controller.standing).toBe("live")
    expect(await connection.call("session.get", {})).toEqual({ state: "live", meetingId })
    expect(await heldBy(second.client)).toEqual(["assemblyai.apiKey"])
    expect(notices).toEqual([{ code: "core_lost" }])
    controller.hear(frame(AUDIO_CHANNEL_SYSTEM, 3))
    await connection.call("session.get", {})
    expect([...stt.stream(0).samples]).toEqual(samplesOf([...kept, frame(AUDIO_CHANNEL_SYSTEM, 3)]))
  })
})
