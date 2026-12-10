import fs from "node:fs"
import path from "node:path"
import type { SettingsStore } from "./settings"

export type LogLevel = "debug" | "info" | "warn" | "error"

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && Object.hasOwn(LEVELS, value)
}

const MAX_BYTES = 5 * 1024 * 1024
const KEEP_ROTATIONS = 3

/**
 * Line-oriented log file, so a failed session can be diagnosed after the fact.
 * Writes are synchronous and appended: a crash keeps everything up to it.
 * Secrets are redacted before anything is written.
 */
export class Logger {
  private stream: fs.WriteStream | null = null
  private bytes = 0
  private readonly minLevel: number

  constructor(
    readonly file: string,
    level: LogLevel = "info",
    private readonly mirrorToConsole = true
  ) {
    this.minLevel = LEVELS[level]
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      this.rotateIfNeeded()
      this.stream = fs.createWriteStream(file, { flags: "a", mode: 0o600 })
    } catch (err) {
      console.error("[logger] cannot open log file:", err)
    }
  }

  debug(scope: string, message: string, data?: unknown): void {
    this.write("debug", scope, message, data)
  }
  info(scope: string, message: string, data?: unknown): void {
    this.write("info", scope, message, data)
  }
  warn(scope: string, message: string, data?: unknown): void {
    this.write("warn", scope, message, data)
  }
  error(scope: string, message: string, data?: unknown): void {
    this.write("error", scope, message, data)
  }

  private write(level: LogLevel, scope: string, message: string, data?: unknown): void {
    if (LEVELS[level] < this.minLevel) return
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${data === undefined ? "" : ` ${format(data)}`}`
    // One call is one line: a break in a window's text would begin a line that reads as the shell's own. Escaped after
    // redact, which reads a token past a break.
    const safe = `${redact(line).replaceAll("\r", "\\r").replaceAll("\n", "\\n")}\n`
    if (this.mirrorToConsole) process.stdout.write(safe)
    try {
      this.stream?.write(safe)
      this.bytes += safe.length
      if (this.bytes > MAX_BYTES) this.reopen()
    } catch {
      /* never let logging break the app */
    }
  }

  private reopen(): void {
    this.stream?.end()
    this.stream = null
    this.bytes = 0
    this.rotateIfNeeded(true)
    try {
      this.stream = fs.createWriteStream(this.file, { flags: "a", mode: 0o600 })
    } catch {
      /* keep running without a log file */
    }
  }

  private rotateIfNeeded(force = false): void {
    try {
      const size = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0
      if (!force && size < MAX_BYTES) {
        this.bytes = size
        return
      }
      for (let i = KEEP_ROTATIONS - 1; i >= 1; i--) {
        const from = `${this.file}.${i}`
        if (fs.existsSync(from)) fs.renameSync(from, `${this.file}.${i + 1}`)
      }
      if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.1`)
      this.bytes = 0
    } catch {
      /* rotation is best effort */
    }
  }
}

/** Everything already written with console.* lands in the log file too. */
export function captureConsole(logger: Logger, target: Pick<Console, "log" | "info" | "warn" | "error">): void {
  const scopeOf = (args: unknown[]): { scope: string; message: string } => {
    const first = typeof args[0] === "string" ? args[0] : ""
    const match = first.match(/^\[([a-z-]+)\]\s*(.*)$/i)
    const rest = args.slice(1).map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === "string" ? a : safeJson(a)))
    if (match) return { scope: match[1], message: [match[2], ...rest].filter(Boolean).join(" ") }
    return { scope: "main", message: [first || safeJson(args[0]), ...rest].filter(Boolean).join(" ") }
  }
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = target[level].bind(target)
    target[level] = (...args: unknown[]) => {
      const { scope, message } = scopeOf(args)
      // A scope of its own: one read from the text itself could pass for a scope of the shell's own code.
      logger[level === "log" ? "info" : level](`console:${scope}`, message)
      original(...args)
    }
  }
}

/** Logs each change of settings, with whether a microphone was chosen. */
export function logSettingsChanges(logger: Logger, settings: Pick<SettingsStore, "onChange">): void {
  // Whether a microphone was chosen, never which: a device's id marks this Mac wherever the log goes.
  settings.onChange((s) =>
    logger.info("settings", "changed", {
      source: s.audioSource,
      microphone: s.audioDeviceId === "" ? "default" : "chosen",
      stealth: s.stealth
    })
  )
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function format(data: unknown): string {
  if (data instanceof Error) return `${data.name}: ${data.message}`
  if (typeof data === "string") return data
  try {
    return JSON.stringify(data)
  } catch {
    return String(data)
  }
}

/** What may be logged of an error: its code when it has one, else its name. Its message could quote anything. */
export function errorLabel(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") return err.code
  return err instanceof Error ? err.name : typeof err
}

/** Keys and tokens must never reach the log file. */
export function redact(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1…")
    .replace(/\b(Bearer\s+[A-Za-z0-9_-]{6})[A-Za-z0-9_.-]+/gi, "$1…")
    .replace(/\b(Token\s+[A-Za-z0-9]{6})[A-Za-z0-9]+/gi, "$1…")
}
