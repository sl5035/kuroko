import type { Db } from "./database"

/** What a row says the user did: `merge` and `undo` are written, and `split` is the table's own, which nothing writes. */
export type DecisionAction = "merge" | "split" | "undo"

/** One row of what the user decided about who is who: an identity moved from one person to another. */
export interface IdentityDecision {
  seq: number
  /** This installation's time of the decision. */
  at: string
  identityId: string
  fromPrincipal: string
  toPrincipal: string
  action: DecisionAction
}

/** A decision about an identity of an account in use, with the person the identity is with now. */
export interface DecisionInUse extends IdentityDecision {
  principalId: string
}

const DECISION_COLUMNS =
  "d.seq, d.at, d.identity_id AS identityId, d.from_principal AS fromPrincipal, d.to_principal AS toPrincipal, d.action"
// The rows about identities still there, of accounts in use: a row refers to nothing, so one whose identity is gone joins none.
const DECISIONS_IN_USE = `FROM identity_decision d JOIN identity i ON i.id = d.identity_id JOIN source_account s ON s.id = i.account_id
  WHERE s.status <> 'disconnected'`

/** Stores a decision and returns its number: numbers grow, and none is given twice, even after rows are deleted. */
export function appendIdentityDecision(db: Db, decision: Omit<IdentityDecision, "seq">): number {
  return db.run(
    "INSERT INTO identity_decision (at, identity_id, from_principal, to_principal, action) VALUES (?, ?, ?, ?, ?)",
    decision.at,
    decision.identityId,
    decision.fromPrincipal,
    decision.toPrincipal,
    decision.action
  ).lastInsertRowid
}

/** The decision of that number, or undefined when there is none or its identity is gone or of an account on its way out. */
export function readIdentityDecision(db: Db, seq: number): DecisionInUse | undefined {
  return db.get<DecisionInUse>(`SELECT ${DECISION_COLUMNS}, i.principal_id AS principalId ${DECISIONS_IN_USE} AND d.seq = ?`, seq)
}

/** The decisions about an identity, oldest first: none for one nobody decided anything about, or of an account on its way out. */
export function decisionsAbout(db: Db, identityId: string): IdentityDecision[] {
  return db.all<IdentityDecision>(`SELECT ${DECISION_COLUMNS} ${DECISIONS_IN_USE} AND d.identity_id = ? ORDER BY d.seq`, identityId)
}

/** Every decision about an identity of an account in use, oldest first. */
export function decisionsInUse(db: Db): DecisionInUse[] {
  return db.all<DecisionInUse>(`SELECT ${DECISION_COLUMNS}, i.principal_id AS principalId ${DECISIONS_IN_USE} ORDER BY d.seq`)
}

/** Deletes every decision about an identity, and returns how many there were. */
export function deleteIdentityDecisions(db: Db, identityId: string): number {
  return db.run("DELETE FROM identity_decision WHERE identity_id = ?", identityId).changes
}
