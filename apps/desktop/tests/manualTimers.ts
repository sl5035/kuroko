/** Timers that run when the test moves its clock on, and never by themselves: no test waits for time to pass. */
export function manualTimers() {
  let now = 0
  const waiting: Array<{ fn: () => void; at: number }> = []
  return {
    /** Runs `fn` once the clock has been moved on by `ms` milliseconds, and returns what cancels it. */
    setTimer(fn: () => void, ms: number): () => void {
      const timer = { fn, at: now + ms }
      waiting.push(timer)
      return () => {
        if (waiting.includes(timer)) waiting.splice(waiting.indexOf(timer), 1)
      }
    },
    advance(ms: number): void {
      now += ms
      for (const timer of waiting.filter(({ at }) => at <= now)) {
        waiting.splice(waiting.indexOf(timer), 1)
        timer.fn()
      }
    },
    /** How many timers are set and have neither run nor been cancelled. */
    pending: (): number => waiting.length
  }
}
