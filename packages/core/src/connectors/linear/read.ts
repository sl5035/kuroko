import { progressThrough, type Batch, type Cursor, type ReadProgress, type SyncWindow } from "../contract"
import { SchemaDriftError, StreamGoneError } from "../errors"
import type { LinearClient } from "./client"
import { eventsOf, type KnownNames } from "./items"
import { PAGE_SIZE } from "./queries"
import {
  afterPage,
  EPOCH,
  isDue,
  nextSlice,
  readCursor,
  restingCursor,
  SETTLE_MS,
  shift,
  sliceStart,
  type ReadPlan,
  type StreamCursor
} from "./slices"
import type { Scope } from "./streams"

export interface ReadOptions {
  client: LinearClient
  scope: Scope
  /** Nothing changed before this is read of a team's stream; null reads everything. The people are read whole. */
  since: string | null
  pageSize?: number
}

/** One read of a stream from its cursor to its window: the batches `sync` yields. */
export async function* readStream(
  options: ReadOptions,
  cursor: Cursor | null,
  window: SyncWindow,
  signal: AbortSignal
): AsyncIterable<Batch> {
  const { client, scope, since, pageSize } = options
  const { stream, team } = scope
  const until = shift(window.end, -SETTLE_MS)
  let cursorNow = readCursor(cursor)
  if (!isDue(cursorNow, until)) return
  // A person's event is wanted of everybody an issue may name, whenever their profile last changed.
  const floor = stream.kind === "person" ? EPOCH : (since ?? EPOCH)
  const inTeam = team === null ? {} : { team }
  // A page costs its points whether or not it holds an item, and most polls find nothing changed: one cheap request asks first.
  const first = await client.ask(stream.changed, { ...inTeam, from: sliceStart(cursorNow, floor) }, stream.changedData, signal)
  if (first.team === undefined) throw new StreamGoneError()
  if (!first.changed && cursorNow?.slice === undefined) {
    yield { events: [], cursor: restingCursor(until), failures: [] }
    return
  }
  const visibility = first.team?.visibility === "public" ? "public" : "private"
  // An import may hold items changed before the workspace was made: a read from the start of everything takes them as its first slice.
  const plan: ReadPlan = { until, floor, firstEnd: floor === EPOCH ? first.workspaceCreatedAt : null }
  const names: KnownNames = { users: new Map(), states: new Map() }
  let sentBefore = 0
  for (;;) {
    const slice = nextSlice(cursorNow, plan)
    const variables = { ...inTeam, from: slice.from, to: slice.end, first: pageSize ?? PAGE_SIZE, after: slice.after }
    const page = await client.ask(stream.page, variables, stream.pageData, signal)
    const next = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
    // A walk that does not move would never end.
    if (page.pageInfo.hasNextPage && (next === null || next === slice.after)) {
      throw new SchemaDriftError(`data.${stream.field}.pageInfo.endCursor`)
    }
    const via = cursorNow?.caughtUp === true ? "poll" : "backfill"
    const { events, failures } = await eventsOf(page.nodes, { client, scope, visibility, via, names, sentBefore, signal })
    cursorNow = afterPage(cursorNow, slice, next, until)
    const done = cursorNow.slice === undefined && cursorNow.through === until
    // The batch that reaches the window names no time: a stream is read again at the time a batch names, sooner than its next poll.
    const resumeAt = done ? null : client.resumeAt(stream.page.points)
    sentBefore = client.sent()
    const progress = sliceProgress(cursorNow, floor, until)
    yield {
      events,
      cursor: cursorNow,
      failures,
      ...(resumeAt === null ? {} : { resumeAt }),
      ...(progress === undefined ? {} : { progress })
    }
    if (done || resumeAt !== null) return
  }
}

/**
 * How far a stream's first read has got, by the time everything before which is stored, on the way from `floor` to `until`;
 * none once a read has caught up, and none for a read from the start of everything, which no time it knows of begins.
 */
export function sliceProgress(
  { caughtUp, through }: Pick<StreamCursor, "caughtUp" | "through">,
  floor: string,
  until: string
): ReadProgress | undefined {
  if (caughtUp || floor === EPOCH) return undefined
  return progressThrough(Date.parse(floor), Date.parse(through), Date.parse(until))
}
