/**
 * The waits before the core is started again, by how many exits are remembered: each after 5 s is twice the last,
 * up to 30 s. Giving up at the fifth exit comes first, so the last two are waited only if that number is raised.
 */
const DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000]
/** How long an exit is remembered. */
const EXIT_MEMORY_MS = 120_000
/** With this many exits remembered at once, the core is not started again. */
const EXITS_TO_GIVE_UP = 5

export interface RestartDecision {
  /** The exits still remembered, the latest included, oldest first. */
  exits: number[]
  /** How long to wait before starting the core again, or null when it has gone too often to be started again. */
  delayMs: number | null
}

/** How long to wait before starting the core again when this many of its exits are remembered, one at least. */
export function restartDelayMs(exitCount: number): number {
  return DELAYS_MS[Math.min(exitCount, DELAYS_MS.length) - 1]
}

/**
 * What follows the core's process going at `now`, given the earlier exits still remembered: with five at once it is not started again.
 * An exit is forgotten two minutes later, not counting `waitedInVainMs`, the time this process was waited for without ever being ready.
 */
export function restartPolicy(earlierExits: readonly number[], now: number, waitedInVainMs = 0): RestartDecision {
  // A wait that came to nothing has aged no exit: starts that are each waited for as long as an exit is remembered still add up.
  const exits = [...earlierExits.map((at) => at + waitedInVainMs), now].filter((at) => now - at < EXIT_MEMORY_MS)
  return { exits, delayMs: exits.length >= EXITS_TO_GIVE_UP ? null : restartDelayMs(exits.length) }
}
