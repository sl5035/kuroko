import { useState } from "react"
import type { CoreFailure } from "@shared/ipc"
import { accountFailureInWords } from "./sources"

/** What a control of an account's is answered with: done, or the core's code for why not. */
type ActionReply = { ok: true } | { ok: false; error: CoreFailure }

/** One thing at a time asked of an account: whether it is under way, why the last one was refused, and what the last one did. */
export interface AccountAction {
  busy: boolean
  failure: string | null
  /** What the last request did, in words, where nothing else in the row shows it; null after a refusal and before any request. */
  done: string | null
  /** Asks, and calls `onDone` once it went well. It never rejects: a request that was not carried counts as `internal`. */
  run(ask: () => Promise<ActionReply>, done?: string): Promise<void>
}

/**
 * Asks, and resolves to what the row says once it was answered: what was done, with the words given for it, or why not. It
 * never rejects: a request that was not carried counts as `internal`.
 */
export async function answeredInWords(
  ask: () => Promise<ActionReply>,
  done: string | null
): Promise<Pick<AccountAction, "failure" | "done">> {
  const reply = await ask().catch((): ActionReply => ({ ok: false, error: { code: "internal" } }))
  return reply.ok ? { failure: null, done } : { failure: accountFailureInWords(reply.error), done: null }
}

/** Runs the controls of one account's row one at a time, and keeps what the last one did or was refused with. */
export function useAccountAction(onDone: () => void): AccountAction {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const run = async (ask: () => Promise<ActionReply>, words: string | null = null): Promise<void> => {
    setBusy(true)
    setFailure(null)
    setDone(null)
    const said = await answeredInWords(ask, words)
    setBusy(false)
    setFailure(said.failure)
    setDone(said.done)
    if (said.failure === null) onDone()
  }
  return { busy, failure, done, run }
}
