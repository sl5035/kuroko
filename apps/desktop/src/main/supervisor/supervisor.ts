import type { CoreConnection } from "@kuroko/core/client"
import type { Client } from "@kuroko/protocol"
import type { CoreState, CoreStateReason, CoreStatus } from "../../shared/types"
import type { Logger } from "../services/logger"
import { restartPolicy } from "./restartPolicy"

/** The core's process, as much of it as the supervisor uses. */
export interface CoreProcess {
  /** The id of the process: undefined until it has spawned, and again once it has ended. */
  pid(): number | undefined
  /** Asks the process to end, as SIGTERM does: a core that serves its socket closes what it holds first. */
  stop(): void
  /** Ends the process at once. Its exit is then reported like any other. */
  kill(): void
  /** Calls `listener` once, with the exit status, when the process has ended. */
  onExit(listener: (code: number) => void): void
}

export interface SupervisorDeps {
  /** Starts the core's process. */
  fork(): CoreProcess
  /** Connects to the core's socket and says hello; rejects while no core answers there. */
  connect(): Promise<CoreConnection>
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  /** Milliseconds that never go backwards. */
  now(): number
  logger: Pick<Logger, "info" | "warn" | "error">
}

/** One process of the core, from its start to its exit. */
interface Run {
  process: CoreProcess
  /** `ending` once the supervisor has set about ending the process itself: from then on only its exit matters. */
  stage: "connecting" | "connected" | "ending"
  client: CoreConnection | null
  timedOut: boolean
  refusals: number
  lastRefusal: string | null
  cancelRetry(): void
  cancelDeadline(): void
  cancelKill(): void
}

const SCOPE = "core"
const CONNECT_RETRY_MS = 50
// Before a core serves its socket it copies a database that needs migrating and migrates it, which a large one does not
// do in seconds. A core that dies is seen at once by its exit, so this bounds only the wait for one that hangs.
const READY_DEADLINE_MS = 120_000
const STOP_GRACE_MS = 5_000
/** What is noted of a try that reached a core in another process than the one the shell started. */
const NOT_OWN_CORE = "not_own_core"
const LOG_LEVELS = { starting: "info", ready: "info", restarting: "warn", failed: "error", stopped: "info" } as const

const nothing = (): void => {}

/** What may be logged of an error: its code when it has one, else its name. Its message could quote anything. */
function label(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") return err.code
  return err instanceof Error ? err.name : typeof err
}

/**
 * Starts the core's process, connects to it, and starts it again when it goes without being asked to, until it
 * has gone too often. The process and the connection are the supervisor's alone to end.
 */
export class Supervisor {
  private current: CoreStatus = { state: "stopped", reason: null }
  private run: Run | null = null
  /** When the core's process last went unasked, as far back as the restart policy remembers. */
  private exits: number[] = []
  private cancelRestart = nothing
  private stopping: Promise<void> | null = null
  private gone = nothing
  private readonly listeners: Array<(state: CoreState, reason: CoreStateReason) => void> = []

  constructor(private readonly deps: SupervisorDeps) {}

  get state(): CoreState {
    return this.current.state
  }

  /** The state, with the reason the core came to it. */
  get status(): CoreStatus {
    return this.current
  }

  /** The connection to the core while it is ready, and nothing otherwise. */
  get client(): CoreConnection | null {
    return this.current.state === "ready" && this.run !== null ? this.run.client : null
  }

  /** Hears every change of state after it has been made, with the reason for it. */
  onChange(listener: (state: CoreState, reason: CoreStateReason) => void): void {
    this.listeners.push(listener)
  }

  /** Starts the core. It does nothing once the core has been started, or stopped. */
  start(): void {
    if (this.current.state !== "stopped" || this.stopping !== null) return
    this.launch("start_requested")
  }

  /**
   * Stops the core for good and resolves once its process has gone. The process is asked to end by signal, which
   * reaches the one the shell started and no other core, and is killed if it has not gone five seconds later.
   */
  stop(): Promise<void> {
    if (this.stopping === null) {
      let done = nothing
      this.stopping = new Promise<void>((resolve) => {
        done = resolve
      })
      this.end(done)
    }
    return this.stopping
  }

  private launch(reason: "start_requested" | "restart_due"): void {
    let forked: CoreProcess
    try {
      forked = this.deps.fork()
    } catch (err) {
      this.deps.logger.error(SCOPE, "the process could not be started", { error: label(err) })
      this.restartOrGiveUp("spawn_failed")
      return
    }
    const run: Run = {
      process: forked,
      stage: "connecting",
      client: null,
      timedOut: false,
      refusals: 0,
      lastRefusal: null,
      cancelRetry: nothing,
      cancelDeadline: nothing,
      cancelKill: nothing
    }
    this.run = run
    forked.onExit((code) => this.exited(run, code))
    this.awaitReady(run)
    this.change("starting", reason)
  }

  /** Tries the socket until the core answers there, and ends a process that has not answered by the deadline. */
  private awaitReady(run: Run): void {
    run.cancelDeadline = this.deps.setTimer(() => {
      run.cancelRetry()
      run.stage = "ending"
      run.timedOut = true
      this.deps.logger.warn(SCOPE, "not ready in time", { waitedMs: READY_DEADLINE_MS, refusals: run.refusals, last: run.lastRefusal })
      run.process.kill()
    }, READY_DEADLINE_MS)
    this.connect(run)
  }

  private connect(run: Run): void {
    this.deps.connect().then(
      (client) => this.connected(run, client),
      (err: unknown) => this.refused(run, label(err))
    )
  }

  /** Counts a try that reached no core the shell may use, and makes the next one a moment later. */
  private refused(run: Run, why: string): void {
    if (this.run !== run || run.stage !== "connecting") return
    run.refusals += 1
    run.lastRefusal = why
    run.cancelRetry = this.deps.setTimer(() => this.connect(run), CONNECT_RETRY_MS)
  }

  private connected(run: Run, client: CoreConnection): void {
    // An answer that comes after the process went, or after the supervisor set about ending it, is of no use.
    if (this.run !== run || run.stage !== "connecting") {
      client.close()
      return
    }
    // A core in another process answered: it holds the folder, is not the shell's to use, and counts as no answer.
    if (client.hello.pid !== run.process.pid()) {
      client.close()
      this.refused(run, NOT_OWN_CORE)
      return
    }
    run.cancelDeadline()
    run.stage = "connected"
    run.client = client
    void client.closed.then(() => this.disconnected(run, client))
    this.change("ready", "connected", { refusals: run.refusals })
  }

  /** A connection that closes while the process lives on is made again, within the same deadline as the first. */
  private disconnected(run: Run, client: Client): void {
    if (this.run !== run || run.client !== client || run.stage !== "connected") return
    run.client = null
    run.stage = "connecting"
    this.awaitReady(run)
    this.change("starting", "connection_lost")
  }

  private exited(run: Run, code: number): void {
    run.cancelRetry()
    run.cancelDeadline()
    run.cancelKill()
    run.client?.close()
    this.run = null
    if (this.stopping !== null) {
      this.deps.logger.info(SCOPE, "process exited", { code })
      this.gone()
      return
    }
    this.restartOrGiveUp(run.timedOut ? "start_timed_out" : "process_exited", { code })
  }

  /** Counts a process that went without being asked to, then waits to start the next one, or gives up. */
  private restartOrGiveUp(reason: "process_exited" | "start_timed_out" | "spawn_failed", fields: Record<string, number> = {}): void {
    const waitedInVainMs = reason === "start_timed_out" ? READY_DEADLINE_MS : 0
    const { exits, delayMs } = restartPolicy(this.exits, this.deps.now(), waitedInVainMs)
    this.exits = exits
    if (delayMs === null) {
      this.change("failed", "too_many_exits", { ...fields, exits: exits.length })
      return
    }
    this.cancelRestart = this.deps.setTimer(() => this.launch("restart_due"), delayMs)
    this.change("restarting", reason, { ...fields, delayMs })
  }

  private end(done: () => void): void {
    this.cancelRestart()
    const run = this.run
    if (run === null) {
      done()
    } else {
      this.gone = done
      run.cancelRetry()
      run.cancelDeadline()
      // A process that is already being killed is only waited for.
      if (run.stage !== "ending") this.askToStop(run)
      run.stage = "ending"
    }
    this.change("stopped", "stop_requested")
  }

  private askToStop(run: Run): void {
    // By signal, never over the connection: a signal reaches the shell's own process at every stage of its start.
    run.process.stop()
    run.cancelKill = this.deps.setTimer(() => run.process.kill(), STOP_GRACE_MS)
  }

  /** Listeners are told last, when everything the change involves has been done. */
  private change(state: CoreState, reason: CoreStateReason, fields: Record<string, number> = {}): void {
    this.current = { state, reason }
    this.deps.logger[LOG_LEVELS[state]](SCOPE, `state ${state}`, { reason, ...fields })
    for (const listener of this.listeners) listener(state, reason)
  }
}
