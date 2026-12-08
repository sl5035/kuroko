import { type MethodResult, RpcError } from "@kuroko/protocol"
import { isoTime } from "../ingest/encoding"
import { mergePeople, mergesInForce, undoMerge } from "../ledger/merges"
import { suggestPeople } from "../ledger/suggestions"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { identitiesInUse, readIdentity, readPrincipal, type Identity } from "../store/people"
import type { ServiceHandlers } from "./rpc"

type Merge = MethodResult<"people.list">["merges"][number]

/** The methods that list who may be one person and the merges an undo can take back, merge two people and undo a merge. */
export function peopleHandlers({
  db,
  clock,
  logger
}: {
  db: Db
  clock: Clock
  logger: Logger
}): Pick<ServiceHandlers, "people.list" | "people.merge" | "people.undo"> {
  return {
    "people.list"() {
      const suggestions = suggestPeople(db).map(({ principalId, intoPrincipalId }) => {
        return { person: shownPerson(db, principalId), into: shownPerson(db, intoPrincipalId) }
      })
      const merges = mergesInForce(db).flatMap(({ seq, at, identityId, toPrincipal }) => {
        const identity = readIdentity(db, identityId)
        // Read in one turn with the merges, so the identity is there: only the type cannot say so.
        return identity === undefined ? [] : [{ decision: seq, at, identity: shownIdentity(identity), into: shownPerson(db, toPrincipal) }]
      })
      return { suggestions, merges }
    },
    "people.merge"({ personId, intoPersonId }) {
      const moved = mergePeople(db, personId, intoPersonId, isoTime(clock.now()))
      if (moved === undefined) {
        throw new RpcError("not_found", `person ${personId} or person ${intoPersonId} has no identity in an account in use`)
      }
      logger.info("people", "merged", { identities: moved.length })
      return {}
    },
    "people.undo"({ decision }) {
      const outcome = undoMerge(db, decision, isoTime(clock.now()))
      if (outcome === "not_found") {
        throw new RpcError("not_found", `no decision numbered ${decision} is about an identity of an account in use`)
      }
      if (outcome === "conflict") {
        throw new RpcError("conflict", `decision ${decision} is no merge an undo can take back now, as people.list gives them`)
      }
      logger.info("people", "merge_undone", { decision })
      return {}
    }
  }
}

/** A person as the methods show them: called as a read calls them, with their identities in the accounts in use. */
function shownPerson(db: Db, id: string): Merge["into"] {
  return { personId: id, name: readPrincipal(db, id)?.displayName ?? null, identities: identitiesInUse(db, id).map(shownIdentity) }
}

function shownIdentity({ id, source, displayName, handle }: Identity): Merge["identity"] {
  return { identityId: id, source, name: displayName, handle }
}
