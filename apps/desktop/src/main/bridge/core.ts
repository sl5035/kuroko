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
  type MethodParams,
  type MethodResult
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
  /**
   * The answers of this run: told of each one the app asks for, of the sources one cites, of those the core says changed,
   * of each one as it is read back, and of one the core has no more.
   */
  answers: Pick<RunAnswers, "asked" | "cited" | "changed" | "readBack" | "askedAmong" | "forget">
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
  /** Resolves once every call a window has made so far is answered: by the core, or here when it was refused or given up. */
  settled(): Promise<void>
}

type Failed = Extract<CoreCallReply, { ok: false }>

/** Hears the result of a call that was given up, on the connection it was made on, should the core come to one after all. */
type Late<M extends WindowMethod> = (client: Client, result: MethodResult<M>) => void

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

/** Rejects once the signal aborts, and never settles otherwise. */
function aborted(signal: AbortSignal): Promise<never> {
  const giveUp = (reject: (err: RpcError) => void): void => reject(new RpcError("cancelled", "the wait for an answer was given up"))
  return new Promise((_, reject) => signal.addEventListener("abort", () => giveUp(reject), { once: true }))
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

  async function forward<M extends WindowMethod>(method: M, params: unknown, late?: Late<M>): Promise<CoreCallReply<M>> {
    const parsed = METHODS[method].params.safeParse(params)
    if (!parsed.success) return refuse("invalid_params", method)
    const client = core.client
    if (client === null) return { ok: false, error: { code: "unavailable" } }
    // What a schema returns is what it takes: the client and the core each parse it again.
    return callOn(client, method, parsed.data as MethodParams<M>, late)
  }

  /**
   * Calls the core and answers with its result or with the code of what went wrong, after 15 seconds at the most. A
   * call that is given up stays with the core, which may serve it yet: `late` hears the result it then comes to.
   */
  async function callOn<M extends WindowMethod>(
    client: Client,
    method: M,
    params: MethodParams<M>,
    late?: Late<M>
  ): Promise<CoreCallReply<M>> {
    // Giving the call up is what ends it here. The connection stops waiting for an answer too, unless one is still to be heard.
    const overdue = new AbortController()
    const cancelDeadline = setTimer(() => overdue.abort(), ANSWER_DEADLINE_MS)
    const answer = client.call(method, params, late === undefined ? { signal: overdue.signal } : {})
    try {
      return { ok: true, result: await Promise.race([answer, aborted(overdue.signal)]) }
    } catch (err) {
      if (overdue.signal.aborted) {
        logger.warn(SCOPE, "call not answered", { method, waitedMs: ANSWER_DEADLINE_MS })
        // Only a result is of interest late: a refusal began nothing in the core, and neither does a connection that closes.
        if (late !== undefined) {
          void answer.then(
            (result) => late(client, result),
            () => {}
          )
        }
        return { ok: false, error: { code: "unavailable" } }
      }
      if (err instanceof RpcError) return { ok: false, error: failure(err) }
      logger.error(SCOPE, "call failed", { method, error: nameOf(err) })
      return { ok: false, error: { code: "internal" } }
    } finally {
      cancelDeadline()
    }
  }

  /**
   * Stops an answer the core began for a question that was given up here. The asker was told that the core is not
   * running, so nobody follows that answer: left alone it is worked out, sent to a model and paid for unseen.
   */
  async function stopLate(client: Client, answerId: string): Promise<void> {
    const stopped = await callOn(client, "answer.cancel", { answerId })
    if (stopped.ok) logger.warn(SCOPE, "late answer stopped", { answerId, wasRunning: stopped.result.cancelled })
    else logger.warn(SCOPE, "late answer not stopped", { answerId, code: stopped.error.code })
  }

  /** Asks a question. Every answer the app asks for is noted, a window's and the shell's own, by the id the core gives it. */
  async function ask(params: unknown): Promise<CoreCallReply<"answer.ask">> {
    const reply = await forward("answer.ask", params, (client, { answerId }) => void stopLate(client, answerId))
    if (reply.ok) answers.asked(reply.result.answerId)
    return reply
  }

  /** Opens a chip: its answer is then one the app asked for, listed for a window made again, and its sources open. */
  async function open(params: unknown): Promise<CoreCallReply<"suggestion.open">> {
    const reply = await forward("suggestion.open", params)
    const named = METHODS["suggestion.open"].params.safeParse(params)
    if (reply.ok && named.success) answers.asked(named.data.answerId)
    return reply
  }

  /**
   * Reads an answer back, for a window or for the shell itself. One the core no longer has went with the meeting it was
   * asked in: the shell lets go of it too, so that it is listed for no window and no source of it is opened.
   */
  async function read(params: unknown): Promise<CoreCallReply<"answer.get">> {
    const reply = await forward("answer.get", params)
    const named = METHODS["answer.get"].params.safeParse(params)
    // One the core still has can have lost its lines to a source that was deleted: no address is kept past the lines that cite it.
    if (reply.ok) answers.readBack(reply.result)
    if (!reply.ok && reply.error.code === "not_found" && named.success) answers.forget(named.data.answerId)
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
      if (said.event === "answers.changed") {
        // Each lost its lines or went, by the protocol's word: a window that hears of it finds no address of it left to open.
        answers.changed(said.params.answerIds)
        // The core names the answers that changed and not how: of each the app asked for, the shell asks whether it is still there.
        for (const answerId of answers.askedAmong(said.params.answerIds)) void read({ answerId })
      }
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

  async function carry(method: unknown, params: unknown): Promise<CoreCallReply> {
    if (typeof method !== "string") return refuse("invalid_request")
    // A method the protocol keeps from windows is refused as one it does not have.
    if (!isWindowMethod(method)) return refuse("method_not_found", isMethodName(method) ? method : undefined)
    if (method === "answer.get") return read(params)
    if (method === "suggestion.open") return open(params)
    return method === "answer.ask" ? ask(params) : forward(method, params)
  }

  /** The calls of windows that are still to be answered. A quit waits for them before it stops the core. */
  const awaited = new Set<Promise<CoreCallReply>>()

  return {
    call(method, params) {
      const reply = carry(method, params)
      awaited.add(reply)
      void reply.finally(() => awaited.delete(reply))
      return reply
    },
    ask,
    async settled() {
      await Promise.all(awaited)
    }
  }
}
