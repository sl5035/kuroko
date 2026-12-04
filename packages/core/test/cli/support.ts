import type { CliIo } from "../../src/cli/main"

type StopSignal = "SIGINT" | "SIGTERM"

/** A stand-in for the process a command runs in: its output is kept, and its signals arrive when the test sends them. */
export interface FakeProcess {
  io: CliIo
  /** Everything written to stdout so far. */
  stdout(): string
  /** Everything written to stderr so far. */
  stderr(): string
  /** Resolves once the code under test listens for both stop signals, which it does when its core is serving. */
  listening: Promise<void>
  /** Delivers a signal to the listener waiting for it; like the real thing, a listener hears one signal only. */
  signal(name: StopSignal): void
}

export function fakeProcess(options: { homedir: string; env?: Record<string, string | undefined> }): FakeProcess {
  const stdout: string[] = []
  const stderr: string[] = []
  const listeners = new Map<StopSignal, () => void>()
  let markListening = (): void => {}
  const listening = new Promise<void>((resolve) => {
    markListening = resolve
  })
  return {
    io: {
      env: options.env ?? {},
      homedir: options.homedir,
      stdout: { write: (text) => stdout.push(text) },
      stderr: { write: (text) => stderr.push(text) },
      once(signal, listener) {
        listeners.set(signal, listener)
        if (listeners.size === 2) markListening()
      }
    },
    stdout: () => stdout.join(""),
    stderr: () => stderr.join(""),
    listening,
    signal(name) {
      const listener = listeners.get(name)
      listeners.delete(name)
      listener?.()
    }
  }
}
