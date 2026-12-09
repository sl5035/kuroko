import type { Client } from "@kuroko/protocol"
import { errorLabel, type Logger } from "./services/logger"

export interface WakeDeps {
  /** Electron's power monitor, as much of it as is used. */
  power: { on(event: "resume", listener: () => void): unknown }
  /** The core's supervisor: its connection to the core while the core is ready. */
  core: { readonly client: Pick<Client, "call"> | null }
  logger: Pick<Logger, "warn">
}

/** Tells the core each time the Mac wakes, so that it reads its sources at once. A core that is away then reads them when it starts. */
export function tellCoreOfWakes({ power, core, logger }: WakeDeps): void {
  power.on("resume", () => {
    // Nothing is kept for later or tried again: a core that did not hear of a wake reads each source at its next time.
    void core.client?.call("system.resumed", {}).catch((err: unknown) => logger.warn("core", "wake not told", { error: errorLabel(err) }))
  })
}
