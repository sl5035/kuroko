import type { CoreConnection } from "@kuroko/core/client"
import {
  AUDIO_CHANNEL_MICROPHONE,
  AUDIO_CHANNEL_SYSTEM,
  AUDIO_SAMPLE_RATE_HZ,
  RpcError,
  type AudioChannel,
  type AudioFrame,
  type Client,
  type EventParams,
  type MethodName,
  type MethodParams,
  type MethodResult
} from "@kuroko/protocol"
import type { CalendarEventRef, CoreFailure, MeetingReply, MeetingStartOptions } from "../../shared/ipc"
import type { MeetingEnd, MeetingNotice } from "../../shared/meeting"
import type { CaptureManager, CaptureManagerStatus, CaptureOptions } from "../capture/manager"
import type { Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import type { KeyHandOver } from "../vault/handOver"
import { captureNotice } from "./notices"

/**
 * Where the shell's meeting stands. `waiting` is a meeting whose core has gone: it waits for the core to be back, to
 * be carried on in, or to be given up on.
 */
export type MeetingStanding = "idle" | "starting" | "live" | "paused" | "finishing" | "waiting"

type MeetingControl = "start" | "pause" | "resume" | "finish" | "discard"

/**
 * What a control leads to: "begin" starts a meeting, "ask" puts it to the core, whose own rules decide, "leave" ends
 * the meeting in the shell, and "conflict" and "unavailable" are the codes it is refused with at once.
 */
type Decision = "begin" | "ask" | "leave" | "conflict" | "unavailable"

// A core that is away can be asked nothing. A meeting can still be ended then, so that nothing goes on being captured:
// its lines are stored already. It is not erased or paused there, since nothing could tell a window that it was.
const DECISIONS: Readonly<Record<MeetingStanding, Readonly<Record<MeetingControl, Decision>>>> = {
  idle: { start: "begin", pause: "conflict", resume: "conflict", finish: "conflict", discard: "conflict" },
  starting: { start: "conflict", pause: "conflict", resume: "conflict", finish: "conflict", discard: "conflict" },
  live: { start: "conflict", pause: "ask", resume: "ask", finish: "ask", discard: "ask" },
  paused: { start: "conflict", pause: "ask", resume: "ask", finish: "ask", discard: "ask" },
  finishing: { start: "conflict", pause: "ask", resume: "ask", finish: "ask", discard: "ask" },
  waiting: { start: "conflict", pause: "unavailable", resume: "unavailable", finish: "leave", discard: "unavailable" }
}

/** The core's connection as a meeting uses it: the protocol's client, and how much it was sent that is not yet written. */
export type MeetingConnection = Client & Pick<CoreConnection, "bufferedAmount">

export interface MeetingControllerDeps {
  /** The core's supervisor: how the core is doing, its connection while it is ready, and each change of its state. */
  core: Pick<Supervisor, "state" | "onChange"> & { readonly client: MeetingConnection | null }
  /** The audio capture, whose sink is `hear`. */
  capture: Pick<CaptureManager<unknown>, "start" | "stop" | "onStatus">
  /** What to capture, read each time a capture is started. */
  captureOptions(): CaptureOptions
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  logger: Pick<Logger, "info" | "warn" | "error">
  /** The hand-over of the vault's keys: a core is asked for a session only once its connection was sent them. */
  keys: Pick<KeyHandOver, "handedOver">
}

/** The meeting the shell runs: the core's session, or what is to become one again once the core is back. */
interface Meeting {
  /** The core's id for it. A meeting that is not kept gets another when it is begun again after its core went. */
  id: string
  keep: boolean
  /** The calendar event whose cue started it: a core it is carried on in matches it to that event again. */
  event?: CalendarEventRef
  /** How a meeting that waits for its core stood when the core went, which is how it is to stand again. */
  resumeAs: "live" | "paused"
}

type Asked<M extends MethodName> = { ok: true; result: MethodResult<M> } | Refused
type Refused = Extract<MeetingReply, { ok: false }>

const SCOPE = "meeting"
const DONE: MeetingReply = { ok: true }
/** How long the core has to answer. A core that is suspended or stuck answers nothing, so the shell does. */
const ANSWER_DEADLINE_MS = 15_000
/** How long after the core refused a pause that the shell needs it is asked for again. */
const PAUSE_AGAIN_MS = 5_000
/** How much audio of each channel is kept for a core that is away, or that takes nothing: the last five seconds. */
const KEPT_SAMPLES = 5 * AUDIO_SAMPLE_RATE_HZ
/** How much may wait to be written to the core before its frames are kept instead: five seconds of both channels. */
const BACKLOG_BYTES = 2 * KEPT_SAMPLES * Int16Array.BYTES_PER_ELEMENT

function refused(code: CoreFailure["code"]): Refused {
  return { ok: false, error: { code } }
}

/** What a call is given up with that the core has not answered in time. */
const UNANSWERED = refused("unavailable")

/** What a window is told of an error of the core's: its code, and the key of the words to show if the core gave one. */
function failure(err: RpcError): CoreFailure {
  return err.messageKey === undefined ? { code: err.code } : { code: err.code, messageKey: err.messageKey }
}

/** What may be logged of an error: its name. Its message could quote anything. */
function nameOf(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

/** Rejects once the signal aborts, and never settles otherwise. */
function aborted(signal: AbortSignal): Promise<never> {
  const giveUp = (reject: (err: RpcError) => void): void => reject(new RpcError("cancelled", "the wait for an answer was given up"))
  return new Promise((_, reject) => signal.addEventListener("abort", () => giveUp(reject), { once: true }))
}

/** Whether the core says that its session ended because the core itself is stopping. */
function isCoreStop({ state, reason }: EventParams<"session.state">): boolean {
  return state === "idle" && reason === "stop"
}

/**
 * Runs a meeting through the core: the core's session is the meeting, and the capture runs while that session is live,
 * each frame going to the core on the shell's own connection. A meeting whose core goes away is carried on once it is back.
 */
export class MeetingController {
  private current: MeetingStanding = "idle"
  private meeting: Meeting | null = null
  /** The connection the meeting's session is on: only this one may send it audio. */
  private client: MeetingConnection | null = null
  /** The connection whose events are listened to, and what became of asking the core to send them. */
  private followed: { client: MeetingConnection; subscribed: Promise<Asked<"events.subscribe">> } | null = null
  /** The connection a meeting that waits is being carried on over, so that it is asked for once. */
  private carrying: MeetingConnection | null = null
  /** What the core last said of its session, and on which connection: a start learns its meeting's id only after it. */
  private heard: { client: MeetingConnection; said: EventParams<"session.state"> } | null = null
  /** What the capture that runs was started on, or null while none runs. */
  private captured: CaptureOptions | null = null
  /** The frames a core that is away was not sent, per channel, oldest first. */
  private kept = noFrames()
  /** Takes back the wait to ask again for a pause the core refused. */
  private cancelPauseAgain = (): void => {}
  private readonly listeners: Array<(notice: MeetingNotice) => void> = []

  constructor(private readonly deps: MeetingControllerDeps) {
    deps.core.onChange(() => this.coreChanged())
    deps.capture.onStatus((said) => this.captureSaid(said))
    this.coreChanged()
  }

  get standing(): MeetingStanding {
    return this.current
  }

  /** Hears what the shell itself has to say of a meeting: of its capture, and of a core that went away in it. */
  onNotice(listener: (notice: MeetingNotice) => void): void {
    this.listeners.push(listener)
  }

  /**
   * Whether the core says here that it stops under the meeting the shell holds: that interrupts the meeting, and the
   * shell says what becomes of it. Asked before or after the controller has heard the same words itself.
   */
  interruptedBy(said: EventParams<"session.state">): boolean {
    return isCoreStop(said) && this.meeting !== null && (this.current === "waiting" || this.meeting.id === said.meetingId)
  }

  /** Starts a meeting in the core and, once the core has accepted it, the capture. A refusal leaves nothing running. */
  async start({ keep, event }: MeetingStartOptions): Promise<MeetingReply> {
    if (DECISIONS[this.current].start !== "begin") return refused("conflict")
    const followed = this.followed
    if (followed === null || followed.client !== this.deps.core.client) return refused("unavailable")
    const { client } = followed
    this.current = "starting"
    // Without its events the core could pause or end the session unheard, and the capture would run on.
    const subscribed = await followed.subscribed
    // A core refuses a session it holds no key for, so it is asked only once this connection was sent the vault's keys.
    await this.deps.keys.handedOver(client)
    // The user is told that a start which was given up did not happen, so a session it leads to after all is erased.
    const begunLate = (began: MethodResult<"session.start">): void => void this.endLate(client, began.meetingId, "session.discard")
    const answer = subscribed.ok ? await this.ask(client, "session.start", { keep, source: "audio", event }, begunLate) : subscribed
    if (!answer.ok) {
      this.current = "idle"
      this.deps.logger.warn(SCOPE, "start refused", { code: answer.error.code })
      return answer
    }
    // The core went the moment it had answered, or said that it was going: what it began is cut off there, with no line in it.
    const said = this.saidOf(client, answer.result.meetingId)
    if (this.deps.core.client !== client || (said !== null && isCoreStop(said))) {
      this.current = "idle"
      return refused("unavailable")
    }
    this.meeting = { id: answer.result.meetingId, keep, event, resumeAs: "live" }
    this.client = client
    this.deps.logger.info(SCOPE, "started", { meetingId: answer.result.meetingId, keep })
    this.catchUp(client, answer.result.meetingId)
    return DONE
  }

  pause(): Promise<MeetingReply> {
    return this.control("pause", "session.pause", () => this.stand("paused"))
  }

  resume(): Promise<MeetingReply> {
    return this.control("resume", "session.resume", () => this.stand("live"))
  }

  /** Finishes the meeting. While the core is away it is ended here instead: every line it had is stored already. */
  async finish(): Promise<MeetingReply> {
    const meeting = this.meeting
    const answer = await this.control("finish", "session.finish", () => this.end())
    // A meeting that ended while the core was asked, whichever way, is what was asked for.
    return meeting !== null && this.meeting !== meeting ? DONE : answer
  }

  /** Ends the meeting and has the core erase it. */
  discard(): Promise<MeetingReply> {
    return this.control("discard", "session.discard", () => this.end())
  }

  /** The capture's sink: a frame goes to the core at once, or is kept while the core is away or reads nothing. */
  hear(frame: AudioFrame): void {
    if (this.current === "waiting") this.keep(frame)
    else if (this.current === "live" && this.client !== null) this.send(this.client, frame)
  }

  /**
   * Sends a frame, after what was kept before it. A core that has stopped reading is sent nothing: what waits for it
   * would grow without end and reach it all at once, so the last five seconds are kept, as for a core that is away.
   */
  private send(client: MeetingConnection, frame: AudioFrame): void {
    if (client.bufferedAmount() > BACKLOG_BYTES) {
      this.keep(frame)
      return
    }
    this.sendKept(client)
    client.sendAudio(frame)
  }

  /** What to capture has changed: a capture that runs is started again, on what is wanted now. */
  sourceChanged(): void {
    const wanted = this.deps.captureOptions()
    if (this.captured === null || (wanted.source === this.captured.source && wanted.deviceId === this.captured.deviceId)) return
    this.capture(false)
    this.capture(true)
  }

  private async control(control: Exclude<MeetingControl, "start">, method: SessionMethod, done: () => void): Promise<MeetingReply> {
    const decision = DECISIONS[this.current][control]
    if (decision === "leave") {
      this.leave("core_away")
      return DONE
    }
    const { meeting, client } = this
    if (decision !== "ask" || meeting === null || client === null) return refused(decision === "unavailable" ? decision : "conflict")
    const answer = await this.ask(client, method, {})
    // A meeting that ended meanwhile, or whose core went, is no longer this answer's to change.
    const still = this.meeting === meeting && this.client === client
    if (answer === UNANSWERED && still && control !== "resume") this.abandon(control, client)
    if (!answer.ok) return answer
    if (still) done()
    return DONE
  }

  /**
   * Ends the meeting in the shell when the core has not answered what was to stop the listening: nothing says that
   * such a core has gone, and the microphone would stay open for it.
   */
  private abandon(control: MeetingControl, client: MeetingConnection): void {
    this.leave("core_silent")
    // A core that wakes does what it was asked, and a session it then pauses would be nobody's to resume or to end.
    if (control === "pause") void this.endUnheld(client, "session.finish")
  }

  /** Has the core end a session that no meeting here holds, which no control would end. A refusal can only be logged. */
  private async endUnheld(client: MeetingConnection, method: "session.finish" | "session.discard"): Promise<void> {
    const ended = await this.ask(client, method, {})
    if (!ended.ok) this.deps.logger.warn(SCOPE, "session not ended", { method, code: ended.error.code })
  }

  /**
   * Asks the core, and answers with its result or with the code of what went wrong. It never rejects. A call that is
   * given up stays with the core, which may serve it yet: `late` hears the result it then comes to.
   */
  private async ask<M extends MethodName>(
    client: MeetingConnection,
    method: M,
    params: MethodParams<M>,
    late?: (result: MethodResult<M>) => void
  ): Promise<Asked<M>> {
    // Giving the call up is what ends it here. The connection stops waiting for an answer too, unless one is still to be heard.
    const overdue = new AbortController()
    const cancelDeadline = this.deps.setTimer(() => overdue.abort(), ANSWER_DEADLINE_MS)
    const answer = client.call(method, params, late === undefined ? { signal: overdue.signal } : {})
    try {
      return { ok: true, result: await Promise.race([answer, aborted(overdue.signal)]) }
    } catch (err) {
      if (overdue.signal.aborted) {
        this.deps.logger.warn(SCOPE, "call not answered", { method, waitedMs: ANSWER_DEADLINE_MS })
        // Only a result is of interest late: a refusal changed nothing in the core, and neither does a connection that closes.
        if (late !== undefined) void answer.then(late, () => {})
        return UNANSWERED
      }
      // The error's message is a developer's, and stays in the shell.
      if (err instanceof RpcError) return { ok: false, error: failure(err) }
      this.deps.logger.error(SCOPE, "call failed", { method, error: nameOf(err) })
      return refused("internal")
    } finally {
      cancelDeadline()
    }
  }

  /** Looks at how the core is doing now: a new connection is listened to, and a meeting follows what became of its core. */
  private coreChanged(): void {
    const { state, client } = this.deps.core
    if (client !== null && this.followed?.client !== client) this.follow(client)
    if (this.meeting === null) return
    // A core that was given up on, or stopped for good, carries no meeting on.
    if (state === "failed" || state === "stopped") this.leave("core_stopped")
    // The connection the session was on has gone, and with it the session.
    else if (this.client !== null && this.client !== client) this.lose()
    if (this.meeting !== null && this.current === "waiting" && client !== null && this.carrying !== client) {
      void this.carryOn(this.meeting, client)
    }
  }

  /** Subscriptions are a connection's own, so each new connection is asked for what the core says of its session. */
  private follow(client: MeetingConnection): void {
    client.on("session.state", (said) => this.coreSaid(client, said))
    // A core that answers only after it was given up does send its events: a start is then taken on this connection.
    const subscribedLate = (result: MethodResult<"events.subscribe">): void => {
      if (this.followed?.client === client) this.followed.subscribed = Promise.resolve({ ok: true, result })
    }
    this.followed = { client, subscribed: this.ask(client, "events.subscribe", { topics: ["session.state"] }, subscribedLate) }
  }

  private coreSaid(client: MeetingConnection, said: EventParams<"session.state">): void {
    this.heard = { client, said }
    if (this.client === client && this.meeting?.id === said.meetingId) this.obey(said)
  }

  /** Takes what the core says of the meeting's session: it also pauses one itself, and any client may end one. */
  private obey(said: EventParams<"session.state">): void {
    const { state } = said
    if (state === "live" || state === "paused" || state === "finishing") this.stand(state)
    // A core that stops leaves the meeting to be carried on, by the core that is started in its place.
    else if (isCoreStop(said)) this.lose()
    else if (state === "idle") this.end()
  }

  /** What the core last said on this connection, if it was of this meeting's session. */
  private saidOf(client: MeetingConnection, meetingId: string): EventParams<"session.state"> | null {
    const heard = this.heard
    return heard !== null && heard.client === client && heard.said.meetingId === meetingId ? heard.said : null
  }

  /** A meeting that has just been begun stands as the core last said, which by now may be other than live. */
  private catchUp(client: MeetingConnection, meetingId: string): void {
    const said = this.saidOf(client, meetingId)
    if (said !== null && said.state !== "starting") this.obey(said)
    else this.stand("live")
  }

  private stand(standing: "live" | "paused" | "finishing"): void {
    if (this.current !== standing) this.deps.logger.info(SCOPE, standing, { meetingId: this.meeting?.id })
    this.current = standing
    // What was kept for a core that read nothing is not for a session that listens no more.
    if (standing !== "live") this.kept = noFrames()
    this.capture(standing === "live")
  }

  private capture(on: boolean): void {
    if (!on) {
      this.captured = null
      this.deps.capture.stop()
    } else if (this.captured === null) {
      this.captured = this.deps.captureOptions()
      this.deps.capture.start(this.captured)
    }
  }

  private captureSaid(said: CaptureManagerStatus): void {
    const meeting = this.meeting
    if (meeting === null) return
    const notice = captureNotice(said)
    if (said.status !== "stopped" || said.reason === "asked") {
      if (notice !== null) this.notify(notice)
      return
    }
    // A capture that ended by itself leaves the meeting hearing nothing: paused, its streams are closed, which a
    // provider bills for, and resuming it tries the capture again.
    this.captured = null
    if (this.current === "live") {
      // That the meeting was paused for it is said once the core has taken the pause.
      void this.pauseUnheard(meeting, notice)
      return
    }
    if (notice !== null) this.notify(notice)
    if (meeting.resumeAs === "live") meeting.resumeAs = "paused"
  }

  /** Whether nothing is captured for a meeting that is still this one, and still in session with its core. */
  private unheard(meeting: Meeting): boolean {
    return this.meeting === meeting && this.captured === null && (this.current === "live" || this.current === "paused")
  }

  /**
   * Has the core pause a meeting that nothing is captured for. While the core refuses, the session stays live with its
   * streams open, so the windows are told and the pause is asked for again; `taken` is what to tell them once it is paused.
   */
  private async pauseUnheard(meeting: Meeting, taken: MeetingNotice | null): Promise<void> {
    this.cancelPauseAgain()
    if (!this.unheard(meeting)) return
    const reply = await this.pause()
    // Over, waiting for its core, being finished or captured again meanwhile: the pause is no longer wanted.
    if (!this.unheard(meeting)) return
    if (reply.ok) {
      if (taken !== null) this.notify(taken)
      return
    }
    this.deps.logger.warn(SCOPE, "pause refused", { meetingId: meeting.id, code: reply.error.code })
    this.notify({ code: "pause_refused" })
    this.cancelPauseAgain()
    this.cancelPauseAgain = this.deps.setTimer(() => void this.pauseUnheard(meeting, taken), PAUSE_AGAIN_MS)
  }

  /** The meeting's core has gone: the capture runs on and its frames are kept, until the core is back or given up on. */
  private lose(): void {
    const meeting = this.meeting
    if (meeting === null || this.current === "waiting") return
    this.client = null
    // A meeting that was being finished is over for its user, and nothing more of it is captured.
    if (this.current === "finishing") {
      this.leave("core_away")
      return
    }
    meeting.resumeAs = this.current === "paused" ? "paused" : "live"
    this.current = "waiting"
    this.deps.logger.warn(SCOPE, "core lost", { meetingId: meeting.id, resumeAs: meeting.resumeAs })
    this.notify({ code: "core_lost" })
  }

  /**
   * Carries the meeting on in a core that is ready again: the same meeting when it was kept, which that core left
   * interrupted, and another when it was not, which went with its core. The frames kept meanwhile are sent first.
   */
  private async carryOn(meeting: Meeting, client: MeetingConnection): Promise<void> {
    this.carrying = client
    const followed = this.followed
    const subscribed = followed?.client === client ? await followed.subscribed : refused("unavailable")
    // A core that has just started holds no key until it is sent them, and refusing the session would end the meeting.
    await this.deps.keys.handedOver(client)
    if (this.meeting !== meeting || this.current !== "waiting" || this.deps.core.client !== client) {
      // The meeting was ended here, or the core went, while the keys were on their way: this core is asked nothing.
      if (this.carrying === client) this.carrying = null
      return
    }
    const params = meeting.keep
      ? { keep: true, source: "audio" as const, continues: meeting.id, event: meeting.event }
      : { keep: false, source: "audio" as const, event: meeting.event }
    // A meeting that is carried on only after that was given up has ended here. Its lines are stored, so it is finished.
    const begunLate = (began: MethodResult<"session.start">): void => void this.endLate(client, began.meetingId, "session.finish")
    const answer = subscribed.ok ? await this.ask(client, "session.start", params, begunLate) : subscribed
    if (this.carrying === client) this.carrying = null
    if (this.meeting !== meeting || this.current !== "waiting") {
      // The meeting was ended here while the core was asked, so the session the core began for it is ended as well.
      if (answer.ok) void this.endUnheld(client, "session.finish")
      return
    }
    // The core went again before it answered: the next one that is ready is asked.
    if (this.deps.core.client !== client) return
    if (!answer.ok) {
      this.deps.logger.error(SCOPE, "not carried on", { meetingId: meeting.id, code: answer.error.code })
      this.leave("not_carried_on")
      return
    }
    meeting.id = answer.result.meetingId
    this.client = client
    this.deps.logger.info(SCOPE, "carried on", { meetingId: meeting.id, kept: meeting.keep, resumeAs: meeting.resumeAs })
    this.sendKept(client)
    if (meeting.resumeAs === "live") {
      this.catchUp(client, meeting.id)
      return
    }
    // A session that is begun is live. One that was paused stands paused here at once, and the core is asked to follow.
    this.current = "paused"
    await this.pauseUnheard(meeting, null)
  }

  /** Ends a session the core began only after its start was given up here, for a meeting the shell no longer has. */
  private async endLate(client: MeetingConnection, meetingId: string, method: "session.finish" | "session.discard"): Promise<void> {
    // The core has said since that this session is over: one it has now is another, and not this call's to end.
    const said = this.saidOf(client, meetingId)
    if (said === null || said.state === "idle") return
    this.deps.logger.warn(SCOPE, "started late", { meetingId, endedWith: method })
    await this.endUnheld(client, method)
  }

  /** Ends the meeting in the shell, without the core, and tells the windows so and why: they hear nothing of it from the core. */
  private leave(reason: MeetingEnd): void {
    const meeting = this.meeting
    if (meeting === null) return
    this.end()
    this.deps.logger.warn(SCOPE, "ended without the core", { meetingId: meeting.id, kept: meeting.keep, reason })
    this.notify({ code: "meeting_ended", kept: meeting.keep, reason })
  }

  private end(): void {
    if (this.meeting !== null) this.deps.logger.info(SCOPE, "ended", { meetingId: this.meeting.id })
    this.meeting = null
    this.client = null
    this.current = "idle"
    this.kept = noFrames()
    this.cancelPauseAgain()
    this.capture(false)
  }

  private keep(frame: AudioFrame): void {
    const kept = this.kept[frame.channel]
    kept.frames.push(frame)
    kept.samples += frame.samples.length
    for (let oldest = kept.frames[0]; oldest !== undefined && kept.samples > KEPT_SAMPLES; oldest = kept.frames[0]) {
      kept.frames.shift()
      kept.samples -= oldest.samples.length
    }
  }

  /** Sends what was kept in the order it was captured: both channels count from one clock. */
  private sendKept(client: MeetingConnection): void {
    const { [AUDIO_CHANNEL_MICROPHONE]: microphone, [AUDIO_CHANNEL_SYSTEM]: system } = this.kept
    // Asked with every frame that is sent, and nearly always with nothing kept.
    if (microphone.frames.length + system.frames.length === 0) return
    const frames = [...microphone.frames, ...system.frames]
    this.kept = noFrames()
    for (const frame of frames.sort((a, b) => a.firstSample - b.firstSample)) client.sendAudio(frame)
  }

  private notify(notice: MeetingNotice): void {
    for (const listener of this.listeners) listener(notice)
  }
}

type SessionMethod = "session.pause" | "session.resume" | "session.finish" | "session.discard"

function noFrames(): Record<AudioChannel, { frames: AudioFrame[]; samples: number }> {
  return { [AUDIO_CHANNEL_MICROPHONE]: { frames: [], samples: 0 }, [AUDIO_CHANNEL_SYSTEM]: { frames: [], samples: 0 } }
}
