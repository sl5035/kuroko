import { useCallback, useEffect, useRef } from "react"

interface Scrollable {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  scrollTo(options: { top: number }): void
}

/** How far above where the list would stand a reader still counts as following it. */
const SLACK = 24

/** Where a list that is followed stands: on its end, but never past `newestStart`, so that a tall newest item is read from its top. */
export function followedTop(
  { scrollHeight, clientHeight }: Pick<Scrollable, "scrollHeight" | "clientHeight">,
  newestStart = Infinity
): number {
  return Math.max(0, Math.min(scrollHeight - clientHeight, newestStart))
}

/**
 * Keep a list on its newest content while the reader is there, and leave it alone once they scroll up. `startOfNewest`, the same
 * function at every render, says where the newest item begins: the list never moves past it.
 * `pin` jumps back to following, for when the user adds content themselves, and `follow` goes to the newest
 * content now, for a list that grows by more than its `deps` tell.
 */
export function useStickToBottom<T extends Scrollable>(deps: unknown[], startOfNewest?: (list: T) => number) {
  const ref = useRef<T | null>(null)
  const stick = useRef(true)
  // Both are the same function at every render, so that an effect or a callback built on one stays the same too.
  const follow = useCallback(() => {
    const list = ref.current
    if (!stick.current || list === null) return
    const top = followedTop(list, startOfNewest?.(list))
    // Never up: a reader further down a tall item is reading it.
    if (top > list.scrollTop) list.scrollTo({ top })
  }, [startOfNewest])
  const pin = useCallback(() => {
    stick.current = true
  }, [])
  useEffect(follow, deps)
  return {
    ref,
    onScroll: () => {
      const list = ref.current
      if (list) stick.current = list.scrollTop >= followedTop(list, startOfNewest?.(list)) - SLACK
    },
    pin,
    follow
  }
}
