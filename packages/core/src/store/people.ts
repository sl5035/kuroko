import { deleteAliases, hasAliases } from "./aliases"
import type { Db } from "./database"

/** A person as one account of one source knows them, and the person that is. */
export interface IdentityRef {
  id: string
  principalId: string
}

export type IdentityKind = "person" | "bot" | "unknown"

export type LinkMethod = "alone" | "source_id" | "email" | "noreply" | "user"

/** A person as one account of one source knows them. */
export interface Identity {
  id: string
  accountId: string
  source: string
  /** The source's own id for the person, in the form every event names them by. */
  externalId: string
  handle: string | null
  displayName: string | null
  /** The address other identities may be joined by: lower case, and null unless the source vouches for one that names a person. */
  emailNorm: string | null
  kind: IdentityKind
  principalId: string
  /** How the identity came to its person; `alone` when the person was made for it. */
  linkMethod: LinkMethod
  pinned: boolean
  /** The earliest and the latest moment of an event that names the identity, by the source's clock. */
  firstSeenAt: string
  lastSeenAt: string
}

/** One person. */
export interface Principal {
  id: string
  /** What an account in use calls the person, worked out at each read; null while no source has named any of their identities. */
  displayName: string | null
  isSelf: boolean
  createdAt: string
}

/** An identity nothing is known of but that an event names it. */
export interface NewIdentity {
  id: string
  accountId: string
  source: string
  externalId: string
  /** The id of the person that is made for it. */
  principalId: string
  at: string
}

/** What a person's own event says of an identity. */
export type IdentityNames = Pick<Identity, "handle" | "displayName" | "emailNorm" | "kind">

type IdentityRow = Omit<Identity, "pinned"> & { pinned: number }

// What the identity `i` holds, with what its source called it only while its account `s` is in use.
const IDENTITY_COLUMNS = `i.id, i.account_id AS accountId, i.source, i.external_id AS externalId,
  CASE WHEN s.status <> 'disconnected' THEN i.handle END AS handle,
  CASE WHEN s.status <> 'disconnected' THEN i.display_name END AS displayName,
  CASE WHEN s.status <> 'disconnected' THEN i.email_norm END AS emailNorm,
  i.kind, i.principal_id AS principalId, i.link_method AS linkMethod, i.pinned, i.first_seen_at AS firstSeenAt,
  i.last_seen_at AS lastSeenAt`
// The people whose identity, in an account that is in use, a condition on `i` picks out: an identity never finds itself.
const PEOPLE_WHERE = `SELECT DISTINCT i.principal_id AS id FROM identity i JOIN source_account s ON s.id = i.account_id
  WHERE s.status <> 'disconnected' AND i.id <> ?1 AND`
// What the person `p` is called: the name of the identity seen first, one whose name is more than its handle before one whose
// name is its handle, and never the name of an identity whose account is on its way out.
const NAME_OF_P = `SELECT i.display_name FROM identity i JOIN source_account s ON s.id = i.account_id
  WHERE i.principal_id = p.id AND i.display_name IS NOT NULL AND s.status <> 'disconnected'
  ORDER BY coalesce(i.display_name = i.handle, 0), i.first_seen_at, i.id LIMIT 1`

/** An identity, with no handle, name or address while its account is on its way out: a person's name is read through `readPrincipal`. */
export function readIdentity(db: Db, id: string): Identity | undefined {
  const row = db.get<IdentityRow>(
    `SELECT ${IDENTITY_COLUMNS} FROM identity i JOIN source_account s ON s.id = i.account_id WHERE i.id = ?`,
    id
  )
  return row === undefined ? undefined : { ...row, pinned: row.pinned === 1 }
}

/** A person, named as the accounts in use name them: the copy of the name in the table can be behind an account's removal. */
export function readPrincipal(db: Db, id: string): Principal | undefined {
  const row = db.get<Omit<Principal, "isSelf"> & { isSelf: number }>(
    `SELECT p.id, (${NAME_OF_P}) AS displayName, p.is_self AS isSelf, p.created_at AS createdAt FROM principal p WHERE p.id = ?`,
    id
  )
  return row === undefined ? undefined : { ...row, isSelf: row.isSelf === 1 }
}

/** A person's identities in accounts in use, first seen first, then by id. */
export function identitiesInUse(db: Db, principalId: string): Identity[] {
  return db
    .all<IdentityRow>(
      `SELECT ${IDENTITY_COLUMNS} FROM identity i JOIN source_account s ON s.id = i.account_id
       WHERE i.principal_id = ? AND s.status <> 'disconnected' ORDER BY i.first_seen_at, i.id`,
      principalId
    )
    .map((row) => ({ ...row, pinned: row.pinned === 1 }))
}

/** Makes sure a person's row is there: one that is keeps its row as it is. */
export function ensurePrincipal(db: Db, id: string, at: string): void {
  db.run("INSERT INTO principal (id, created_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING", id, at)
}

/**
 * Stores an identity that has no name yet, and the person made for it unless that person is still there: one whom another
 * identity joined outlives the removal of this identity's account, and takes the identity back.
 */
export function insertIdentity(db: Db, { id, accountId, source, externalId, principalId, at }: NewIdentity): void {
  ensurePrincipal(db, principalId, at)
  db.run(
    `INSERT INTO identity (id, account_id, source, external_id, kind, principal_id, link_method, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, 'unknown', ?, 'alone', ?, ?)`,
    id,
    accountId,
    source,
    externalId,
    principalId,
    at,
    at
  )
}

/** Widens the stretch of time an identity was seen in, so that it holds `at`. */
export function markSeen(db: Db, id: string, at: string): void {
  db.run(
    `UPDATE identity SET first_seen_at = min(first_seen_at, ?2), last_seen_at = max(last_seen_at, ?2)
     WHERE id = ?1 AND (first_seen_at > ?2 OR last_seen_at < ?2)`,
    id,
    at
  )
}

/** Stores what a person's own event says of an identity, in place of what the one before it said. */
export function describeIdentity(db: Db, id: string, { handle, displayName, emailNorm, kind }: IdentityNames): void {
  db.run(
    "UPDATE identity SET handle = ?, display_name = ?, email_norm = ?, kind = ? WHERE id = ?",
    handle,
    displayName,
    emailNorm,
    kind,
    id
  )
}

/**
 * Whether automatic linking may move an identity: its person was made for it, nobody pinned it, nobody else joined that person,
 * and the user has said nothing of that person, neither a name nor that it is them.
 */
export function standsAlone(db: Db, { id, principalId, linkMethod, pinned }: Identity): boolean {
  if (linkMethod !== "alone" || pinned || hasAliases(db, "principal", principalId)) return false
  const held = db.get(
    `SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM identity WHERE principal_id = ?1 AND id <> ?2)
       OR EXISTS (SELECT 1 FROM principal WHERE id = ?1 AND is_self = 1)`,
    principalId,
    id
  )
  return held === undefined
}

/** The people who have another identity with this address, in an account that is in use. */
export function peopleWithEmail(db: Db, identityId: string, emailNorm: string): string[] {
  return people(db, "i.email_norm = ?2", identityId, emailNorm)
}

/** The people one of whose identities, in an account that is in use, has this address: lower case, as the calendar's rows hold it. */
export function peopleWithAddress(db: Db, emailNorm: string): string[] {
  // No identity's id is empty, so no identity is left out.
  return people(db, "i.email_norm = ?2", "", emailNorm)
}

/** The people who have another identity of a source under this id of the source's own, in an account that is in use. */
export function peopleWithExternalId(db: Db, identityId: string, source: string, externalId: string): string[] {
  return people(db, "i.source = ?2 AND i.external_id = ?3", identityId, source, externalId)
}

/** The people who have another identity of a source under this handle, whatever its case, in an account that is in use. */
export function peopleWithHandle(db: Db, identityId: string, source: string, handle: string): string[] {
  return people(db, "i.source = ?2 AND lower(i.handle) = lower(?3)", identityId, source, handle)
}

/** Moves an identity that stands alone to another person, and deletes the person that was made for it, who has nobody left. */
export function joinPerson(db: Db, identity: Identity, principalId: string, method: Exclude<LinkMethod, "alone">): void {
  db.run("UPDATE identity SET principal_id = ?, link_method = ? WHERE id = ?", principalId, method, identity.id)
  deletePrincipal(db, identity.principalId)
}

/** Moves an identity to a person as the user decided: pinned, so that automatic linking never moves it again. */
export function pinIdentity(db: Db, id: string, principalId: string): void {
  db.run("UPDATE identity SET principal_id = ?, link_method = 'user', pinned = 1 WHERE id = ?", principalId, id)
}

/** Stores a person's name again, as their identities in the accounts in use give it: none when none of those has a name. */
export function renamePrincipal(db: Db, principalId: string): void {
  db.run(`UPDATE principal AS p SET display_name = (${NAME_OF_P}) WHERE p.id = ?`, principalId)
}

/** Erases what a source said of an identity: its names here and its address. The row stays, as the record that the id was seen. */
export function eraseIdentityNames(db: Db, id: string): void {
  db.run("UPDATE identity SET handle = NULL, display_name = NULL, email_norm = NULL WHERE id = ?", id)
}

/** Some of the identities an account holds, at most `limit`, in no order: for a removal, which takes them a few at a time. */
export function accountIdentities(db: Db, accountId: string, limit: number): IdentityRef[] {
  return db.all<IdentityRef>("SELECT id, principal_id AS principalId FROM identity WHERE account_id = ? LIMIT ?", accountId, limit)
}

/** Deletes an identity's own row, and not its names, which refer to nothing and go first, by the caller. */
export function deleteIdentity(db: Db, id: string): void {
  db.run("DELETE FROM identity WHERE id = ?", id)
}

/** Whether any source still knows the person. */
export function hasIdentity(db: Db, principalId: string): boolean {
  return db.get("SELECT 1 AS found FROM identity WHERE principal_id = ? LIMIT 1", principalId) !== undefined
}

/** Deletes a person's own row, which the table refuses while an identity still names the person. */
export function deletePrincipal(db: Db, id: string): void {
  db.run("DELETE FROM principal WHERE id = ?", id)
}

/** Names a person again from the identities they have, or deletes them, with the names the user gave them, when they have none. */
export function settlePerson(db: Db, principalId: string): void {
  // Even an identity of an account on its way out keeps them: the table refuses the delete, and the removal settles them later.
  if (hasIdentity(db, principalId)) return renamePrincipal(db, principalId)
  // The names the user gave them have no reference to the person, so they go first.
  deleteAliases(db, "principal", principalId)
  deletePrincipal(db, principalId)
}

function people(db: Db, condition: string, ...params: string[]): string[] {
  return db.all<{ id: string }>(`${PEOPLE_WHERE} ${condition} ORDER BY 1`, ...params).map((row) => row.id)
}
