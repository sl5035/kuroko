import fs from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { withCore, type StartCoreOptions } from "@kuroko/core"
import { secretsFromEnv } from "@kuroko/core/bench"
import type { Clock } from "@kuroko/core/clock"
import { tempHome } from "@kuroko/core/testing"
import type { Client } from "@kuroko/protocol"
import { z } from "zod"
import { EMBED_POLL_MS } from "../answers/command"
import { KEY_NAME } from "../answers/models"
import type { EvalHost } from "../cli"
import { costOf, MOST_STILL_POLLS, readingsIn } from "../prepare/command"

export const RECORD_NOTES = "record-notes"

/** Where the recording of the small workspace's readings for search is kept: fixtures/recordings/notes/small.jsonl. */
export const NOTES_RECORDING = path.resolve(import.meta.dirname, "../../../../fixtures/recordings/notes/small.jsonl")

export interface RecordNotesOptions {
  limitUsd: number
}

export interface RecordNotesSeams {
  workspaceDir: string
  recordingFile: string
  /** What a test starts the command's core with in place of the real seams and adapters; the clock is the platform's. */
  core?: Pick<StartCoreOptions, "platform" | "adapters">
  clock: Clock
  /** Waits while the core reads; a test moves its own clock here. */
  pause?: (ms: number) => Promise<void>
}

/** Why a run kept nothing, or what it read. */
type Reading = { kept: false; why: string } | { kept: true; spent: number }

const CLIENT_NAME = "evals"
const NO_KEY = "no key to read the notes with: set OPENAI_API_KEY"
const RECORDED_SCHEMA = z.looseObject({ kind: z.string(), failure: z.unknown().optional() })
const EXIT_KEPT = 0
const EXIT_NOT_KEPT = 1

/** Reads the arguments of `record-notes`, or returns undefined when they cannot be understood. */
export function parseRecordNotesArgs(args: string[]): RecordNotesOptions | undefined {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({ args, options: { "limit-usd": { type: "string" } }, strict: true, allowPositionals: false }).values
  } catch (err) {
    if (err instanceof Error && "code" in err && typeof err.code === "string" && err.code.startsWith("ERR_PARSE_ARGS_")) return undefined
    throw err
  }
  const limit = values["limit-usd"]
  return typeof limit === "string" && /^\d+(\.\d+)?$/.test(limit) ? { limitUsd: Number(limit) } : undefined
}

/**
 * Loads the small workspace into a core of its own that reads it for search with OpenAI's model and the key the environment holds,
 * waits until every chunk it reads has its reading, and keeps every call to the model with its raw reply as the recording. Keeps
 * nothing when a call failed, nothing was read, the reading stopped moving, or the calls cost more than the limit. Resolves to 0 if
 * kept, 1 if not.
 */
export async function recordNotes(options: RecordNotesOptions, host: EvalHost, seams: RecordNotesSeams): Promise<number> {
  const key = secretsFromEnv(host.env)[KEY_NAME]
  if (key === undefined) {
    host.stderr.write(`${NO_KEY}\n`)
    return EXIT_NOT_KEPT
  }
  const recorded: string[] = []
  const temp = tempHome()
  try {
    // No vector extension: the core embeds nothing, so every call it makes is a reading.
    const own = {
      home: temp.home,
      client: CLIENT_NAME,
      devMethods: true,
      vecExtensionPath: null,
      readLoadedWorkspaces: true,
      cassette: { record: (line: string) => void recorded.push(line) },
      ...seams.core
    }
    const reading = await withCore(own, async (client): Promise<Reading> => {
      await client.call("secrets.set", { name: KEY_NAME, value: key })
      const { heldBack } = await client.call("dev.seed", { path: seams.workspaceDir })
      if (heldBack > 0) return { kept: false, why: `${heldBack} events are dated after now and were not loaded` }
      return untilRead(client, options, recorded, seams.pause ?? ((ms) => seams.clock.sleep(ms)))
    })
    const { read, unanswered, notes } = readingsIn(temp.home, seams.clock)
    host.stdout.write(`${read} chunks read, ${unanswered} unanswered, ${notes} notes, in ${recorded.length} calls\n`)
    if (!reading.kept || read + unanswered === 0) {
      host.stderr.write(`nothing was kept: ${reading.kept ? "no chunk was read" : reading.why}\n`)
      return EXIT_NOT_KEPT
    }
    fs.mkdirSync(path.dirname(seams.recordingFile), { recursive: true })
    fs.writeFileSync(seams.recordingFile, recorded.map((line) => `${line}\n`).join(""))
    host.stdout.write(`the calls cost $${reading.spent.toFixed(4)}\nwrote ${seams.recordingFile}\n`)
    return EXIT_KEPT
  } finally {
    temp.remove()
  }
}

/** Waits until no chunk waits to be read; stops at a failed call, at the limit, or once the reading has not moved for a while. */
async function untilRead(
  client: Client,
  { limitUsd }: RecordNotesOptions,
  recorded: readonly string[],
  pause: (ms: number) => Promise<void>
): Promise<Reading> {
  let last = ""
  let still = 0
  for (;;) {
    const spent = (await costOf(client)) ?? 0
    if (spent > limitUsd) return { kept: false, why: `the calls cost more than the limit of $${limitUsd}` }
    if (recorded.some((line) => RECORDED_SCHEMA.parse(JSON.parse(line)).failure !== undefined))
      return { kept: false, why: "a call failed, and a replay would answer it otherwise than it ran" }
    const { notes } = await client.call("health", {})
    if (notes.waiting === 0) return { kept: true, spent }
    const now = `${notes.read} ${notes.waiting}`
    still = now === last ? still + 1 : 0
    last = now
    if (still === MOST_STILL_POLLS) return { kept: false, why: `the reading did not move within ${MOST_STILL_POLLS} looks at the core` }
    await pause(EMBED_POLL_MS)
  }
}
