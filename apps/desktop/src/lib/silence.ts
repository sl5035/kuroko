/** Below this RMS a mic is sending digital silence; the speech worker uses the same line. A live mic stays above it. */
export const SILENCE_RMS = 1e-4
/** How long a mic may send only digital silence before it counts as dead. */
export const DEAD_MIC_MS = 2000

/**
 * Watches the mic for digital silence. The first time it lasts DEAD_MIC_MS the mic is reopened; the second
 * time the user is told. Sound in between starts over, and clears the notice if one was given.
 */
export class MicWatchdog {
  private silentMs = 0
  private reopened = false
  private told = false

  constructor(private readonly on: { reopen(): void; dead(): void; recovered(): void }) {}

  /** One buffer of mic samples lasting `ms`. */
  feed(samples: Float32Array, ms: number): void {
    if (rms(samples) >= SILENCE_RMS) {
      if (this.told) this.on.recovered()
      this.silentMs = 0
      this.reopened = false
      this.told = false
      return
    }
    this.silentMs += ms
    if (this.silentMs < DEAD_MIC_MS) return
    this.silentMs = 0
    if (!this.reopened) {
      this.reopened = true
      this.on.reopen()
    } else if (!this.told) {
      this.told = true
      this.on.dead()
    }
  }
}

function rms(samples: Float32Array): number {
  let sum = 0
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i]
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0
}
