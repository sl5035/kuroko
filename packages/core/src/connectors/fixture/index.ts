import { createHash } from "node:crypto"
import path from "node:path"
import { z } from "zod"
import type { Files } from "../../platform/files"
import { type Batch, type Connector, type Cursor, type ItemFailure, sourceEventSchema } from "../contract"

export interface FixtureConnectorOptions {
  /** Confined to the workspace folder: each `<stream>.jsonl` file in it is a stream, and each line of one an event. */
  files: Files
  /** The most lines a batch takes in, events and lines that are not events alike; 50 when omitted. */
  batchSize?: number
  /** The streams an account chose to read, by name; every stream the folder holds when omitted. */
  containers?: readonly string[]
}

/** The fixture source's own options: the workspace folder, and the batch size if not the default. */
export const fixtureOptionsSchema = z.strictObject({
  path: z.string().refine((folder) => path.isAbsolute(folder)),
  batchSize: z.int().positive().optional()
})

const SOURCE = "fixture"
const EXTENSION = ".jsonl"
const DEFAULT_BATCH_SIZE = 50
// A folder answers at once, so only this wait keeps a workspace that is polled from being read without a pause.
const POLL_SECONDS = 60

/**
 * How many lines of a stream's file the runs before this one consumed, and the hash of those lines: a file that was
 * rewritten since no longer begins with them, and is then read from its start.
 */
const cursorSchema = z.strictObject({ line: z.int().nonnegative(), hash: z.string() })

// What a line that is not an event still says of its object: each member counts only if it is text and not empty.
const nameSchema = z.string().min(1).optional().catch(undefined)
const identitySchema = z.object({ source: nameSchema, kind: nameSchema, objectId: nameSchema })

/**
 * Reads a workspace folder as a source, so that made-up workspaces enter through the same ingest path as real ones.
 * A line that is not an event is reported as a failure and passed over; an event later than the window ends the run.
 */
export function createFixtureConnector({ files, batchSize = DEFAULT_BATCH_SIZE, containers }: FixtureConnectorOptions): Connector {
  return {
    source: SOURCE,
    capabilities: { incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: POLL_SECONDS },
    // A folder takes no credential, so nothing can be wrong with one and there is nobody it acts as.
    async check() {
      const streams = await streamsOf(files)
      return {
        problem: null,
        identity: null,
        missing: [],
        containers: streams.map((stream) => ({ id: stream, name: stream, visibility: "public" })),
        expiresAt: null
      }
    },
    async streams() {
      const held = await streamsOf(files)
      return containers === undefined ? held : held.filter((stream) => containers.includes(stream))
    },
    async *sync(stream, cursor, window) {
      const consumed = consumedLines(cursor)
      const lines = (await files.readText(`${stream}${EXTENSION}`)).split("\n")
      // Appending is safe to repeat, so a file that no longer begins with the lines the cursor covers is read again from its start.
      const start = consumed.line <= lines.length && hashOf(lines.slice(0, consumed.line)) === consumed.hash ? consumed.line : 0
      // A file that ends with a line break holds no line after it.
      const total = lines.at(-1) === "" ? lines.length - 1 : lines.length
      const read = createHash("sha256")
      let batch: Batch = { events: [], cursor: consumed, failures: [] }
      for (const [index, line] of lines.entries()) {
        read.update(index === 0 ? line : `\n${line}`)
        if (index < start || line.trim() === "") continue
        const value = parseJson(line)
        const parsed = sourceEventSchema.safeParse(value)
        // The cursor stays before the first event past the window, so a later run starts with it.
        if (parsed.success && parsed.data.occurredAt > window.end) break
        // A last line with no line break yet may still be being written: unless it is an event already, a later run reads it.
        if (!parsed.success && index === lines.length - 1) break
        if (parsed.success) batch.events.push(parsed.data)
        else batch.failures.push(invalidEvent(value, index + 1))
        batch.cursor = { line: index + 1, hash: read.copy().digest("hex") }
        // A line that is not an event fills a batch as an event does: a long run of them must not be stored in one go.
        if (batch.events.length + batch.failures.length === batchSize) {
          // A batch its size closes says how far through the file it got: a short one ends the read.
          yield { ...batch, progress: { done: index + 1, total } }
          batch = { events: [], cursor: batch.cursor, failures: [] }
        }
      }
      if (batch.events.length > 0 || batch.failures.length > 0) yield batch
    }
  }
}

/** Every stream a workspace folder holds, by its name and in the order of the names. */
async function streamsOf(files: Files): Promise<string[]> {
  const names = await files.list(".")
  // A hidden file, such as the lock an editor keeps beside a file it has open, is no part of a workspace.
  return names
    .filter((name) => name.length > EXTENSION.length && name.endsWith(EXTENSION) && !name.startsWith("."))
    .map((name) => name.slice(0, -EXTENSION.length))
    .sort()
}

/**
 * What a cursor holds: no lines for a stream never read, and none for a cursor this connector did not write, which
 * counts as no cursor. Reading a file again from its start is safe: the log takes each event once.
 */
function consumedLines(cursor: Cursor | null): z.output<typeof cursorSchema> {
  return cursorSchema.safeParse(cursor).data ?? { line: 0, hash: hashOf([]) }
}

/** The hash of some lines as their file holds them, each joined to the next by a line break. */
function hashOf(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex")
}

/** The line as JSON, or undefined, which no JSON text gives, for a line that is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the line, so it is dropped: the line is reported as a failure, by its number.
    return undefined
  }
}

/** The failure for a line that is not an event, named by what the line says of its object, or else by its line number. */
function invalidEvent(value: unknown, lineNumber: number): ItemFailure {
  const named = identitySchema.safeParse(value).data
  return {
    source: named?.source ?? SOURCE,
    kind: named?.kind ?? "unknown",
    objectId: named?.objectId ?? String(lineNumber),
    reason: "invalid_event"
  }
}
