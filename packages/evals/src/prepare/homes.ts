import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { Clock } from "@kuroko/core/clock"
import { z } from "zod"

/** Where the prepared home of a workspace is kept, and what is kept beside it. */
export interface HomeFiles {
  /** The core's data folder. */
  home: string
  /** Every call the core made to a model provider while it was prepared, one JSON line each, with the model and the raw reply. */
  cassette: string
  /** What the preparation came to, written once it was done: a home without it is half-prepared. */
  prepared: string
}

/** What a home's preparation came to, kept beside it once it was done. */
export const PREPARED_SCHEMA = z.strictObject({
  workspace: z.string(),
  /** A hash of the files the workspace was loaded from: a home prepared from other files is not that workspace's. */
  workspaceHash: z.string(),
  chunks: z.int().nonnegative(),
  /** The chunks the core read for search: those it stored a reading of, and those the model gave no reply it could use. */
  read: z.int().nonnegative(),
  unanswered: z.int().nonnegative(),
  /** The sentences those readings listed, each with a vector. */
  notes: z.int().nonnegative(),
  seconds: z.number().nonnegative(),
  /** Every model call of the preparation, by the core's meter; null when none of them has a price. */
  costUsd: z.number().nonnegative().nullable(),
  /** The models the cassette's calls name, in the order each was first called. */
  models: z.array(z.string()),
  /** The commit the code was at; null where no checkout says. */
  commit: z.string().nullable()
})

export type Prepared = z.infer<typeof PREPARED_SCHEMA>

// A core's today, and the bounds of the days its searches name, are read in one zone on every Mac: a run asks the same anywhere.
const CALENDAR_ZONE = "UTC"

/** The clock, whose calendar is read in UTC whatever the Mac's zone. */
export function inCalendarZone(clock: Clock): Clock {
  return {
    now: () => clock.now(),
    monotonic: () => clock.monotonic(),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    sleep: (ms, signal) => clock.sleep(ms, signal),
    turn: () => clock.turn(),
    timeZone: () => CALENDAR_ZONE
  }
}

// A workspace's own files: what is loaded, and its days. Its questions take no part in what a core holds.
const LOADED_FILE = /\.jsonl$|^workspace\.json$/

/**
 * The files of a workspace's prepared home, in the folder of homes: `<homes>/<workspace>/home`, and its cassette and record beside it.
 * The names are short because a core's socket lies inside its home, and macOS holds a socket's path in 103 bytes.
 */
export function homeFiles(homes: string, workspace: string): HomeFiles {
  const dir = path.join(path.resolve(homes), workspace)
  return { home: path.join(dir, "home"), cassette: path.join(dir, "cassette.jsonl"), prepared: path.join(dir, "prepared.json") }
}

/** Raised for a record of a home's preparation that this code does not read, as one an earlier prepare wrote. */
export class PreparedRecordError extends Error {}

// The records an earlier prepare kept beside its homes `on` and `off`, in the workspace's folder.
const OLDER_RECORDS = ["on.prepared.json", "off.prepared.json"]

/**
 * What the preparation of a home came to, or undefined while it has not been done. Throws for a record this code does not write, as
 * one from before the core read its chunks for search, and for a workspace's folder that holds only homes of an older layout.
 */
export function readPrepared(files: HomeFiles): Prepared | undefined {
  if (!fs.existsSync(files.prepared)) {
    const dir = path.dirname(files.prepared)
    const older = OLDER_RECORDS.find((name) => fs.existsSync(path.join(dir, name)))
    if (older === undefined) return undefined
    throw new PreparedRecordError(
      `${dir} holds homes of an older layout (${older}), which nothing reads now: remove them, or give prepare --again to prepare a home beside them`
    )
  }
  const kept = PREPARED_SCHEMA.safeParse(JSON.parse(fs.readFileSync(files.prepared, "utf8")))
  if (!kept.success) throw new PreparedRecordError(`${files.prepared} is not what prepare writes now: prepare the home again with --again`)
  return kept.data
}

/** A hash of the files a workspace folder loads, by name and content, in the order of their names. */
export function workspaceHash(dir: string): string {
  const hash = createHash("sha256")
  for (const name of fs
    .readdirSync(dir)
    .filter((file) => LOADED_FILE.test(file))
    .sort()) {
    hash.update(`${name}\n`)
    hash.update(fs.readFileSync(path.join(dir, name)))
  }
  return hash.digest("hex")
}
