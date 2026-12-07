import type { CheckResult, Connector } from "../../connectors/contract"
import { failureCode, isoTime } from "../../ingest/encoding"
import { KurokoError } from "../../platform/errors"
import { connectorSuite, type RecordedObject, type RecordedSource } from "../connectorSuite"
import { recordedSourceFileSchema } from "../recordedSource"
import type { TestPlatform } from "../testPlatform"
import { feedLists, newestOf, readWhole, type Seen, titleOf } from "./lists"
import { type AskedSource, openSession, type RecorderSeams, type Session, type TapeSections } from "./session"
import { RecordingStoppedError, type Tape } from "./tape"
import { fileExchange, writeRecording } from "./write"

/** What one pass of a recording is made with. */
export interface RecordingRequest extends AskedSource {
  /** The moment inside the scenario, between its two groups of changes. */
  during: string
  /** The made-up texts the scenario planted. */
  planted: string[]
  /** The folder the file is written under, in place of the repository's recordings. */
  root?: string
}

// The suite is shown a connector that can only be read: what a source lists and answers by id is judged once the removals are made.
const FEED: TapeSections = { sync: "exchanges", check: "credential" }

/**
 * Makes the first pass of a recording: has the shared suite read the source, proposes the lists of what its feed shows and
 * writes the source's file; resolves to whether every check of the suite passed on the source as it answered.
 */
export async function record(request: RecordingRequest, seams: RecorderSeams): Promise<boolean> {
  const session = openSession(request, seams)
  const tape = session.tape()
  const { during } = request
  const at = isoTime(seams.clock.now())
  if (during >= at) throw new RecordingStoppedError(`the moment inside the scenario, ${during}, has not come yet`)
  // Nothing calls a read of the pass's own off.
  const uncalled = new AbortController().signal
  const connector = session.connector(tape, session.standingAt(at), FEED)
  const credential = await credentialOf(connector, request.config.containers, uncalled)
  const seen = await readWhole(connector, at, uncalled)
  const madeUp = madeUpLines(tape, request, seams)

  const { holds, edited, deleted, missing } = feedLists(seen)
  seams.say(`first pass at ${at}: the feed holds ${holds.length} versions of ${newestOf(seen).length} objects`)
  for (const line of [...objectLines(seen, { edited, deleted, "out of sight": missing }), ...madeUp]) seams.say(line)
  // A list that would be empty is left out, so that the suite registers no check for it.
  const lists = {
    holds,
    ...(edited.length === 0 ? {} : { edited }),
    ...(deleted.length === 0 ? {} : { deleted }),
    ...(missing.length === 0 ? {} : { missing })
  }
  // A made-up text that stands for one of the account's is planted too: the suite then looks for it in every log record.
  const planted = [...request.planted, ...request.replacements.map(({ to }) => to)]
  const failed = await judged(session, tape, { at, during, ...lists, credential, planted }, request.reads, seams)

  // In the order a file written by hand has its members, so that the two read alike.
  const target = writeRecording(
    {
      source: connector.source,
      origin: { how: "recorded", on: at.slice(0, 10) },
      config: recordedSourceFileSchema.shape.config.parse(request.config),
      at,
      during,
      exchanges: tape.of("exchanges").map(fileExchange),
      ...lists,
      credential: { exchanges: tape.of("credential").map(fileExchange), ...credential },
      planted
    },
    request.root
  )
  seams.say(`asked the source ${tape.asked} times, and wrote ${target}`)
  return failed === 0
}

/**
 * Who the source says the credential acts as, and the ids of what it offers. A recording stops at a credential the check finds
 * a problem with, and at one that does not offer a container the recording names.
 */
async function credentialOf(
  connector: Connector,
  named: readonly string[],
  signal: AbortSignal
): Promise<{ identity: CheckResult["identity"]; containers: string[] }> {
  const checked = await connector.check(signal)
  if (checked.problem !== null) throw new RecordingStoppedError(`the source says of the credential: ${checked.problem}`)
  const containers = checked.containers.map(({ id }) => id)
  const unoffered = named.filter((id) => !containers.includes(id))
  if (unoffered.length > 0) throw new RecordingStoppedError(`the credential does not offer ${unoffered.length} of the containers named`)
  return { identity: checked.identity, containers }
}

/**
 * The line of each made-up text, with how many of the responses so far hold it. A recording stops at a planted text that none
 * holds, and at a made-up text that none holds, once its line is said: up to there, nothing an object holds was said.
 */
function madeUpLines(tape: Tape, { planted, replacements }: RecordingRequest, seams: RecorderSeams): string[] {
  const said = [...tape.of("exchanges"), ...tape.of("credential")].map(({ response }) => response.body ?? "")
  const unsaid = planted.filter((text) => !said.some((body) => body.includes(text)))
  if (unsaid.length > 0) throw new RecordingStoppedError(`${unsaid.length} of the planted texts are in nothing the source said`)
  const madeUp = replacements.map(({ to }) => {
    const responses = said.filter((body) => body.includes(to)).length
    return { responses, line: `  ${JSON.stringify(to)} stands for a text of the account in ${responses} responses` }
  })
  // A text to replace that the source never said was mistyped, or is not this account's: the account's own would be written as it is.
  const unmet = madeUp.filter(({ responses }) => responses === 0)
  for (const { line } of unmet) seams.say(line)
  if (unmet.length > 0) {
    const never = `${unmet.length} of the texts to replace are in nothing the source said`
    throw new RecordingStoppedError(`${never}: correct the text, or leave that --replace out`)
  }
  return madeUp.map(({ line }) => line)
}

/**
 * Has the shared suite read the source through the tape, and says each check that failed, then how many passed: resolves to how
 * many failed, and rejects with what stopped the recording where something did.
 */
async function judged(session: Session, tape: Tape, recorded: RecordedSource, reads: string[], seams: RecorderSeams): Promise<number> {
  const checks: { name: string; run(): Promise<void> }[] = []
  const build = (platform: TestPlatform): Connector => session.connector(tape, platform, FEED)
  connectorSuite((name, run) => checks.push({ name, run }), { build, hosts: [...session.hosts], reads, recorded })
  let failed = 0
  for (const { name, run } of checks) {
    const problem = await run().then(() => undefined, wordsOf)
    // Whatever a check made of it, a recording that had to stop is void.
    if (tape.stopped !== undefined) throw tape.stopped
    if (problem === undefined) continue
    failed += 1
    seams.say(`failed: ${name}\n  ${problem}`)
  }
  seams.say(`the shared suite: ${checks.length - failed} of ${checks.length} checks pass on the source as it answers`)
  return failed
}

/** What a check that failed is said with: the error's own words where Kuroko wrote them, as the log tells one, else its code alone. */
function wordsOf(err: unknown): string {
  // An error of another make can quote what the source said: a parser's message holds the text it could not read.
  return err instanceof KurokoError || (err instanceof Error && err.name === "RpcError") ? err.message : `ended as ${failureCode(err)}`
}

/**
 * A line for each object the events show: its kind and id, how many versions it has, the names of the lists it is in, and a few words
 * of what it holds, for whoever staged the account to check the proposed lists by. The lines are content: they are said, never logged.
 */
export function objectLines(seen: readonly Seen[], lists: Record<string, readonly RecordedObject[]>): string[] {
  // An object is said in the words of the newest version it is live in: a removal has none of its own.
  const lastLive = newestOf(seen.filter(({ event }) => event.op === "upsert"))
  return newestOf(seen).map(({ event }) => {
    const sameObject = ({ source, objectId }: RecordedObject): boolean => source === event.source && objectId === event.objectId
    const versions = new Set(seen.filter((one) => sameObject(one.event)).map((one) => one.event.sourceVersion)).size
    const marks = Object.entries(lists).flatMap(([mark, objects]) => (objects.some(sameObject) ? [mark] : []))
    const facts = [`${event.kind} ${event.objectId}`, `${versions} ${versions === 1 ? "version" : "versions"}`, ...marks]
    const live = lastLive.find((one) => sameObject(one.event))
    // Written as JSON, so that a line break or a quote among the words leaves the line a line.
    return `  ${facts.join(", ")}: ${JSON.stringify(live === undefined ? "" : titleOf(live.event))}`
  })
}
