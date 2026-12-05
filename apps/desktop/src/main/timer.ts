/** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
export function setTimer(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms)
  return () => clearTimeout(timer)
}
