/**
 * Lets one swap of a source run at a time. A request arriving during a swap isn't dropped: once the swap
 * ends, `recheck` compares what is now open with what is wanted, so a slower open can't leave an old choice.
 */
export class SwapGate {
  private busy = false
  private missed = false

  get swapping(): boolean {
    return this.busy
  }

  async run(swap: () => Promise<void>, recheck: () => Promise<void>): Promise<void> {
    if (this.busy) {
      this.missed = true
      return
    }
    this.busy = true
    try {
      await swap()
    } finally {
      this.busy = false
      if (this.missed) {
        this.missed = false
        await recheck()
      }
    }
  }
}
