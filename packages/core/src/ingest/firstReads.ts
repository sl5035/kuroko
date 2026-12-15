import type { ReadProgress } from "../connectors/contract"
import type { Clock } from "../platform/clock"
import type { StreamRef } from "../store/accounts"

/** How far back a read's pace is measured, in milliseconds: long enough for every stream of an account to have had its turn. */
export const PACE_SPAN_MS = 600_000
/** How long a read is watched before its time left is told, in milliseconds. */
export const SETTLE_MS = 30_000

/** How a stream's first read stands: how far its source last said it had got and how long it may still take, or that it halted. */
export type FirstRead =
  | {
      halted: false
      progress: ReadProgress
      /** About how many milliseconds it has left at the pace it went over the last PACE_SPAN_MS; null until that is known. */
      leftMs: number | null
    }
  /** Its last run stopped for something only a check or the user can change, which no pace says anything of. */
  | { halted: true }

/** What the core knows, since it started, of the first reads of the streams it runs. Nothing of it is stored. */
export interface FirstReads {
  /**
   * Told how far a stream's first read has got as each of its batches is stored: undefined where its source cannot tell, and
   * for every batch read after that first read, which is then known of no more.
   */
  read(ref: StreamRef, progress: ReadProgress | undefined): void
  /** Told that a run of a stream reached its window: whatever read it was is over. */
  caughtUp(ref: StreamRef): void
  /** Told that a run of a stream stopped for something only a check or the user can change. */
  halted(ref: StreamRef): void
  /** How a stream's first read stands now; undefined where nothing is known of one since the core started. */
  of(ref: StreamRef): FirstRead | undefined
}

/** When a source said how much of a read was left. */
interface Sample {
  at: number
  left: number
}

type Watched =
  | {
      halted: false
      progress: ReadProgress
      /** From the newest sample older than PACE_SPAN_MS on, oldest first: the stretch the pace is measured over. */
      samples: Sample[]
    }
  | { halted: true }

export function createFirstReads({ clock }: { clock: Pick<Clock, "monotonic"> }): FirstReads {
  const watched = new Map<string, Watched>()
  const keyOf = ({ accountId, stream }: StreamRef): string => JSON.stringify([accountId, stream])

  return {
    read(ref, progress) {
      // A connector's word is taken only where it is a share: a count of nothing, or past its end, says nothing.
      if (progress === undefined || !isShare(progress)) {
        watched.delete(keyOf(ref))
        return
      }
      const before = watched.get(keyOf(ref))
      const earlier = before === undefined || before.halted ? [] : before.samples
      watched.set(keyOf(ref), { halted: false, progress, samples: sampled(earlier, clock.monotonic(), progress.total - progress.done) })
    },
    caughtUp(ref) {
      watched.delete(keyOf(ref))
    },
    halted(ref) {
      watched.set(keyOf(ref), { halted: true })
    },
    of(ref) {
      const found = watched.get(keyOf(ref))
      if (found === undefined || found.halted) return found
      return { halted: false, progress: found.progress, leftMs: leftMsOf(found.samples, clock.monotonic()) }
    }
  }
}

/** The samples a pace is measured over once one more is taken: from the newest older than PACE_SPAN_MS on. */
function sampled(earlier: readonly Sample[], at: number, left: number): Sample[] {
  const last = earlier.at(-1)
  // A read heard of no more for longer than the span was paused, or the Mac slept: its pace before then says nothing now.
  const kept = last === undefined || at - last.at > PACE_SPAN_MS ? [] : earlier
  const samples = [...kept, { at, left }]
  const anchor = samples.findLastIndex((sample) => sample.at <= at - PACE_SPAN_MS)
  return samples.slice(Math.max(0, anchor))
}

function isShare({ done, total }: ReadProgress): boolean {
  return Number.isFinite(done) && Number.isFinite(total) && total > 0 && done >= 0 && done <= total
}

/**
 * How long what is left takes at the pace from the oldest sample to now, in milliseconds; null where the read was watched for
 * less than SETTLE_MS, or went nowhere. The time since the last sample counts: a read that waits slows its pace.
 */
function leftMsOf(samples: readonly Sample[], now: number): number | null {
  const first = samples[0]
  const last = samples.at(-1)
  if (first === undefined || last === undefined || now - first.at < SETTLE_MS) return null
  if (last.left === 0) return 0
  const gone = first.left - last.left
  return gone > 0 ? Math.round((last.left * (now - first.at)) / gone) : null
}

/** How far a first read, or several as one, has got, as a share from 0 to 1, and about how long it may still take in milliseconds. */
export interface Reading {
  fraction: number | null
  leftMs: number | null
}

/** A first read under way as a listing tells it: what its source last said of it, where it said anything, and its time left. */
export interface ReadUnderWay {
  progress: ReadProgress | undefined
  leftMs: number | null
}

/**
 * First reads as one: the share of them that is done and the time left of the one that takes longest, each known only where
 * it is known of every one. Null for none.
 */
export function readingOfAll(reads: readonly ReadUnderWay[]): Reading | null {
  if (reads.length === 0) return null
  // A read that has not told yet may be the largest: a share of the others alone would run ahead of the whole.
  const told = reads.flatMap(({ progress }) => (progress === undefined ? [] : [progress]))
  const total = told.reduce((sum, { total: of }) => sum + of, 0)
  const done = told.reduce((sum, { done: of }) => sum + of, 0)
  const lefts = reads.flatMap(({ leftMs }) => (leftMs === null ? [] : [leftMs]))
  return {
    fraction: told.length === reads.length && total > 0 ? done / total : null,
    leftMs: lefts.length === reads.length ? Math.max(...lefts) : null
  }
}

/** How far the work that makes what an account's first read brought searchable has got, once the read is over. */
export interface Preparation {
  /** The share done of the most that waited at once since the read ended. */
  fraction: number
  /** About how many milliseconds it has left at the pace of the last PACE_SPAN_MS; null until that is known. */
  leftMs: number | null
}

/** What the core knows, since it started, of the work that makes what each account's first read brought searchable. */
export interface Preparations {
  /**
   * Told, as an account is listed, whether a first read of it is under way and how much of what it brought waits to be cut,
   * embedded or read for search: answers how far that work has got from the read's end until nothing waits, and null otherwise.
   */
  look(accountId: string, reading: boolean, waiting: number): Preparation | null
}

type Prepared = { reading: true } | { reading: false; most: number; samples: Sample[] }

export function createPreparations({ clock }: { clock: Pick<Clock, "monotonic"> }): Preparations {
  const watched = new Map<string, Prepared>()
  const looked = new Set<string>()

  return {
    look(accountId, reading, waiting) {
      // What waits at the first look since the core started is what a read left when the core stopped before it was searchable.
      const first = !looked.has(accountId)
      looked.add(accountId)
      const before = watched.get(accountId)
      if (reading) {
        watched.set(accountId, { reading: true })
        return null
      }
      // Once nothing waits, a few items a later read brings are made searchable as they come, with no word of it.
      if (waiting === 0 || (before === undefined && !first)) {
        watched.delete(accountId)
        return null
      }
      const at = clock.monotonic()
      const earlier = before === undefined || before.reading ? undefined : before
      const most = Math.max(waiting, earlier?.most ?? 0)
      const samples = sampled(earlier?.samples ?? [], at, waiting)
      watched.set(accountId, { reading: false, most, samples })
      return { fraction: (most - waiting) / most, leftMs: leftMsOf(samples, at) }
    }
  }
}
