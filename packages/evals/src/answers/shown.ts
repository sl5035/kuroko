import type { Clock } from "@kuroko/core/clock"
import type { Client } from "@kuroko/protocol"
import type { ShownEvidence } from "./answer"
import { DEEP_HITS, MOST_PICKED, withinBudget } from "./budget"
import { gatherEvidence, openExcerpt, searchExcerpts, type Evidence, type Excerpt, type Searched } from "./evidence"
import { isPromptedVersion, VERSIONS, type PromptedVersionName, type VersionName } from "./line"
import { firstWrittenDays, newestDate, showLineDays, showWide, WIDE_HITS, type LineDays } from "./lineDays"
import { showEvidence, type Shown } from "./prompt"
import { showWorkspace } from "./readAll"
import { personNames, showSameLayout } from "./statements"
import { readVersions } from "./workspace"

/** What the versions of one workspace are shown of its files, read once and only when a version asks for it. */
export interface WorkspaceView {
  days: () => LineDays
  names: () => ReadonlySet<string>
  /** Everything the workspace holds, as read-all is shown it. */
  everything: () => Shown
}

/** What the versions of a question draw on, each part gathered once however many versions are shown it. */
export interface Gathered {
  /** The top hits, and the tracker histories read where a version is shown them. */
  evidence: Evidence
  /** The hits of a wider search, and those of what is dated from the newest of them on, for a version shown more than the top. */
  wide: { first: Searched; later: Searched | undefined } | undefined
  /** The hits of the widest search the core answers, for a version filled to a budget from them. */
  deep: Searched | undefined
  /** The chunks picked for the question, opened in their order, for a version filled to a budget from them. */
  picked: Opened | undefined
}

/** Chunks opened as excerpts in a given order, and how long their opening took. */
export interface Opened {
  excerpts: Excerpt[]
  retrievalMs: number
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
 * Gathers what the versions of a question are shown: the top hits, the wider and the widest search of the versions shown more, and the
 * chunks picked for the question.
 */
export async function gatherFor(
  client: Client,
  clock: Clock,
  question: string,
  versions: readonly VersionName[],
  pickedIds?: readonly string[]
): Promise<Gathered> {
  const prompted = versions.filter(isPromptedVersion)
  const withTracker = prompted.some((version) => VERSIONS[version].tracker !== "none")
  const evidence = await gatherEvidence(client, clock, question, withTracker)
  const kinds = new Set(prompted.map((version) => VERSIONS[version].evidence))
  let wide: Gathered["wide"]
  if (kinds.has("wide-line-days") || kinds.has("statements")) {
    const first = await searchExcerpts(client, clock, { query: question, limit: WIDE_HITS })
    const since = kinds.has("wide-line-days") ? newestDate(first.excerpts) : undefined
    wide = {
      first,
      later: since === undefined ? undefined : await searchExcerpts(client, clock, { query: question, limit: WIDE_HITS, since })
    }
  }
  const deep = kinds.has("deep") ? await searchExcerpts(client, clock, { query: question, limit: DEEP_HITS }) : undefined
  const picked = kinds.has("picked") ? await openPicked(client, clock, pickedIds) : undefined
  return { evidence, wide, deep, picked }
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
  const top = gathered.evidence
  switch (shown) {
    case "hits":
      return showHits(version, top)
    case "line-days":
      return { ...showLineDays(top.excerpts, view.days()), retrievalMs: top.retrievalMs, factsMs: 0 }
    case "wide-line-days": {
      const { first, later } = wideOf(gathered)
      const retrievalMs = first.retrievalMs + (later?.retrievalMs ?? 0)
      return { ...showWide(first.excerpts, later?.excerpts ?? [], view.days()), retrievalMs, factsMs: 0 }
    }
    case "statements": {
      const { first } = wideOf(gathered)
      const given = { question, excerpts: top.excerpts, hits: first.excerpts, days: view.days(), names: view.names() }
      return { ...showSameLayout(given), retrievalMs: top.retrievalMs + first.retrievalMs, factsMs: 0 }
    }
    case "workspace":
      return { ...view.everything(), retrievalMs: 0, factsMs: 0 }
    case "deep":
    case "picked": {
      const retrievalMs = (shown === "deep" ? gathered.deep : gathered.picked)?.retrievalMs ?? 0
      return { ...showLineDays(budgetedFor(shown, gathered, view.days()), view.days()), retrievalMs, factsMs: 0 }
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

function wideOf({ wide }: Gathered): NonNullable<Gathered["wide"]> {
  if (wide === undefined) throw new Error("the question was not searched for more widely")
  return wide
}

/** Makes a value the first time it is asked for, and hands that one out every time after. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined
  return () => (made ??= { value: make() }).value
}
