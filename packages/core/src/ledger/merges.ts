import type { Db } from "../store/database"
import {
  appendIdentityDecision,
  decisionsAbout,
  decisionsInUse,
  readIdentityDecision,
  type DecisionInUse,
  type IdentityDecision
} from "../store/identityDecisions"
import { ensurePrincipal, identitiesInUse, pinIdentity, renamePrincipal, settlePerson } from "../store/people"

/** What became of an undo: done, no such row of an identity in an account in use, or a number `mergesInForce` does not give. */
export type UndoOutcome = "undone" | "not_found" | "conflict"

/**
 * Moves every identity a person has in an account in use to another person, as the user decided, at this installation's time
 * `at`, and returns their ids, first seen first; undefined, with nothing written, when no account in use knows one of the two.
 */
export function mergePeople(db: Db, principalId: string, intoPrincipalId: string, at: string): string[] | undefined {
  return db.transaction(() => {
    const moving = identitiesInUse(db, principalId)
    if (moving.length === 0 || identitiesInUse(db, intoPrincipalId).length === 0) return undefined
    for (const { id } of moving) {
      appendIdentityDecision(db, { at, identityId: id, fromPrincipal: principalId, toPrincipal: intoPrincipalId, action: "merge" })
      pinIdentity(db, id, intoPrincipalId)
    }
    // One who keeps an identity of an account on its way out stays, and that account's removal settles them.
    settlePerson(db, principalId)
    renamePrincipal(db, intoPrincipalId)
    return moving.map(({ id }) => id)
  })
}

/**
 * The merges an undo can take back now, newest first: of each identity in an account in use, the newest merge no undo took
 * back, while the identity is with the person that merge put it with.
 */
export function mergesInForce(db: Db): IdentityDecision[] {
  const byIdentity = new Map<string, DecisionInUse[]>()
  for (const row of decisionsInUse(db)) byIdentity.set(row.identityId, [...(byIdentity.get(row.identityId) ?? []), row])
  return [...byIdentity.values()]
    .flatMap((rows) => {
      const merge = openMerge(rows)
      return merge !== undefined && merge.principalId === merge.toPrincipal ? [merge] : []
    })
    .sort((a, b) => b.seq - a.seq)
    .map(({ principalId: _principalId, ...merge }) => merge)
}

/** Puts the identity a merge moved back with the person it left, as the inverse of that merge's row, at this installation's time `at`. */
export function undoMerge(db: Db, decision: number, at: string): UndoOutcome {
  return db.transaction(() => {
    const merge = readIdentityDecision(db, decision)
    if (merge === undefined) return "not_found"
    if (openMerge(decisionsAbout(db, merge.identityId))?.seq !== merge.seq || merge.principalId !== merge.toPrincipal) return "conflict"
    // The merge deleted the person it left with nobody: they come back under their id, as of the undo.
    ensurePrincipal(db, merge.fromPrincipal, at)
    // The row holds no link from before the merge, so the identity stays pinned, and no address takes it back.
    pinIdentity(db, merge.identityId, merge.fromPrincipal)
    appendIdentityDecision(db, {
      at,
      identityId: merge.identityId,
      fromPrincipal: merge.toPrincipal,
      toPrincipal: merge.fromPrincipal,
      action: "undo"
    })
    settlePerson(db, merge.toPrincipal)
    renamePrincipal(db, merge.fromPrincipal)
    return "undone"
  })
}

// An undo takes off the newest merge still on, so an identity's rows, read in order, stack its merges.
function openMerge<T extends IdentityDecision>(rows: readonly T[]): T | undefined {
  const open: T[] = []
  for (const row of rows) {
    if (row.action === "merge") open.push(row)
    else if (row.action === "undo") open.pop()
  }
  return open.at(-1)
}
