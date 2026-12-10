import { StreamGoneError } from "../errors"
import { readBody } from "../transport"
import type { NotionClient } from "./client"
import { blockSchema, dataSourceSchema, pageSchema, type NotionPage, type Parent } from "./schemas"

/** The most requests one walk up from a page, a block or a data source makes: a walk that needs more is "too_deep". */
export const SCOPE_DEPTH = 32

/** What the walks of one read share: the client they ask, and where each block and data source they met lies. */
export interface Scope {
  client: NotionClient
  signal: AbortSignal
  /**
   * Each block and data source asked for in this read, or placed by the caller so that it is asked for nothing: the page it
   * lies in, null where it lies in none, "trashed" where it or one above it is in the trash.
   */
  above: Map<string, string | null | "trashed">
  /** Whether the chosen page is in the trash, once a walk of this read has asked for it. */
  chosenInTrash?: boolean
}

/** The requests a walk may still make. */
interface Budget {
  left: number
}

/** The page a parent lies in, following blocks and a data source's database up to it. */
export async function pageAbove(scope: Scope, parent: Parent): Promise<string | null | "trashed" | "too_deep"> {
  return walkUp(scope, parent, { left: SCOPE_DEPTH })
}

/** Whether a page lies under the chosen one, following the pages above it; "trashed" while the chosen page is in the trash too. */
export async function liesUnder(scope: Scope, page: NotionPage, root: string): Promise<boolean | "trashed" | "too_deep"> {
  if (page.id === root) return true
  // One budget for the whole walk: what it asks of blocks and data sources counts with what it asks of pages.
  const budget = { left: SCOPE_DEPTH }
  let parent = page.parent
  for (;;) {
    const above = await walkUp(scope, parent, budget)
    if (above === root) return chosenStands(scope, root, budget)
    if (above === null) return false
    if (above === "trashed" || above === "too_deep") return above
    if (budget.left === 0) return "too_deep"
    budget.left -= 1
    const reply = await scope.client.ask("GET", `/v1/pages/${above}`, scope.signal, { reads: [404] })
    // Notion answers so for a page deleted and for one closed to the token alike: the walk can go no higher.
    if (reply.status === 404) return false
    const shown = readBody(reply, pageSchema)
    if (shown.in_trash) return "trashed"
    parent = shown.parent
  }
}

/** True while the chosen page is out of the trash, and "trashed" while it is in it, which the read asks once within `budget`. */
async function chosenStands(scope: Scope, root: string, budget: Budget): Promise<true | "trashed" | "too_deep"> {
  if (scope.chosenInTrash === undefined) {
    if (budget.left === 0) return "too_deep"
    budget.left -= 1
    const reply = await scope.client.ask("GET", `/v1/pages/${root}`, scope.signal, { reads: [404] })
    // The chosen page is the stream itself: gone, it keeps what was read under it rather than hiding all of it.
    if (reply.status === 404) throw new StreamGoneError()
    scope.chosenInTrash = readBody(reply, pageSchema).in_trash
  }
  return scope.chosenInTrash ? "trashed" : true
}

/** The page a parent lies in, asking within `budget` for each block and data source on the way that the read has not placed. */
async function walkUp(scope: Scope, parent: Parent, budget: Budget): Promise<string | null | "trashed" | "too_deep"> {
  if (parent.type === "workspace" || parent.type === "other") return null
  if (parent.type === "page") return parent.id
  const placed = scope.above.get(parent.id)
  if (placed !== undefined) return placed
  if (budget.left === 0) return "too_deep"
  budget.left -= 1
  const next = await parentOf(scope, parent.type, parent.id)
  const answer = next === null || next === "trashed" ? next : await walkUp(scope, next, budget)
  // Cut short, a walk has learnt nothing of where the blocks and data sources on its way lie.
  if (answer !== "too_deep") scope.above.set(parent.id, answer)
  return answer
}

/** What a block lies in, or a data source's database; null where Notion does not find it, "trashed" where it is in the trash. */
async function parentOf(scope: Scope, type: "block" | "data_source", id: string): Promise<Parent | null | "trashed"> {
  const path = type === "block" ? `/v1/blocks/${id}` : `/v1/data_sources/${id}`
  const reply = await scope.client.ask("GET", path, scope.signal, { reads: [404] })
  if (reply.status === 404) return null
  if (type === "data_source") {
    const source = readBody(reply, dataSourceSchema)
    return source.in_trash ? "trashed" : source.database_parent
  }
  const block = readBody(reply, blockSchema)
  return block.in_trash ? "trashed" : block.parent
}
