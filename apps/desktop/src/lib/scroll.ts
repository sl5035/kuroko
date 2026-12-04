import { useEffect, useRef } from "react"

interface Scrollable {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  scrollTo(options: { top: number }): void
}

/** True when the reader is at, or within `slack` of, the bottom of a scrolling list. */
export function isNearBottom(el: Omit<Scrollable, "scrollTo">, slack = 24): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= slack
}

/**
 * Keep a list on its newest content while the reader is at the bottom, and leave it alone once they scroll up.
 * `pin` jumps back to following, for when the user adds content themselves.
 */
export function useStickToBottom<T extends Scrollable>(deps: unknown[]) {
  const ref = useRef<T | null>(null)
  const stick = useRef(true)
  useEffect(() => {
    if (stick.current) ref.current?.scrollTo({ top: ref.current.scrollHeight })
  }, deps)
  return {
    ref,
    onScroll: () => {
      if (ref.current) stick.current = isNearBottom(ref.current)
    },
    pin: () => {
      stick.current = true
    }
  }
}
