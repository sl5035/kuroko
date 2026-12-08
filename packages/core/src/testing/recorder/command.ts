import { parseArgs } from "node:util"
import { isSourceName, SECRET_VALUE_SCHEMA, SOURCE_SECRET_SLOTS } from "@kuroko/protocol"
import { z } from "zod"
import { connectCore, homePaths } from "../../client/index"
import { isoTimeSchema } from "../../connectors/contract"
import { type ConnectorRegistry, CONNECTORS } from "../../connectors/registry"
import { isoTime } from "../../ingest/encoding"
import type { Clock } from "../../platform/clock"
import { errorCode, KurokoError } from "../../platform/errors"
import { errorFields } from "../../platform/logger"
import { SHORTEST_SAMPLE } from "../memoryLogger"
import type { Replacement } from "./normalize"
import { probe } from "./probe"
import { record, type RecordingRequest } from "./record"
import type { AskedSource } from "./session"
import { RecordingStoppedError } from "./tape"

/** What the recorder's commands need of the process they run in; Node's `process` is one. */
export interface RecorderHost {
  env: Record<string, string | undefined>
  stdout: { write(text: string): unknown }
  stderr: { write(text: string): unknown }
}

export interface RecorderCommandSeams {
  /** The real clock in a process, and a test's own in a test. */
  clock: Clock
  /** What builds each source's connector, in place of the registry of the real ones. */
  registry?: ConnectorRegistry
}

/** The commands the recorder answers to. */
export const RECORDER_COMMANDS = ["record", "probe"] as const

/** How the two commands are used, for the command line that offers them. */
export const RECORDER_USAGE = `  record <source> --container <id> --during <instant> --planted <text> [options]
                     ask a throwaway account of a source as the shared connector suite asks it, and write what it said to
                     fixtures/recordings/<source>/recorded.json with its shape beside it; run it once when the scenario's
                     two groups of changes are made, and again with --after-removals when its removals are
  probe <source> [--container <id>] [--during <instant>] [options]
                     ask the account and print counts, statuses and the headers that tell of a limit; nothing is written
      --container, --planted, --header, --reads and --replace <text>=<made-up> may each be given more than once;
      --since <instant>, --options <json>, --out <folder> and --home <folder> once. The account's secret is read from
      KUROKO_RECORD_ and the source's and the slot's names in capitals, as KUROKO_RECORD_GITHUB_TOKEN. With --home, the
      source is asked at the address on this Mac that the setting sources.endpoints of the core serving that folder gives
      it, and never at its own`

const CLIENT_NAME = "kuroko-recorder"
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const TEXT = { type: "string" } as const
const MANY = { ...TEXT, multiple: true } as const
const SWITCH = { type: "boolean" } as const
const FLAGS = {
  container: MANY,
  planted: MANY,
  header: MANY,
  reads: MANY,
  replace: MANY,
  during: TEXT,
  since: TEXT,
  options: TEXT,
  out: TEXT,
  home: TEXT,
  "after-removals": SWITCH
} as const
const UNREADABLE = "the options cannot be read"
const REPLACE_WHAT = "--replace takes <text>=<made-up>, in plain characters with no quote, the made-up text of four or more"
const OPTIONS_SCHEMA = z.record(z.string(), z.json())
// A text of the account, an equals sign and the made-up text: each of printable ASCII with neither a quote nor a backslash, which
// a JSON body holds as it was typed. The first holds no equals sign, so a pair is split at its first one.
const WRITTEN_AS = /^([\x20\x21\x23-\x3c\x3e-\x5b\x5d-\x7e]{1,200})=([\x20\x21\x23-\x5b\x5d-\x7e]{1,200})$/

/** Thrown for a command line that is not understood. Its message says what to give, and repeats nothing that was typed. */
class RecorderUsageError extends KurokoError {}

/**
 * The environment variable a secret of a source's slot is read from: `KUROKO_RECORD_GITHUB_TOKEN` for `github` and `token`,
 * `KUROKO_RECORD_LINEAR_API_KEY` for `linear` and `apiKey`. It names the source, so that one source's secret is never sent to another.
 */
export function secretVariable(source: string, slot: string): string {
  return `KUROKO_RECORD_${source.replace(/[^A-Za-z0-9]/g, "_")}_${slot.replace(/[A-Z]/g, (letter) => `_${letter}`)}`.toUpperCase()
}

/**
 * Runs `record` or `probe` and resolves to the exit status: 0 when the source was asked and every check or read ended well,
 * 1 when something failed, and 2 when the command was not understood.
 */
export async function runRecorder(argv: string[], host: RecorderHost, seams: RecorderCommandSeams): Promise<number> {
  try {
    const [first, ...rest] = argv
    const command = RECORDER_COMMANDS.find((known) => known === first)
    if (command === undefined) throw new RecorderUsageError("name record or probe")
    const { values, positionals } = flagsOf(rest)
    // A probe plants nothing and makes no pass: the two flags of a recording alone are none of its own.
    if (command === "probe" && (values.planted !== undefined || values["after-removals"] !== undefined)) {
      throw new RecorderUsageError(UNREADABLE)
    }
    const [source, ...surplus] = positionals
    if (source === undefined || surplus.length > 0) throw new RecorderUsageError("name one source")
    // What the command line itself can get wrong is found first, then the secret is read, and only then is anybody asked.
    const config = {
      containers: values.container ?? [],
      since: values.since === undefined ? null : instantOf(values.since, "--since"),
      options: values.options === undefined ? {} : optionsOf(values.options)
    }
    const replacements = (values.replace ?? []).map(replacementOf)
    const during = values.during === undefined ? undefined : instantOf(values.during, "--during")
    const pass = command === "record" ? passOf(values, during) : undefined
    const asked: AskedSource = {
      source,
      registry: seams.registry ?? CONNECTORS,
      config,
      replacements,
      headers: values.header ?? [],
      reads: values.reads ?? [],
      secrets: secretsOf(source, host.env),
      endpoint: values.home === undefined ? null : await endpointOf(values.home, source)
    }
    const means = { clock: seams.clock, say: (line: string): void => void host.stdout.write(`${line}\n`) }
    const well =
      pass === undefined
        ? await probe({ ...asked, during, root: values.out }, means)
        : await record({ ...asked, ...pass, root: values.out }, means)
    return well ? EXIT_OK : EXIT_FAILED
  } catch (err) {
    const { message, code } = errorFields(err)
    // Only what Kuroko wrote is repeated, as in the log: an error of another make can quote what the source said.
    host.stderr.write(`kuroko recorder: ${message ?? `it failed (${code ?? "error"})`}\n`)
    return err instanceof RecorderUsageError ? EXIT_USAGE : EXIT_FAILED
  }
}

/** The flags and the arguments of a command line; one the parser refuses is refused in words of the recorder's own. */
function flagsOf(args: string[]) {
  try {
    return parseArgs({ args, options: FLAGS, strict: true, allowPositionals: true })
  } catch (err) {
    // The parser's own words repeat what was typed.
    if (!String(errorCode(err)).startsWith("ERR_PARSE_ARGS_")) throw err
    throw new RecorderUsageError(UNREADABLE)
  }
}

/** The moment a flag gives, written as every time is; a text that is no moment is refused under the flag's name. */
function instantOf(text: string, flag: string): string {
  const read = Date.parse(text)
  // A day its month lacks is read as a day of the month after: only a time that reads back as it was written is taken.
  if (!isoTimeSchema.safeParse(text).success || Number.isNaN(read) || isoTime(read) !== text) {
    throw new RecorderUsageError(`${flag} cannot be read`)
  }
  return text
}

/** The JSON object `--options` gives; a text that is none is refused. */
function optionsOf(text: string): z.output<typeof OPTIONS_SCHEMA> {
  try {
    return OPTIONS_SCHEMA.parse(JSON.parse(text))
  } catch {
    // The parser's message quotes what was typed: that the flag cannot be read is all that is said.
    throw new RecorderUsageError("--options cannot be read")
  }
}

/** The pair `--replace` gives: a text of the account, and the made-up text written in its place. A text that is no such pair is refused. */
function replacementOf(pair: string): Replacement {
  const [, from, to] = WRITTEN_AS.exec(pair) ?? []
  // A made-up text is planted, and the suite looks for no planted text in a log that is shorter than this.
  if (from === undefined || to === undefined || to.length < SHORTEST_SAMPLE) throw new RecorderUsageError(REPLACE_WHAT)
  return { from, to }
}

/** What a recording needs beside what a probe takes: a container, the scenario's moment and its planted texts. */
function passOf(
  values: ReturnType<typeof flagsOf>["values"],
  during: string | undefined
): Pick<RecordingRequest, "during" | "planted" | "afterRemovals"> {
  if ((values.container ?? []).length === 0) throw new RecorderUsageError("record needs --container, the id of a container the probe lists")
  if (during === undefined) throw new RecorderUsageError("record needs --during, the moment between the scenario's two groups of changes")
  const planted = values.planted ?? []
  if (planted.length === 0 || planted.some((text) => text.length < SHORTEST_SAMPLE)) {
    throw new RecorderUsageError("record needs --planted, a made-up text of four characters or more that the scenario put into the account")
  }
  return { during, planted, afterRemovals: values["after-removals"] ?? false }
}

/**
 * The account's secrets, by slot, each from the variable that names its source and its slot: one that is unset, or holds what
 * is no secret's form, is refused. A name that is no source's has no slot, and so no secret to read.
 */
function secretsOf(source: string, env: RecorderHost["env"]): Record<string, string> {
  const slots: readonly string[] = isSourceName(source) ? SOURCE_SECRET_SLOTS[source] : []
  return Object.fromEntries(
    slots.map((slot) => {
      const variable = secretVariable(source, slot)
      // Read as a core reads a key of its environment: with the white space around it dropped.
      const value = SECRET_VALUE_SCHEMA.safeParse(env[variable]?.trim())
      if (!value.success) throw new RecorderUsageError(`set ${variable} to the throwaway account's secret`)
      return [slot, value.data]
    })
  )
}

/**
 * The address on this Mac that the core serving a data folder holds for the source in its setting `sources.endpoints`. It stops
 * where no core serves the folder, and where the setting holds no address: with `--home` the source itself is never asked.
 */
async function endpointOf(home: string, source: string): Promise<string> {
  const leaveOut = "or leave --home out to ask the source itself"
  const client = await connectCore({ socketPath: homePaths(home).socket, client: CLIENT_NAME }).catch((err: unknown) => {
    throw new RecordingStoppedError(`no core serves ${home} (${errorCode(err) ?? "error"}): start one there, ${leaveOut}`)
  })
  try {
    const { settings } = await client.call("settings.get", {})
    // A setting that was forgotten or misspelt is no leave to ask the source: a name that is no source's has none either.
    const address = isSourceName(source) ? settings["sources.endpoints"][source] : undefined
    if (address === undefined) {
      const noAddress = `the core serving ${home} holds no address for the source ${source}`
      throw new RecordingStoppedError(`${noAddress}: set sources.endpoints there, ${leaveOut}`)
    }
    return address
  } finally {
    client.close()
  }
}
