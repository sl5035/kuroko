import type { RpcServer } from "./rpc"

/**
 * Tells which subjects' facts are no longer what a client read, by their ids alone. Tells nothing when there is none. Call
 * it once what changed them is stored.
 */
export function tellFactsChanged(publish: RpcServer["publish"], subjectIds: readonly string[]): void {
  if (subjectIds.length > 0) publish("facts.changed", { subjectIds: [...subjectIds] })
}
