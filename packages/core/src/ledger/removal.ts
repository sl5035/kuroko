import { deleteAliases } from "../store/aliases"
import { accountClaimObjects } from "../store/claims"
import type { Db } from "../store/database"
import { accountEntityIds } from "../store/entities"
import { deleteAccountExtractionRuns } from "../store/extractionRuns"
import { accountIdentities, deleteIdentity, deletePrincipal, forgetUnsharedName, hasIdentity, type IdentityRef } from "../store/people"
import { eraseEntity, eraseTimelineOf } from "./erasure"

/**
 * The most one step of an account's removal takes of the timeline, of one kind and of no second: an entity and a person
 * cost by their names, each part of which the index of name parts rewrites a page for, and an object by the keys folded again.
 */
export const TIMELINE_STEP = { entities: 2, objects: 2, identities: 4, extractionRuns: 100 } as const

/** What one step of a removal took of the timeline. */
export interface TimelineStep {
  /** Whether it found anything to take: when not, the timeline holds nothing of the account any more. */
  taken: boolean
  /** The ids of the subjects whose facts changed with it, each once, in order. */
  subjectIds: string[]
}

/**
 * Takes the next part of what the timeline holds of an account on its way out, at this installation's time `at`: its
 * entities, then what its other objects said of the subjects of others, then its people, then the notes of its extractions.
 */
export function removeTimelineStep(db: Db, accountId: string, at: string): TimelineStep {
  return db.transaction(() => {
    const entities = accountEntityIds(db, accountId, TIMELINE_STEP.entities)
    for (const id of entities) eraseEntity(db, id)
    if (entities.length > 0) return { taken: true, subjectIds: entities.toSorted() }
    // With its entities gone, what the account's claims still speak of is a topic or another account's item.
    const objects = accountClaimObjects(db, accountId, TIMELINE_STEP.objects)
    const subjects = new Set(objects.flatMap((object) => eraseTimelineOf(db, object, at)))
    if (objects.length > 0) return { taken: true, subjectIds: [...subjects].sort() }
    const identities = accountIdentities(db, accountId, TIMELINE_STEP.identities)
    for (const identity of identities) removeIdentity(db, identity)
    if (identities.length > 0) return { taken: true, subjectIds: [] }
    return { taken: deleteAccountExtractionRuns(db, accountId, TIMELINE_STEP.extractionRuns) > 0, subjectIds: [] }
  })
}

/** Takes an identity away with its names, and the person with it when no source knows them any more. */
function removeIdentity(db: Db, { id, principalId }: IdentityRef): void {
  deleteAliases(db, "identity", id)
  deleteIdentity(db, id)
  // A person who is still known keeps a name only if an identity that is left carries it: the name is a copy, and says not whose.
  if (hasIdentity(db, principalId)) return forgetUnsharedName(db, principalId)
  // The names the user gave them have no reference to the person, so they go first.
  deleteAliases(db, "principal", principalId)
  deletePrincipal(db, principalId)
}
