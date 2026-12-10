import fs from "node:fs"
import type { z } from "zod"
import type { CheckResult, Connector } from "../../connectors/contract"
import { failureCode, isoTime } from "../../ingest/encoding"
import { errorFields } from "../../platform/logger"
import { connectorSuite, type RecordedObject, type RecordedSource } from "../connectorSuite"
import type { RecordedExchange } from "../recordedHttp"
import { recordedSourceFileSchema, recordedSourcePath, type RecordedSourceFile } from "../recordedSource"
import type { TestPlatform } from "../testPlatform"
import { type AskedLists, feedLists, liveByStream, newestOf, readWhole, refOf, type Seen, titleOf, versionOf } from "./lists"
import type { Replacement } from "./normalize"
import { type AskedSource, openSession, type RecorderSeams, type Session, type TapeSections } from "./session"
import { parsed } from "./shape"
import { RecordingStoppedError, type Tape, type TapeSection } from "./tape"
import { fileExchange, RECORDED, writeRecording } from "./write"

/** What one pass of a recording is made with. */
export interface RecordingRequest extends AskedSource {
  /** The moment inside the scenario, between its two groups of changes. */
  during: string
  /** The made-up texts the scenario planted. */
  planted: string[]
  /** The folder the file is written under, in place of the repository's recordings. */
  root?: string
  /** Whether this is the second pass, made once the scenario's removals are done. */
  afterRemovals: boolean
}

/** What the suite is shown of the source, and what its file holds beside the exchanges of each section. */
interface Shown extends RecordedSource {
  credential: { identity: CheckResult["identity"]; containers: string[] }
  planted: string[]
  fetched?: AskedLists
}

/** What a pass comes to before the suite judges the source by it. */
interface Pass {
  /** What the file says it is a recording of. */
  file: Pick<RecordedSourceFile, "source" | "origin" | "config">
  shown: Shown
  /** The sections of the tape the suite's connector reads on: a kind of read that has none is hidden from the suite. */
  sections: TapeSections
  /** Whether the scenario's removals and a second pass are still to come. */
  unfinished: boolean
}

/** What asking by id shows of the objects a feed left live, and which of those still there came back in another version. */
interface Asked extends AskedLists {
  moved: RecordedObject[]
}

// A first pass shows the suite a connector that can only be read: what it lists and answers by id is judged once the removals are made.
const FEED: TapeSections = { sync: "exchanges", check: "credential" }
// A second pass shows it the whole connector.
const WHOLE: TapeSections = { ...FEED, listIds: "listing", fetch: "fetched" }
// What every first pass writes, beside what the format asks of any file: a file without them is no first pass's.
const firstPassSchema = recordedSourceFileSchema.required({ exchanges: true, credential: true, planted: true })
type FirstPass = z.output<typeof firstPassSchema>

/**
 * Makes one of the two passes of a recording and writes the source's file; resolves to whether every check of the shared
 * suite passed on the source as it answered.
 */
export async function record(request: RecordingRequest, seams: RecorderSeams): Promise<boolean> {
  const session = openSession(request, seams)
  const tape = session.tape()
  const pass = await (request.afterRemovals ? secondPass : firstPass)(request, session, tape, seams)
  const failed = await judged(session, tape, pass, request.reads, seams)

  const { at, during, holds, edited, deleted, missing, credential, planted, listing, fetched } = pass.shown
  const held = (section: TapeSection): RecordedSourceFile["exchanges"] => tape.of(section).map(fileExchange)
  // In the order a file written by hand has its members, so that the two read alike. A member that is undefined is not written.
  const target = writeRecording(
    {
      ...pass.file,
      at,
      during,
      exchanges: held("exchanges"),
      holds,
      edited,
      deleted,
      missing,
      credential: { exchanges: held("credential"), ...credential },
      planted,
      listing: listing === undefined ? undefined : { exchanges: held("listing") },
      fetched: fetched === undefined ? undefined : { exchanges: held("fetched"), ...fetched }
    },
    request.root
  )
  seams.say(`asked the source ${tape.asked} times, and wrote ${target}`)
  if (pass.unfinished) seams.say("make the scenario's removals now, then run the same command with --after-removals")
  return failed === 0
}

/** The first pass: asks who the account is, reads the feed whole, and proposes the lists of what it shows, an object a line. */
async function firstPass(request: RecordingRequest, session: Session, tape: Tape, seams: RecorderSeams): Promise<Pass> {
  const { during } = request
  const at = isoTime(seams.clock.now())
  if (during >= at) throw new RecordingStoppedError(`the moment inside the scenario, ${during}, has not come yet`)
  // Nothing calls a read of the pass's own off.
  const uncalled = new AbortController().signal
  const platform = session.standingAt(at)
  const connector = session.connector(tape, platform, FEED)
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
  return {
    file: { source: connector.source, origin: { how: "recorded", on: at.slice(0, 10) }, config: configOf(request) },
    shown: { at, during, ...lists, credential, planted: plantedOf(request) },
    sections: FEED,
    unfinished: listsOrAnswers(session.connector(tape, platform, WHOLE))
  }
}

/**
 * The second pass: holds the run to the first pass's file, plays back what that pass recorded, and asks the source by id, off
 * the record, for each object the feed left live, so that the suite can be told what asking by id shows.
 */
async function secondPass(request: RecordingRequest, session: Session, tape: Tape, seams: RecorderSeams): Promise<Pass> {
  // Built to be looked at: nothing is asked through it.
  const whole = session.connector(tape, session.standingAt(request.during), WHOLE)
  const { source } = whole
  if (!listsOrAnswers(whole)) {
    throw new RecordingStoppedError(
      `the connector of ${source} neither lists what it holds nor answers by id: its first pass is its recording`
    )
  }
  const first = firstPassOf(source, request)
  const { at, during, holds, edited, deleted, missing, credential, planted } = first
  // Nothing calls a read of the pass's own off.
  const uncalled = new AbortController().signal
  const platform = session.standingAt(at)
  await assertFirstAccount(session.connector(tape, platform, { sync: "exchanges", check: "aside" }), tape, first, request, uncalled)

  // What the first pass recorded is the source before the removals: it is played back, and never asked for again.
  tape.load("exchanges", first.exchanges)
  tape.load("credential", credential.exchanges ?? [])
  const seen = await readWhole(session.connector(tape, platform, FEED), at, uncalled)
  // Asked on a clock that stands inside the recording, as the suite asks by id.
  const asked = await askedAside(session.connector(tape, session.standingAt(during), { ...FEED, fetch: "aside" }), seen, uncalled)
  if (asked === undefined) seams.say(`second pass: the connector of ${source} does not answer by id, so nothing was asked by id`)
  else for (const line of askedLines(seen, asked)) seams.say(line)
  for (const { line } of madeUpCounts(request.replacements, saidIn(tape.of("aside")))) seams.say(line)

  return {
    file: { source, origin: first.origin, config: first.config },
    shown: {
      at,
      during,
      holds,
      edited,
      deleted,
      missing,
      credential: { identity: credential.identity, containers: credential.containers },
      planted,
      ...(whole.listIds === undefined ? {} : { listing: {} }),
      ...(asked === undefined ? {} : { fetched: { live: asked.live, deleted: asked.deleted, hidden: asked.hidden } })
    },
    sections: WHOLE,
    unfinished: false
  }
}

/** Whether a connector lists what it holds or answers by id: what only a second pass records. */
function listsOrAnswers({ fetch: askById, listIds }: Connector): boolean {
  return askById !== undefined || listIds !== undefined
}

/** The account's configuration as a file holds it. */
function configOf({ config }: RecordingRequest): RecordedSourceFile["config"] {
  return recordedSourceFileSchema.shape.config.parse(config)
}

/** What a recording plants: the scenario's texts, then each made-up text, which the suite then looks for in every log record too. */
function plantedOf({ planted, replacements }: RecordingRequest): string[] {
  return [...planted, ...replacements.map(({ to }) => to)]
}

/** What each response said, as it was written down: the text a planted or a made-up one is looked for in. */
function saidIn(exchanges: readonly RecordedExchange[]): string[] {
  return exchanges.map(({ response }) => response.body ?? "")
}

/**
 * Who the source says the credential acts as, and the ids of what it offers. A recording stops at a credential the check finds
 * a problem with, and at one that does not offer a container the recording names.
 */
async function credentialOf(connector: Connector, named: readonly string[], signal: AbortSignal): Promise<Shown["credential"]> {
  const checked = await connector.check(signal)
  if (checked.problem !== null) throw new RecordingStoppedError(`the source says of the credential: ${checked.problem}`)
  const containers = checked.containers.map(({ id }) => id)
  const unoffered = named.filter((id) => !containers.includes(id))
  if (unoffered.length > 0) throw new RecordingStoppedError(`the credential does not offer ${unoffered.length} of the containers named`)
  return { identity: checked.identity, containers }
}

/** For each made-up text, how many of the responses hold it, and the line that says so. */
function madeUpCounts(replacements: readonly Replacement[], said: readonly string[]): { responses: number; line: string }[] {
  return replacements.map(({ to }) => {
    const responses = said.filter((body) => body.includes(to)).length
    return { responses, line: `  ${JSON.stringify(to)} stands for a text of the account in ${responses} responses` }
  })
}

/**
 * The line of each made-up text, with how many of the responses so far hold it. A recording stops at a planted text that none
 * holds, and at a made-up text that none holds, once its line is said: up to there, nothing an object holds was said.
 */
function madeUpLines(tape: Tape, { planted, replacements }: RecordingRequest, seams: RecorderSeams): string[] {
  const said = saidIn([...tape.of("exchanges"), ...tape.of("credential")])
  const unsaid = planted.filter((text) => !said.some((body) => body.includes(text)))
  if (unsaid.length > 0) throw new RecordingStoppedError(`${unsaid.length} of the planted texts are in nothing the source said`)
  const madeUp = madeUpCounts(replacements, said)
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
 * The file the first pass wrote of a source, for a second pass that is made with the first's flags: a recording stops where
 * none lies there, and where the flags are others. Nothing is asked before it.
 */
function firstPassOf(source: string, request: RecordingRequest): FirstPass {
  const file = recordedSourcePath(source, RECORDED, request.root)
  // What cannot be read as a first pass's file is none: a text that is no JSON is undefined, which fits no format.
  const first = fs.existsSync(file) ? firstPassSchema.safeParse(parsed(fs.readFileSync(file, "utf8"))).data : undefined
  if (first === undefined) {
    throw new RecordingStoppedError(`no first pass of ${source} is recorded there: run the command without --after-removals first`)
  }
  // A first pass plants the planted texts and then each made-up one, so the same flags come to the very list its file holds.
  const flags = [configOf(request), request.during, plantedOf(request)]
  if (JSON.stringify([first.config, first.during, first.planted]) !== JSON.stringify(flags)) {
    throw new RecordingStoppedError("the first pass was made with other options: run the same command, with --after-removals added")
  }
  return first
}

/**
 * Asks the account who it is once more, off the record, and stops unless it is the first pass's and shows each made-up text the
 * first pass's check showed: another account's key, or a text to replace typed otherwise, would write the account's own into the file.
 */
async function assertFirstAccount(
  connector: Connector,
  tape: Tape,
  { credential }: FirstPass,
  { replacements }: RecordingRequest,
  signal: AbortSignal
): Promise<void> {
  const { identity } = await connector.check(signal)
  const before = saidIn(credential.exchanges ?? [])
  const now = saidIn(tape.of("aside"))
  const unshown = replacements.filter(({ to }) => before.some((body) => body.includes(to)) && !now.some((body) => body.includes(to)))
  if (identity?.ref !== credential.identity?.ref || identity?.name !== credential.identity?.name || unshown.length > 0) {
    throw new RecordingStoppedError(
      "the account, or a text to replace, is not the first pass's: run the same command, with --after-removals added"
    )
  }
}

/**
 * Asks the source by id, off the record, for each object its feed left live, stream by stream, and sorts the objects by what it
 * answers; undefined for a connector that cannot be asked. A recording stops at an object the source leaves unread.
 */
async function askedAside(connector: Connector, seen: readonly Seen[], signal: AbortSignal): Promise<Asked | undefined> {
  if (connector.fetch === undefined) return undefined
  const asked: Asked = { live: [], deleted: [], hidden: [], moved: [] }
  for (const [stream, objects] of liveByStream(seen, connector.capabilities.listed)) {
    const refs = objects.map(({ event }) => refOf(event))
    const reading = await connector.fetch(stream, refs, signal)
    const answered = new Set([...reading.events, ...reading.gone].map(({ objectId }) => objectId))
    // An object the reading neither shows nor names as gone is unread too: in none of the lists, the suite would never ask for it.
    const unanswered = refs.filter(({ objectId }) => !answered.has(objectId))
    const unread = new Set([...reading.failures, ...unanswered].map(({ objectId }) => objectId))
    if (unread.size > 0) {
      throw new RecordingStoppedError(`asked by id, the source left ${unread.size} objects unread`)
    }
    for (const { event } of objects) {
      const { source, objectId } = event
      // An item asked for by id names no source, so its id alone says which object an answer is of.
      const back = reading.events.filter((answer) => answer.objectId === objectId)
      const gone = reading.gone.find((answer) => answer.objectId === objectId)
      // Still there, it is listed once and by the version the feed showed last, whatever came back: the suite says where the two differ.
      if (back.length > 0) asked.live.push(versionOf(event))
      else if (gone !== undefined) asked[gone.how === "deleted" ? "deleted" : "hidden"].push({ source, objectId })
      if (back.some(({ sourceVersion }) => sourceVersion !== event.sourceVersion)) asked.moved.push({ source, objectId })
    }
  }
  return asked
}

/**
 * What a second pass says of asking by id: how many objects are still there, deleted and out of sight, then a line for each that
 * is gone and for each that is still there in another version than the feed showed. The lines are content, as a first pass's are.
 */
function askedLines(seen: readonly Seen[], { live, deleted, hidden, moved }: Asked): string[] {
  const of = (objects: readonly RecordedObject[]): Seen[] =>
    seen.filter(({ event }) => objects.some(({ source, objectId }) => source === event.source && objectId === event.objectId))
  return [
    `second pass: asked by id, ${live.length} are still there, ${deleted.length} deleted, ${hidden.length} out of sight`,
    ...objectLines(of([...deleted, ...hidden]), { deleted, "out of sight": hidden }),
    // Such an object was changed after the first pass: the suite's check of the answers by id fails on it, and this says why.
    ...objectLines(of(moved), { "another version than the feed showed": moved })
  ]
}

/**
 * Has the shared suite read the source through the tape, and says each check that failed, then how many passed: resolves to how
 * many failed, and rejects with what stopped the recording where something did.
 */
async function judged(session: Session, tape: Tape, { shown, sections }: Pass, reads: string[], seams: RecorderSeams): Promise<number> {
  const checks: { name: string; run(): Promise<void> }[] = []
  // The suite reads as the ingest's sync does, which never looks at a pause: one the connector asks for is handed on, not waited out.
  const build = (platform: TestPlatform): Connector => session.connector(tape, platform, sections, "kept")
  connectorSuite((name, run) => checks.push({ name, run }), { build, hosts: [...session.hosts], reads, recorded: shown })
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
  const { message } = errorFields(err)
  return typeof message === "string" ? message : `ended as ${failureCode(err)}`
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
