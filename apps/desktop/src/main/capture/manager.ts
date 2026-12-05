import { AUDIO_CHANNEL_MICROPHONE, type AudioFrame } from "@kuroko/protocol"
import {
  CAPTURE_SOURCES,
  type CaptureChannelCounts,
  type CaptureCommand,
  type CaptureSource,
  type CaptureStage,
  type CaptureState,
  type CaptureStatus
} from "../../shared/capture"
import type { AudioSource } from "../../shared/types"
import type { Logger } from "../services/logger"
import { captureMessage } from "./messages"

/** What to capture: which of the sources, and the microphone that was picked, or "" for the default one. */
export interface CaptureOptions {
  source: AudioSource
  deviceId: string
}

/** Why the capture window was made again: its process went, its page did not load, or it had gone quiet. */
export type CaptureRestartReason = "renderer_gone" | "load_failed" | "not_answering"

/** Why a capture ended: it was asked to, its page could open no source, or its window kept having to be made again. */
export type CaptureStopReason = "asked" | "no_source" | "window_failed"

/**
 * What the manager says of a capture, in the order it happens: `starting`, what the page says of each source,
 * `started` once one runs, `restarting` when the window is made again, and `stopped` at the end. Of a capture that
 * does not come to run it says itself that a source is waited for, where the page has not said what became of it.
 */
export type CaptureManagerStatus =
  | { status: "starting" }
  | Exclude<CaptureStatus, { status: "stopped" }>
  | { status: "restarting"; reason: CaptureRestartReason }
  | { status: "stopped"; reason: CaptureStopReason }

/** The shell's end of the channel to a capture page. */
export interface CapturePort {
  postMessage(command: CaptureCommand): void
  /** Calls `listener` with each message the page posts, from now on. */
  onMessage(listener: (data: unknown) => void): void
  close(): void
}

/** The window a capture runs in, as much of it as the manager uses. `PagePort` is the page's end of the channel. */
export interface CaptureWindow<PagePort> {
  /** Hands the page its end of the channel, once the page is there to take it. */
  deliver(port: PagePort): void
  /** Calls `listener` when the window can capture no more: its process went, or its page did not load. */
  onGone(listener: (reason: Exclude<CaptureRestartReason, "not_answering">) => void): void
  destroy(): void
}

export interface CaptureManagerDeps<PagePort> {
  /** Makes the window, which loads the capture page and is never shown. */
  makeWindow(): CaptureWindow<PagePort>
  /** Makes a channel: one end for the shell to keep, the other for the page. */
  makeChannel(): { shell: CapturePort; page: PagePort }
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  /** Takes each frame as it comes, placed on a clock that never goes back. */
  sink(frame: AudioFrame): void
  logger: Pick<Logger, "info" | "warn" | "error">
}

/** One capture window, from when it is made until it is destroyed. */
interface Run<PagePort> {
  window: CaptureWindow<PagePort>
  port: CapturePort
  /** Whether the page has said its capture runs: only from then on do its frames count from a clock the shell knows. */
  started: boolean
  /** Whether the page has said anything since the last look. */
  heard: boolean
  /** Where the page last said each source stands, of those it has said that of. */
  sources: Map<CaptureSource, "opened" | "failed" | "waiting">
  /** The sources that had opened when the shell said they are waited for, since the capture did not come to run. */
  owed: CaptureSource[]
  cancelLook(): void
}

const SCOPE = "capture"
/**
 * A capture that runs sends a frame fifty times a second. A window that has sent nothing between two looks, this
 * far apart, has stopped answering.
 */
const UNANSWERED_MS = 5_000
/**
 * A capture that does not run this long after its page was asked for it is said to be waited for. That is more than
 * the time after which a page says so itself of a source that is slow to open.
 */
const START_UNANSWERED_MS = 10_000
/** How long after the last restart of the window the earlier ones are forgotten. */
const RESTART_MEMORY_MS = 60_000
/** The window is not made again when that would be this many restarts remembered at once: the capture ends. */
const RESTARTS_TO_GIVE_UP = 5

const nothing = (): void => {}
const noCounts = (): Record<CaptureSource, CaptureChannelCounts> => ({
  microphone: { frames: 0, lastSample: null, gaps: 0 },
  system: { frames: 0, lastSample: null, gaps: 0 }
})

/**
 * Runs a capture in a window of its own, which it makes when the capture starts, makes again when the window dies or
 * goes quiet, and destroys when the capture stops. Frames reach the sink on one clock for as long as the manager lives.
 */
export class CaptureManager<PagePort> {
  /** What is being captured, from start to stop, whichever window it runs in. */
  private wanted: CaptureOptions | null = null
  private run: Run<PagePort> | null = null
  private stage: CaptureStage = "idle"
  private counts = noCounts()
  private restarts = 0
  private rememberedRestarts = 0
  private cancelForget = nothing
  /** What the page sent of this capture that was not passed on: no frame or status, or a frame out of its place. */
  private dropped = 0
  /** Where the clock has got to: the end of the last frame passed on, of whichever capture. */
  private clock = 0
  /** What is added to a page's own count of samples, which begins again each time a page starts a capture. */
  private offset = 0
  private readonly listeners: Array<(status: CaptureManagerStatus) => void> = []

  constructor(private readonly deps: CaptureManagerDeps<PagePort>) {}

  /** Where the capture stands, and what each channel has passed on since it started. */
  state(): CaptureState {
    return {
      stage: this.stage,
      microphone: { ...this.counts.microphone },
      system: { ...this.counts.system },
      restarts: this.restarts
    }
  }

  /** Hears everything said of a capture, each after the state it brings has been reached. */
  onStatus(listener: (status: CaptureManagerStatus) => void): void {
    this.listeners.push(listener)
  }

  /** Starts a capture. It does nothing while one runs: that one is stopped first. */
  start(options: CaptureOptions): void {
    if (this.wanted !== null) return
    this.wanted = options
    this.counts = noCounts()
    this.restarts = 0
    this.dropped = 0
    this.launch(options)
    this.tell("starting", { status: "starting" })
  }

  /** Stops the capture and destroys its window, which lets go of every device. */
  stop(): void {
    if (this.wanted !== null) this.end("asked")
  }

  private launch(options: CaptureOptions): void {
    const window = this.deps.makeWindow()
    const { shell: port, page } = this.deps.makeChannel()
    const run: Run<PagePort> = { window, port, started: false, heard: false, sources: new Map(), owed: [], cancelLook: nothing }
    this.run = run
    port.onMessage((data) => this.hear(run, data))
    window.onGone((reason) => this.restart(run, reason))
    window.deliver(page)
    // The command waits in the channel until the page has taken its end.
    port.postMessage({ type: "start", ...options })
    // A page that has not started may wait on the user, so its window is left as it is. What it has not said itself
    // is said for it: that each source is waited for, whether the page answers nothing or opened it and runs nothing.
    run.cancelLook = this.deps.setTimer(() => {
      for (const source of CAPTURE_SOURCES[options.source]) {
        const stands = run.sources.get(source)
        if (stands === "failed" || stands === "waiting") continue
        if (stands === "opened") run.owed.push(source)
        this.tell(this.stage, { status: "waiting", source })
      }
    }, START_UNANSWERED_MS)
  }

  private hear(run: Run<PagePort>, data: unknown): void {
    // A window that was let go of may still have had something on its way.
    if (this.run !== run) return
    run.heard = true
    const message = captureMessage(data)
    if (message === null) this.dropped += 1
    else if ("samples" in message) this.frame(run, message)
    else this.status(run, message)
  }

  private frame(run: Run<PagePort>, frame: AudioFrame): void {
    const counts = this.counts[frame.channel === AUDIO_CHANNEL_MICROPHONE ? "microphone" : "system"]
    const firstSample = this.offset + frame.firstSample
    // The sink is promised a clock that never goes back, whatever a page sends: before it said it had started,
    // its count belongs to no clock, and a frame for samples that were passed on already has no place left.
    if (!run.started || (counts.lastSample !== null && firstSample <= counts.lastSample)) {
      this.dropped += 1
      return
    }
    if (counts.lastSample !== null && firstSample !== counts.lastSample + 1) counts.gaps += 1
    counts.frames += 1
    counts.lastSample = firstSample + frame.samples.length - 1
    this.clock = Math.max(this.clock, counts.lastSample + 1)
    this.deps.sink({ channel: frame.channel, firstSample, samples: frame.samples })
  }

  private status(run: Run<PagePort>, status: CaptureStatus): void {
    if (status.status === "stopped") {
      // The answer to a start that could open no source: each source has said why it failed.
      this.end("no_source")
    } else if (status.status === "started") {
      run.started = true
      // The page counts from the start of the capture it has just begun; the shell's clock carries on from what it heard.
      this.offset = this.clock
      this.watch(run)
      this.tell("running", status)
      // A source that had opened was said to be waited for while the capture did not run. Now that it does, the
      // source is said to have opened once more, which is what takes that back.
      for (const source of run.owed) this.tell("running", { status: "opened", source })
    } else {
      if (status.status === "opened" || status.status === "failed" || status.status === "waiting") {
        run.sources.set(status.source, status.status)
      }
      // A page knows its own window alone. A source it could not open had run all the same when frames of it were
      // passed on from an earlier window of this capture: then it is opening it again that failed.
      const ran = status.status === "failed" && this.counts[status.source].frames > 0
      this.tell(this.stage, ran ? { ...status, reopening: true } : status)
    }
  }

  /** Looks again and again whether the page has said anything since the last look, and makes the window again when not. */
  private watch(run: Run<PagePort>): void {
    run.cancelLook()
    run.heard = false
    run.cancelLook = this.deps.setTimer(() => {
      if (run.heard) this.watch(run)
      else this.restart(run, "not_answering")
    }, UNANSWERED_MS)
  }

  /** Makes the window again and starts the capture in it, unless the window has had to be made again too often. */
  private restart(run: Run<PagePort>, reason: CaptureRestartReason): void {
    const wanted = this.wanted
    if (this.run !== run || wanted === null) return
    this.dispose(run)
    this.cancelForget()
    this.rememberedRestarts += 1
    if (this.rememberedRestarts >= RESTARTS_TO_GIVE_UP) {
      this.deps.logger.error(SCOPE, "the window kept failing", { reason, restarts: this.restarts })
      this.end("window_failed")
      return
    }
    this.cancelForget = this.deps.setTimer(() => {
      this.rememberedRestarts = 0
    }, RESTART_MEMORY_MS)
    this.restarts += 1
    this.launch(wanted)
    this.tell("restarting", { status: "restarting", reason })
  }

  private end(reason: CaptureStopReason): void {
    if (this.run !== null) this.dispose(this.run)
    this.cancelForget()
    this.rememberedRestarts = 0
    this.wanted = null
    const { microphone, system } = this.counts
    this.deps.logger.info(SCOPE, "counts", {
      microphoneFrames: microphone.frames,
      microphoneGaps: microphone.gaps,
      systemFrames: system.frames,
      systemGaps: system.gaps,
      restarts: this.restarts,
      dropped: this.dropped
    })
    this.tell("idle", { status: "stopped", reason })
  }

  private dispose(run: Run<PagePort>): void {
    this.run = null
    run.cancelLook()
    run.port.close()
    run.window.destroy()
  }

  /** Listeners are told last, when everything the status involves has been done. */
  private tell(stage: CaptureStage, said: CaptureManagerStatus): void {
    this.stage = stage
    const { status, ...fields } = said
    const level = status === "failed" || status === "restarting" ? "warn" : "info"
    this.deps.logger[level](SCOPE, status, Object.keys(fields).length > 0 ? fields : undefined)
    for (const listener of this.listeners) listener(said)
  }
}
