/** As much of a page as the refresh looks at: whether it is in sight, and a way to hear that change. */
interface VisiblePage {
  readonly visibilityState: string
  addEventListener(type: "visibilitychange", listener: () => void): void
  removeEventListener(type: "visibilitychange", listener: () => void): void
}

/**
 * Calls `refresh` every `everyMs` while the page is in sight, and at once each time it comes back into sight.
 * Nothing is asked while its window is hidden, minimized or covered. Returns what stops it.
 */
export function refreshWhileVisible(page: VisiblePage, refresh: () => void, everyMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | undefined
  const start = (): void => {
    timer = setInterval(refresh, everyMs)
  }
  const onVisibilityChange = (): void => {
    clearInterval(timer)
    if (page.visibilityState !== "visible") return
    // What the page shows went stale while nobody could see it.
    refresh()
    start()
  }
  if (page.visibilityState === "visible") start()
  page.addEventListener("visibilitychange", onVisibilityChange)
  return () => {
    page.removeEventListener("visibilitychange", onVisibilityChange)
    clearInterval(timer)
  }
}
