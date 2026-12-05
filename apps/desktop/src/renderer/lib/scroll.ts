import { useCallback, useEffect, useRef } from "react"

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
 * `pin` jumps back to following, for when the user adds content themselves, and `follow` goes to the newest
 * content now, for a list that grows by more than its `deps` tell.
 */
export function useStickToBottom<T extends Scrollable>(deps: unknown[]) {
  const ref = useRef<T | null>(null)
  const stick = useRef(true)
  // Both are the same function at every render, so that an effect or a callback built on one stays the same too.
  const follow = useCallback(() => {
    if (stick.current) ref.current?.scrollTo({ top: ref.current.scrollHeight })
  }, [])
  const pin = useCallback(() => {
    stick.current = true
  }, [])
  useEffect(follow, deps)
  return {
    ref,
    onScroll: () => {
      if (ref.current) stick.current = isNearBottom(ref.current)
    },
    pin,
    follow
  }
}
