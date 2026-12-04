/** How long "Discard this meeting?" waits for an answer before the toolbar goes back to normal. */
export const DISCARD_PROMPT_MS = 5000

/** The bin's two-step discard: ask first, and give up after DISCARD_PROMPT_MS with nothing thrown away. */
export class DiscardPrompt {
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly onChange: (asking: boolean) => void) {}

  ask(): void {
    this.stopTimer()
    this.timer = setTimeout(() => this.close(), DISCARD_PROMPT_MS)
    this.onChange(true)
  }

  close(): void {
    this.stopTimer()
    this.onChange(false)
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}
