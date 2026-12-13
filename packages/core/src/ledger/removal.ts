import { deleteAliases } from "../store/aliases"
import type { Db } from "../store/database"
import { accountEntityIds } from "../store/entities"
import { deleteIdentityDecisions } from "../store/identityDecisions"
import { accountIdentities, deleteIdentity, settlePerson, type IdentityRef } from "../store/people"
import { eraseEntity } from "./erasure"

/**
 * The most one step of an account's removal takes of the timeline, of one kind only: an entity and a person cost by their names, each
 * part of which rewrites a page of the index of name parts.
 */
export const TIMELINE_STEP = { entities: 2, identities: 4 } as const

/** What one step of a removal took of the timeline. */
export interface TimelineStep {
  /** Whether it found anything to take: when not, the timeline holds nothing of the account any more. */
  taken: boolean
  /** The ids of the subjects whose facts changed with it, each once, in order. */
  subjectIds: string[]
}

/**
 * Takes the next part of what the timeline holds of an account on its way out: its entities, with what was said of them, then its
 * people.
 */
export function removeTimelineStep(db: Db, accountId: string): TimelineStep {
  return db.transaction(() => {
    const entities = accountEntityIds(db, accountId, TIMELINE_STEP.entities)
    for (const id of entities) eraseEntity(db, id)
    if (entities.length > 0) return { taken: true, subjectIds: entities.toSorted() }
    const identities = accountIdentities(db, accountId, TIMELINE_STEP.identities)
    for (const identity of identities) removeIdentity(db, identity)
    return { taken: identities.length > 0, subjectIds: [] }
  })
}

/** Takes an identity away with its names and what the user decided of it, and the person with it when no source knows them any more. */
function removeIdentity(db: Db, { id, principalId }: IdentityRef): void {
  deleteAliases(db, "identity", id)
  deleteIdentityDecisions(db, id)
  deleteIdentity(db, id)
  // A person who is still known is named again from the identities that are left: the name was a copy, and said not whose.
  settlePerson(db, principalId)
}
