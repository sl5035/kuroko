import fs from "node:fs"
import path from "node:path"
import type { Clock } from "./clock"
import { errorCode, KurokoError } from "./errors"
import type { Secrets } from "./secrets"

export type LogLevel = "debug" | "info" | "warn" | "error"

/** Counts, identifiers and durations only: a log field never carries transcript text, prompts, excerpts or secrets. */
export type LogFields = Record<string, string | number | boolean | null | undefined>

/** Writes one JSON line per call: time, level, scope, event and fields. */
export interface Logger {
  debug(scope: string, event: string, fields?: LogFields): void
  info(scope: string, event: string, fields?: LogFields): void
  warn(scope: string, event: string, fields?: LogFields): void
  error(scope: string, event: string, fields?: LogFields): void
}

export interface FileLoggerOptions {
  path: string
  clock: Clock
  /** Read afresh for every line: whatever these hold is written as the secret's name, never as its value. */
  secrets: Secrets
  /** The least severe level that is written; "info" when omitted. */
  level?: LogLevel
  /** A line that would take the file past this many bytes starts a new file; 5 MiB when omitted. */
  maxBytes?: number
  /** How many rotated files are kept, `path.1` being the newest; 3 when omitted. */
  keep?: number
}

export interface FileLogger extends Logger {
  /** Writes out every line logged so far and closes the file; rejects with LogWriteError if any line was lost. */
  close(): Promise<void>
}

/** Thrown by a file logger's `close` when lines could not be written; its cause is the first failure. */
export class LogWriteError extends KurokoError {}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_KEEP = 3
const FILE_MODE = 0o600
const FOLDER_MODE = 0o700
// A shorter secret would match ordinary text by accident and shred the lines it is cut from; no real key is that short.
const SHORTEST_SECRET = 8

// A match keeps its first group, enough to tell which key it was, and loses the rest.
const KEY_PATTERNS: readonly RegExp[] = [
  // OpenAI and Anthropic keys.
  /\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g,
  // Keys of the service the desktop app was first written for.
  /\b(igpt_v1_[A-Za-z0-9]{4})[A-Za-z0-9]+/g,
  // Authorization header values; a bearer token may be base64, with its own signs and padding.
  /\b(Bearer\s+[A-Za-z0-9_.~+/-]{6})[A-Za-z0-9_.~+/=-]+/gi,
  /\b(Token\s+[A-Za-z0-9]{6})[A-Za-z0-9]+/gi,
  // Google: API keys, OAuth access tokens, refresh tokens and client secrets.
  /\b(AIza[A-Za-z0-9_-]{4})[A-Za-z0-9_-]{16,}/g,
  /\b(ya29\.[A-Za-z0-9_-]{4})[A-Za-z0-9_.-]{16,}/g,
  /\b(1\/\/[A-Za-z0-9_-]{4})[A-Za-z0-9_-]{16,}/g,
  /\b(GOCSPX-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]{16,}/g,
  // Slack: bot, user and the other xox tokens, and app-level tokens.
  /\b(xox[a-z]-[A-Za-z0-9-]{4})[A-Za-z0-9-]{16,}/g,
  /\b(xapp-[A-Za-z0-9-]{4})[A-Za-z0-9-]{16,}/g,
  // GitHub: classic, OAuth, app and fine-grained tokens.
  /\b(gh[pousr]_[A-Za-z0-9]{4})[A-Za-z0-9]{16,}/g,
  /\b(github_pat_[A-Za-z0-9_]{4})[A-Za-z0-9_]{16,}/g,
  // Linear: API keys and OAuth tokens.
  /\b(lin_(?:api|oauth)_[A-Za-z0-9]{4})[A-Za-z0-9]{16,}/g,
  // Notion: integration tokens under the old prefix and the new one.
  /\b(secret_[A-Za-z0-9]{4})[A-Za-z0-9]{16,}/g,
  /\b(ntn_[A-Za-z0-9]{4})[A-Za-z0-9]{16,}/g
]

/**
 * Replaces each value `secrets` holds by its name, then cuts anything shaped like a key or token down to a recognisable stub.
 * The last defence, not a licence to log secrets: a key with no shape of its own is caught only while `secrets` holds it.
 */
export function redact(text: string, secrets?: Secrets): string {
  let redacted = text
  for (const name of secrets?.names() ?? []) {
    const value = secrets?.get(name)
    if (value !== undefined && value.length >= SHORTEST_SECRET) redacted = redacted.replaceAll(value, () => `[${name}]`)
  }
  return KEY_PATTERNS.reduce((cut, pattern) => cut.replace(pattern, "$1…"), redacted)
}

/** What may be logged about an error: its message only when Kuroko wrote it, since a foreign one can quote user content. */
export function errorFields(err: unknown): LogFields {
  if (err instanceof KurokoError || (err instanceof Error && err.name === "RpcError")) return { error: err.name, message: err.message }
  return { error: err instanceof Error ? err.name : typeof err, code: errorCode(err) }
}

/** Appends JSON lines to a file only its owner can read, in the order they were logged, without blocking on each one. */
export function fileLogger(options: FileLoggerOptions): FileLogger {
  const { clock, secrets } = options
  const minimum = LEVEL_ORDER[options.level ?? "info"]
  const writer = lineWriter(options.path, options.maxBytes ?? DEFAULT_MAX_BYTES, options.keep ?? DEFAULT_KEEP)
  const clean = (text: string): string => redact(text, secrets)

  function log(level: LogLevel, scope: string, event: string, fields: LogFields = {}): void {
    if (LEVEL_ORDER[level] < minimum) return
    const record: Record<string, unknown> = { t: new Date(clock.now()).toISOString(), level, scope: clean(scope), event: clean(event) }
    for (const [key, value] of Object.entries(fields)) {
      // A field named like one of the four fixed members is dropped, so those always mean what they say.
      if (!Object.hasOwn(record, key)) record[key] = typeof value === "string" ? clean(value) : value
    }
    writer.write(`${JSON.stringify(record)}\n`)
  }

  return {
    debug: (scope, event, fields) => log("debug", scope, event, fields),
    info: (scope, event, fields) => log("info", scope, event, fields),
    warn: (scope, event, fields) => log("warn", scope, event, fields),
    error: (scope, event, fields) => log("error", scope, event, fields),
    close: writer.close
  }
}

interface LineWriter {
  /** Queues a line; after `close` it is dropped. */
  write(line: string): void
  close(): Promise<void>
}

/** One queue and one writing loop per file: that is what keeps lines in order while the writes themselves are asynchronous. */
function lineWriter(file: string, maxBytes: number, keep: number): LineWriter {
  // Done before the first line, so a path that cannot be written stops start-up instead of losing lines later.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: FOLDER_MODE })
  fs.closeSync(fs.openSync(file, "a", FILE_MODE))
  fs.chmodSync(file, FILE_MODE)

  const queue: string[] = []
  let size = fs.statSync(file).size
  let handle: fs.promises.FileHandle | null = null
  let flushing: Promise<void> | null = null
  let closing: Promise<void> | null = null
  let lost = 0
  let firstFailure: unknown

  async function rotate(): Promise<void> {
    const full = handle
    handle = null
    await full?.close()
    for (let i = keep; i >= 1; i--) await renameIfPresent(i === 1 ? file : `${file}.${i - 1}`, `${file}.${i}`)
    size = 0
  }

  async function append(line: string): Promise<void> {
    const bytes = Buffer.byteLength(line)
    if (size > 0 && size + bytes > maxBytes) await rotate()
    handle ??= await fs.promises.open(file, "a", FILE_MODE)
    await handle.appendFile(line)
    size += bytes
  }

  async function flush(): Promise<void> {
    while (queue.length > 0) {
      for (const line of queue.splice(0)) {
        try {
          await append(line)
        } catch (err) {
          // Logging must never take the core down: the line is counted as lost and close() reports it.
          lost += 1
          firstFailure ??= err
        }
      }
    }
    flushing = null
  }

  async function finish(): Promise<void> {
    await flushing
    await handle?.close()
    handle = null
    if (lost > 0) throw new LogWriteError(`${lost} log lines could not be written to ${file}`, { cause: firstFailure })
  }

  return {
    write(line) {
      if (closing !== null) return
      queue.push(line)
      flushing ??= flush()
    },
    close() {
      closing ??= finish()
      return closing
    }
  }
}

async function renameIfPresent(from: string, to: string): Promise<void> {
  try {
    await fs.promises.rename(from, to)
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err
  }
}
