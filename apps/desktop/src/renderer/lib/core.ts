import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import type { EventParams, MethodParams } from "@kuroko/protocol"
import type { CoreCallReply, WindowEvent, WindowMethod } from "@shared/ipc"
import type { CoreState } from "@shared/types"
import { api, log } from "@/lib/api"
import { CoreQuery, type CoreAnswer } from "@/lib/coreQuery"
import { plainError } from "@/lib/errors"
import { useEvent } from "@/lib/hooks"

/** The core as a window reaches it: through the shell, and only for what the protocol marks for windows. */
export const core = {
  /**
   * Calls a method of the core's and resolves to its answer: the result, or the code of what went wrong. It never
   * rejects: a call the bridge could not carry at all is answered `internal`.
   */
  async call<M extends WindowMethod>(method: M, params: MethodParams<M>): Promise<CoreCallReply<M>> {
    try {
      return await api.core.call(method, params)
    } catch (err) {
      log("error", "core", "call not carried", { method, reason: plainError(err) })
      return { ok: false, error: { code: "internal" } }
    }
  },

  /** Hears one of the core's events until the function it returns is called. */
  on<E extends WindowEvent>(event: E, listener: (params: EventParams<E>) => void): () => void {
    return api.on("core:event", (message) => {
      if (message.event === event) listener(message.params as EventParams<E>)
    })
  },

  /** How the core is doing now. */
  state: (): Promise<CoreState> => api.invoke("core:state")
}

/** How the core is doing, or null until the shell has said. */
export function useCoreState(): CoreState | null {
  const [state, setState] = useState<CoreState | null>(null)
  useEffect(() => {
    void core.state().then(setState, (err: unknown) => log("error", "core", "state not read", plainError(err)))
  }, [])
  useEvent("core:state", setState)
  return state
}

/** What came of a call to the core, and `reload` to make it again. */
export type CoreCall<M extends WindowMethod> = CoreAnswer<M> & { reload: () => void }

/**
 * Calls a method of the core's once the core is ready, and again each time it becomes ready or `reload` is called.
 * The params are compared by what they hold, so an object written out in the call does not ask again at each render.
 */
export function useCoreCall<M extends WindowMethod>(method: M, params: MethodParams<M>): CoreCall<M> {
  const state = useCoreState()
  const paramsKey = JSON.stringify(params)
  const query = useMemo(() => new CoreQuery(() => core.call(method, params)), [method, paramsKey])
  useEffect(() => {
    if (state !== null) query.coreIs(state)
  }, [query, state])
  const answer = useSyncExternalStore(query.subscribe, query.answer)
  return { ...answer, reload: query.reload }
}
