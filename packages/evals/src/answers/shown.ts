import type { Clock } from "@kuroko/core/clock"
import type { Client } from "@kuroko/protocol"
import { LINKINGS, type Linking } from "../prepare/homes"
import type { ShownEvidence } from "./answer"
import { DEEP_HITS, MOST_PICKED, withinBudget } from "./budget"
import { gatherEvidence, openExcerpt, searchExcerpts, type Evidence, type Excerpt, type Searched } from "./evidence"
import { isPromptedVersion, VERSIONS, type PromptedVersionName, type VersionName } from "./line"
import { firstWrittenDays, newestDate, showLineDays, showWide, WIDE_HITS, wideHits, withLineDays, type LineDays } from "./lineDays"
import { showPack, type EvidencePack } from "./pack"
import { showEvidence, type Shown } from "./prompt"
import { showWorkspace } from "./readAll"
import { personNames, showSameLayout } from "./statements"
import { readVersions } from "./workspace"

/** How many excerpts a version's pack may hold: every hit of the search, and three records beside them. */
export const MOST_PACKED = 11

/** The prepared home a version shown the product's pack answers on, and what its pack may add to the hits. */
export interface PackSetting {
  home: Linking
  spokenInRecords: boolean
  replacedDecisionMarks: boolean
}

const BUILT: PackSetting = { home: "off", spokenInRecords: false, replacedDecisionMarks: false }
const FULL: PackSetting = { home: "on", spokenInRecords: true, replacedDecisionMarks: true }

/** The pack of each version that is shown one. */
export const PACKS: Readonly<Partial<Record<VersionName, PackSetting>>> = {
  "timeline-built": BUILT,
  "timeline-full": FULL,
  "full-no-spoken": { ...FULL, spokenInRecords: false },
  "full-no-marks": { ...FULL, replacedDecisionMarks: false },
  "full-no-linking": { ...FULL, home: "off" },
  "timeline-built-small": BUILT,
  "timeline-full-small": FULL,
  "wide-full": FULL
}

/** The core of each home a run answers on, by its setting of linking; a run with no prepared homes has one, in the place of `on`. */
export type Cores = Partial<Record<Linking, Client>>

/** What the versions of one workspace are shown of its files, read once and only when a version asks for it. */
export interface WorkspaceView {
  days: () => LineDays
  names: () => ReadonlySet<string>
  /** Everything the workspace holds, as read-all is shown it. */
  everything: () => Shown
}

/** A pack the core made of the hits on one home, with the chunks its records are cited as that are not among the hits, opened. */
export interface Packed {
  setting: PackSetting
  pack: EvidencePack
  opened: Excerpt[]
  ms: number
}

/** What the versions of a question draw on, each part gathered once however many versions are shown it. */
export interface Gathered {
  /** The top hits on the core of each home the versions answer on, and the tracker histories read on the home that links. */
  evidence: Partial<Record<Linking, Evidence>>
  /** The hits of a wider search, and those of what is dated from the newest of them on, for a version shown more than the top. */
  wide: { first: Searched; later: Searched | undefined } | undefined
  /** The hits of the widest search the core answers, for a version filled to a budget from them. */
  deep: Searched | undefined
  /** The chunks picked for the question, opened in their order, for a version filled to a budget from them. */
  picked: Opened | undefined
  packs: Packed[]
}

/** Chunks opened as excerpts in a given order, and how long their opening took. */
export interface Opened {
  excerpts: Excerpt[]
  retrievalMs: number
}

/** The home a version answers on when there are prepared homes: its pack's, and the home that links by meaning for the rest. */
export function homeOf(version: VersionName): Linking {
  return PACKS[version]?.home ?? "on"
}

/** The homes the versions answer on, each once, in the order the homes are prepared in. */
export function homesOf(versions: readonly VersionName[]): Linking[] {
  return LINKINGS.filter((linking) => versions.some((version) => homeOf(version) === linking))
}

/** The workspace's files as the versions that are shown more than search finds read them, each part read the first time it is asked for. */
export function workspaceView(dir: string): WorkspaceView {
  const versions = once(() => readVersions(dir))
  return {
    days: once(() => firstWrittenDays(versions())),
    names: once(() => personNames(versions())),
    everything: once(() => showWorkspace(versions()))
  }
}

/**
 * Gathers what the versions of a question are shown: the top hits on each home they answer on, the wider and the widest search of
 * the versions shown more, the chunks picked for the question, and each distinct pack, made by the core of its home from that home's
 * hits and timed.
 */
export async function gatherFor(
  cores: Cores,
  clock: Clock,
  question: string,
  versions: readonly VersionName[],
  pickedIds?: readonly string[]
): Promise<Gathered> {
  const prompted = versions.filter(isPromptedVersion)
  const withTracker = prompted.some((version) => VERSIONS[version].tracker !== "none")
  const evidence: Partial<Record<Linking, Evidence>> = {}
  for (const linking of homesOf(versions)) {
    evidence[linking] = await gatherEvidence(coreOf(cores, linking), clock, question, withTracker && linking === "on")
  }
  const kinds = new Set(prompted.map((version) => VERSIONS[version].evidence))
  let wide: Gathered["wide"]
  if (kinds.has("wide-line-days") || kinds.has("wide-pack") || kinds.has("statements")) {
    const client = coreOf(cores, "on")
    const first = await searchExcerpts(client, clock, { query: question, limit: WIDE_HITS })
    const since = kinds.has("wide-line-days") || kinds.has("wide-pack") ? newestDate(first.excerpts) : undefined
    wide = {
      first,
      later: since === undefined ? undefined : await searchExcerpts(client, clock, { query: question, limit: WIDE_HITS, since })
    }
  }
  const deep = kinds.has("deep") ? await searchExcerpts(coreOf(cores, "on"), clock, { query: question, limit: DEEP_HITS }) : undefined
  const picked = kinds.has("picked") ? await openPicked(coreOf(cores, "on"), clock, pickedIds) : undefined
  const packs: Packed[] = []
  for (const setting of versions.flatMap((version) => PACKS[version] ?? [])) {
    if (packs.some((packed) => samePack(packed.setting, setting))) continue
    packs.push(await packed(coreOf(cores, setting.home), clock, evidenceOn(evidence, setting.home), setting))
  }
  return { evidence, wide, deep, picked, packs }
}

/** Opens the first of the chunks picked for a question, in their order; a question no chunks were picked for cannot be answered. */
async function openPicked(client: Client, clock: Clock, chunkIds: readonly string[] | undefined): Promise<Opened> {
  if (chunkIds === undefined) throw new Error("the picks file names no chunks for the question")
  const began = clock.monotonic()
  const excerpts: Excerpt[] = []
  for (const chunkId of chunkIds.slice(0, MOST_PICKED)) excerpts.push(await openExcerpt(client, chunkId))
  return { excerpts, retrievalMs: clock.monotonic() - began }
}

/** The excerpts a version filled to the budget is shown of a question: those of the widest search, or of the picked chunks, that fit. */
export function budgetedFor(evidence: "deep" | "picked", gathered: Gathered, days: LineDays): Excerpt[] {
  const from = evidence === "deep" ? gathered.deep : gathered.picked
  if (from === undefined) throw new Error(`nothing was gathered for a version shown ${evidence} evidence`)
  return withinBudget(from.excerpts, days)
}

/** What a version is shown of a question, with the time of the searches it rests on and of what it waited for besides them. */
export function shownFor(version: PromptedVersionName, question: string, gathered: Gathered, view: WorkspaceView): ShownEvidence {
  const shown = VERSIONS[version].evidence
  const top = (): Evidence => evidenceOn(gathered.evidence, "on")
  switch (shown) {
    case "hits":
      return showHits(version, top())
    case "line-days":
      return { ...showLineDays(top().excerpts, view.days()), retrievalMs: top().retrievalMs, factsMs: 0 }
    case "wide-line-days": {
      const { first, later } = wideOf(gathered)
      const retrievalMs = first.retrievalMs + (later?.retrievalMs ?? 0)
      return { ...showWide(first.excerpts, later?.excerpts ?? [], view.days()), retrievalMs, factsMs: 0 }
    }
    case "statements": {
      const { first } = wideOf(gathered)
      const given = { question, excerpts: top().excerpts, hits: first.excerpts, days: view.days(), names: view.names() }
      return { ...showSameLayout(given), retrievalMs: top().retrievalMs + first.retrievalMs, factsMs: 0 }
    }
    case "workspace":
      return { ...view.everything(), retrievalMs: 0, factsMs: 0 }
    case "deep":
    case "picked": {
      const retrievalMs = (shown === "deep" ? gathered.deep : gathered.picked)?.retrievalMs ?? 0
      return { ...showLineDays(budgetedFor(shown, gathered, view.days()), view.days()), retrievalMs, factsMs: 0 }
    }
    case "pack": {
      const setting = packOf(version)
      const hits = evidenceOn(gathered.evidence, setting.home)
      const made = gathered.packs.find((packed) => samePack(packed.setting, setting))
      if (made === undefined) throw new Error(`no pack was made for ${version}`)
      return { ...showPack(hits.excerpts, made.pack, made.opened), retrievalMs: hits.retrievalMs, factsMs: made.ms }
    }
    case "wide-pack": {
      const { first, later } = wideOf(gathered)
      const setting = packOf(version)
      const hits = evidenceOn(gathered.evidence, setting.home)
      const made = gathered.packs.find((packed) => samePack(packed.setting, setting))
      if (made === undefined) throw new Error(`no pack was made for ${version}`)
      const wide = withLineDays(wideHits(first.excerpts, later?.excerpts ?? []), view.days())
      // A record may be cited as a top hit the wider search did not bring.
      const shown = showPack(wide, made.pack, [...made.opened, ...hits.excerpts])
      return { ...shown, retrievalMs: hits.retrievalMs + first.retrievalMs + (later?.retrievalMs ?? 0), factsMs: made.ms }
    }
  }
}

/** What a version shown the hits of one search is shown of them, with the tracker histories it is shown and the time it waited for them. */
export function showHits(
  version: PromptedVersionName,
  evidence: Pick<Evidence, "excerpts" | "items" | "retrievalMs" | "factsMs">
): ShownEvidence {
  const settings = VERSIONS[version]
  // Shown the hits of one search alone, a version that is to be shown more would be answered on evidence it was never meant to have.
  if (settings.evidence !== "hits") {
    throw new Error(`${version} is shown ${settings.evidence}, and answers are only put together here from the hits of one search`)
  }
  const { block, cited } = showEvidence(evidence.excerpts, evidence.items, settings)
  return { block, cited, retrievalMs: evidence.retrievalMs, factsMs: settings.tracker === "none" ? 0 : evidence.factsMs }
}

/** The pack of a version that is shown one. */
export function packOf(version: VersionName): PackSetting {
  const setting = PACKS[version]
  if (setting === undefined) throw new Error(`${version} is shown no pack`)
  return setting
}

/** Has the core of a home pack that home's hits as the setting says, and opens each chunk a record is cited as that no hit is. */
async function packed(client: Client, clock: Clock, { excerpts, found }: Evidence, setting: PackSetting): Promise<Packed> {
  const { spokenInRecords, replacedDecisionMarks } = setting
  const began = clock.monotonic()
  const pack = await client.call("dev.packEvidence", { ...found, spokenInRecords, replacedDecisionMarks, mostExcerpts: MOST_PACKED })
  const ms = clock.monotonic() - began
  const opened: Excerpt[] = []
  for (const { kind, chunkId } of pack.excerpts) {
    const known = [...excerpts, ...opened].some((excerpt) => excerpt.chunkId === chunkId)
    if (kind !== "hit" && !known) opened.push(await openExcerpt(client, chunkId))
  }
  return { setting, pack, opened, ms }
}

/** Whether two settings make the same pack. */
export function samePack(one: PackSetting, other: PackSetting): boolean {
  return (
    one.home === other.home && one.spokenInRecords === other.spokenInRecords && one.replacedDecisionMarks === other.replacedDecisionMarks
  )
}

function coreOf(cores: Cores, linking: Linking): Client {
  const client = cores[linking]
  if (client === undefined) throw new Error(`no core serves the home of linking ${linking}`)
  return client
}

function evidenceOn(evidence: Gathered["evidence"], linking: Linking): Evidence {
  const found = evidence[linking]
  if (found === undefined) throw new Error(`the question was not searched for on the home of linking ${linking}`)
  return found
}

function wideOf({ wide }: Gathered): NonNullable<Gathered["wide"]> {
  if (wide === undefined) throw new Error("the question was not searched for more widely")
  return wide
}

/** Makes a value the first time it is asked for, and hands that one out every time after. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined
  return () => (made ??= { value: make() }).value
}
