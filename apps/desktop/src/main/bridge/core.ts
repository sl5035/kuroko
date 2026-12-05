import {
  isMethodName,
  METHODS,
  RpcError,
  WINDOW_EVENTS,
  WINDOW_METHODS,
  type Client,
  type ErrorCode,
  type EventName,
  type MethodName,
  type MethodParams
} from "@kuroko/protocol"
import type { CoreCallReply, CoreEvent, CoreFailure, WindowMethod } from "../../shared/ipc"
import type { RunAnswers } from "../answers/runAnswers"
import type { MeetingController } from "../meeting/controller"
import type { Logger } from "../services/logger"
import type { Supervisor } from "../supervisor/supervisor"
import type { WindowManager } from "../windows/WindowManager"

export interface CoreRelayDeps {
  /** The core's supervisor: its connection to the core while the core is ready, and each change of the core's state. */
  core: Pick<Supervisor, "onChange"> & { readonly client: Client | null }
  /** The shell's meeting. Of what a core that stops under it leaves of it, the windows hear from the shell. */
  meeting: Pick<MeetingController, "interruptedBy">
  /** The answers of this run: told of each one the app asks for, and of the sources the core says an answer cites. */
  answers: Pick<RunAnswers, "asked" | "cited">
  windows: Pick<WindowManager, "broadcast">
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  logger: Pick<Logger, "warn" | "error">
}

export interface CoreRelay {
  /** Answers a window's call with the core's result, or with the code of what went wrong. It never rejects. */
  call(method: unknown, params: unknown): Promise<CoreCallReply>
  /** Puts a question to the core for the shell itself, as a window's call would: checked, and given up after as long. */
  ask(params: MethodParams<"answer.ask">): Promise<CoreCallReply<"answer.ask">>
}

type Failed = Extract<CoreCallReply, { ok: false }>

const SCOPE = "bridge"
/** How long the core has to answer a window's call. A core that is suspended or stuck answers nothing, so the shell does. */
const ANSWER_DEADLINE_MS = 15_000

function isWindowMethod(method: string): method is WindowMethod {
  return isMethodName(method) && WINDOW_METHODS.includes(method)
}

/** What a window is told of an error of the core's. The error's message is a developer's, and stays in the shell. */
function failure(err: RpcError): CoreFailure {
  return err.messageKey === undefined ? { code: err.code } : { code: err.code, messageKey: err.messageKey }
}

/** What may be logged of an error: its name. Its message could quote anything. */
function nameOf(err: unknown): string {
  return err instanceof Error ? err.name : typeof err
}

/**
 * Stands between the windows and the core. A window's call goes to the core only for a method the protocol marks
 * for windows, and the core's events and its state go to every window, the events only if marked likewise.
 */
export function relayCore({ core, meeting, answers, windows, setTimer, logger }: CoreRelayDeps): CoreRelay {
  /** Ends a call here. `method` is given only when it is a name from the protocol's table, never a window's text. */
  function refuse(code: ErrorCode, method?: MethodName): Failed {
    logger.warn(SCOPE, "call refused", { code, method })
    return { ok: false, error: { code } }
  }

  async function forward<M extends WindowMethod>(method: M, params: unknown): Promise<CoreCallReply<M>> {
    const parsed = METHODS[method].params.safeParse(params)
    if (!parsed.success) return refuse("invalid_params", method)
    const client = core.client
    if (client === null) return { ok: false, error: { code: "unavailable" } }
    // Giving the call up is what ends it here: the window gets its answer, and the connection stops waiting for one.
    const overdue = new AbortController()
    const cancelDeadline = setTimer(() => overdue.abort(), ANSWER_DEADLINE_MS)
    try {
      // What a schema returns is what it takes: the client and the core each parse it again.
      return { ok: true, result: await client.call(method, parsed.data as MethodParams<M>, { signal: overdue.signal }) }
    } catch (err) {
      if (overdue.signal.aborted) {
        logger.warn(SCOPE, "call not answered", { method, waitedMs: ANSWER_DEADLINE_MS })
        return { ok: false, error: { code: "unavailable" } }
      }
      if (err instanceof RpcError) return { ok: false, error: failure(err) }
      logger.error(SCOPE, "call failed", { method, error: nameOf(err) })
      return { ok: false, error: { code: "internal" } }
    } finally {
      cancelDeadline()
    }
  }

  /** Asks a question. Every answer the app asks for is noted, a window's and the shell's own, by the id the core gives it. */
  async function ask(params: unknown): Promise<CoreCallReply<"answer.ask">> {
    const reply = await forward("answer.ask", params)
    if (reply.ok) answers.asked(reply.result.answerId)
    return reply
  }

  /**
   * Whether an event is kept from the windows: that a core which stops ended its session, said of the meeting the
   * shell holds. A window would take it for the end of a meeting that waits for the next core.
   */
  function withheld(said: CoreEvent): boolean {
    return said.event === "session.state" && meeting.interruptedBy(said.params)
  }

  function pass<E extends EventName>(client: Client, event: E): void {
    client.on(event, (params) => {
      const said = { event, params } as CoreEvent
      // Kept before any window hears of a source, so the one a window then asks to have opened is known here.
      if (said.event === "answer.citations") answers.cited(said.params.answerId, said.params.citations)
      if (!withheld(said)) windows.broadcast("core:event", said)
    })
  }

  /** Subscriptions are a connection's own, so each new connection is asked for the events windows may hear. */
  function follow(client: Client): void {
    for (const event of WINDOW_EVENTS) pass(client, event)
    void client.subscribe([...WINDOW_EVENTS]).catch((err: unknown) => {
      logger.warn(SCOPE, "events not subscribed to", { error: err instanceof RpcError ? err.code : nameOf(err) })
    })
  }

  // The supervisor has a connection only while the core is ready, and a new one each time the core becomes so.
  const followConnection = (): void => {
    if (core.client !== null) follow(core.client)
  }
  followConnection()
  core.onChange((state, reason) => {
    windows.broadcast("core:state", { state, reason })
    followConnection()
  })

  return {
    async call(method, params) {
      if (typeof method !== "string") return refuse("invalid_request")
      // A method the protocol keeps from windows is refused as one it does not have.
      if (!isWindowMethod(method)) return refuse("method_not_found", isMethodName(method) ? method : undefined)
      return method === "answer.ask" ? ask(params) : forward(method, params)
    },
    ask
  }
}
