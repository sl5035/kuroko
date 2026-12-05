import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import type { MethodParams, MethodResult } from "@kuroko/protocol"
import type { CoreCallReply, CoreFailure, WindowMethod } from "@shared/ipc"
import type { CoreStatus } from "@shared/types"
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

  /** How the core is doing now, and why. */
  status: (): Promise<CoreStatus> => api.invoke("core:state")
}

/** How the core is doing and why, or null until the shell has said. */
export function useCoreStatus(): CoreStatus | null {
  const [status, setStatus] = useState<CoreStatus | null>(null)
  useEffect(() => {
    void core.status().then(setStatus, (err: unknown) => log("error", "core", "state not read", plainError(err)))
  }, [])
  useEvent("core:state", setStatus)
  return status
}

/**
 * What came of a call to the core, `reload` to make it again as a timer or a retry does, `changed` to make it again
 * after a change, whatever was awaited, and `take` for a result that came as the answer to a change.
 */
export type CoreCall<M extends WindowMethod> = CoreAnswer<M> & {
  reload: () => void
  changed: () => void
  take: (result: MethodResult<M>) => void
}

/**
 * Calls a method of the core's once the core is ready, and again each time it becomes ready, is reloaded or is told of a change.
 * The params are compared by what they hold, so an object written out in the call does not ask again at each render.
 */
export function useCoreCall<M extends WindowMethod>(method: M, params: MethodParams<M>): CoreCall<M> {
  const state = useCoreStatus()?.state ?? null
  const paramsKey = JSON.stringify(params)
  const query = useMemo(() => new CoreQuery(() => core.call(method, params)), [method, paramsKey])
  useEffect(() => {
    if (state !== null) query.coreIs(state)
  }, [query, state])
  const answer = useSyncExternalStore(query.subscribe, query.answer)
  return { ...answer, reload: query.reload, changed: query.changed, take: query.take }
}

/** New values for settings a window may change. */
type SettingsUpdate = MethodParams<"settings.update">["changes"]

/** The core's settings as a window holds them, and `update` to change some: it resolves to what went wrong, or to null. */
export type CoreSettings = CoreCall<"settings.get"> & { update: (changes: SettingsUpdate) => Promise<CoreFailure | null> }

/**
 * The core's settings, read again whenever any client has changed one. The core answers a change with every setting
 * as it then stands, which is taken at once: what a section shows next is what was saved.
 */
export function useCoreSettings(): CoreSettings {
  const settings = useCoreCall("settings.get", {})
  useEvent("core:event", (said) => {
    if (said.event === "settings.changed") settings.changed()
  })
  const update = async (changes: SettingsUpdate): Promise<CoreFailure | null> => {
    const reply = await core.call("settings.update", { changes })
    if (!reply.ok) return reply.error
    settings.take(reply.result)
    return null
  }
  return { ...settings, update }
}
