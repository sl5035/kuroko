import type { Db } from "./database"
import type { EntityType } from "./entities"
import type { ObjectRef } from "./events"

export type AliasTarget = "principal" | "identity" | "entity"

export type AliasKind = "key" | "name" | "given" | "handle" | "title" | "phrase"

/** One name that code read from a source: of a person as one source knows them, or of a thing a fact can be about. */
export interface NewAlias {
  targetKind: AliasTarget
  /** The id of the person, the identity or the entity, by the kind of the target. */
  targetId: string
  /** The name as it is written. */
  alias: string
  kind: AliasKind
}

/** What a name refers to: a person, whichever of their identities carries the name, or a thing a fact can be about. */
export type NameMatch = { kind: "person"; principalId: string } | { kind: "entity"; entityId: string; type: EntityType }

interface MatchRow {
  kind: NameMatch["kind"]
  id: string
  type: EntityType | null
}

const IN_USE = "status <> 'disconnected'"
// Whether the account of the claim `c` is on its way out.
const CLAIM_GOING = "EXISTS (SELECT 1 FROM source_account cs WHERE cs.id = c.account_id AND cs.status = 'disconnected')"
// A topic has no account, and is found as it is read: while an account in use speaks of it, or no account on its way out does.
const TOPIC_READ = `(EXISTS (SELECT 1 FROM claim c WHERE c.subject_id = e.id AND NOT ${CLAIM_GOING})
    OR NOT EXISTS (SELECT 1 FROM claim c WHERE c.subject_id = e.id AND ${CLAIM_GOING}))`
// One arm for each kind of target, each found through the index on the folded name, and a topic by its claims' questions too. A person
// reached through two identities comes once. A question's claim of an account in use speaks of its topic, so the topic is read.
const RESOLVE = `
  SELECT 'person' AS kind, i.principal_id AS id, NULL AS type
  FROM alias a INDEXED BY alias_norm JOIN identity i ON i.id = a.target_id JOIN source_account s ON s.id = i.account_id
  WHERE a.alias_norm = ?1 AND a.target_kind = 'identity' AND s.${IN_USE}
  UNION
  SELECT 'person', a.target_id, NULL
  FROM alias a INDEXED BY alias_norm
  WHERE a.alias_norm = ?1 AND a.target_kind = 'principal' AND EXISTS (
    SELECT 1 FROM identity i JOIN source_account s ON s.id = i.account_id WHERE i.principal_id = a.target_id AND s.${IN_USE}
  )
  UNION
  SELECT 'entity', e.id, e.type
  FROM alias a INDEXED BY alias_norm JOIN entity e ON e.id = a.target_id LEFT JOIN source_account s ON s.id = e.account_id
  WHERE a.alias_norm = ?1 AND a.target_kind = 'entity' AND CASE WHEN e.account_id IS NULL THEN ${TOPIC_READ} ELSE s.${IN_USE} END
    AND (a.claim_id IS NULL OR NOT EXISTS (SELECT 1 FROM claim c WHERE c.id = a.claim_id AND ${CLAIM_GOING}))
  UNION
  SELECT 'entity', e.id, e.type
  FROM decision_question q INDEXED BY decision_question_name JOIN claim c ON c.id = q.claim_id JOIN entity e ON e.id = c.subject_id
  WHERE q.question_norm = ?1 AND q.names = 1 AND e.type = 'topic' AND NOT ${CLAIM_GOING}
  ORDER BY 1 DESC, 2`
// A person's names: their identities' in accounts in use, first seen first, then the user's while such an account knows them.
const NAMES_OF_PERSON = `
  SELECT 0 AS arm, i.first_seen_at AS seen, i.id AS target, a.rowid AS written, a.alias, a.alias_norm AS folded
  FROM identity i JOIN source_account s ON s.id = i.account_id JOIN alias a ON a.target_kind = 'identity' AND a.target_id = i.id
  WHERE i.principal_id = ?1 AND s.${IN_USE}
  UNION ALL
  SELECT 1, '', '', a.rowid, a.alias, a.alias_norm
  FROM alias a
  WHERE a.target_kind = 'principal' AND a.target_id = ?1 AND EXISTS (
    SELECT 1 FROM identity i JOIN source_account s ON s.id = i.account_id WHERE i.principal_id = ?1 AND s.${IN_USE}
  )
  ORDER BY 1, 2, 3, 4`

/**
 * A name as it is compared: in lower case, without accents, and with one space for every run of anything that is no letter,
 * digit or `#`. Both the rows of `alias` and what is looked up go through it, so `ENG-101` and `eng 101` are one name.
 */
export function foldName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .trim()
}

/** Stores a name that code read, unless its target already goes by it or nothing is left of it once folded; says whether it did. */
export function addAlias(db: Db, { targetKind, targetId, alias, kind }: NewAlias): boolean {
  const folded = foldName(alias)
  if (folded === "") return false
  return (
    db.run(
      `INSERT INTO alias (target_kind, target_id, alias, alias_norm, kind, origin) VALUES (?, ?, ?, ?, ?, 'code')
       ON CONFLICT (target_kind, target_id, alias_norm) DO NOTHING`,
      targetKind,
      targetId,
      alias,
      folded,
      kind
    ).changes === 1
  )
}

/** Whether a target goes by any name. */
export function hasAliases(db: Db, targetKind: AliasTarget, targetId: string): boolean {
  return db.get("SELECT 1 AS found FROM alias WHERE target_kind = ? AND target_id = ? LIMIT 1", targetKind, targetId) !== undefined
}

/** Deletes every name of one target, and returns how many it had. */
export function deleteAliases(db: Db, targetKind: AliasTarget, targetId: string): number {
  return db.run("DELETE FROM alias WHERE target_kind = ? AND target_id = ?", targetKind, targetId).changes
}

/**
 * Deletes, before those claims go, the names a model proposed from the claims read from one object, and returns how many:
 * nothing ties a name to its claim, whose id holds a hash of what the claim said.
 */
export function deleteAliasesReadFrom(db: Db, { accountId, source, objectId }: ObjectRef): number {
  return db.run(
    "DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE account_id = ? AND source = ? AND object_id = ?)",
    accountId,
    source,
    objectId
  ).changes
}

/** Deletes, before those claims go, the names a model proposed from the claims of the readings named, and returns how many. */
export function deleteAliasesReadFromRuns(db: Db, derivationIds: readonly string[]): number {
  return db.run(
    "DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE derivation_id IN (SELECT value FROM json_each(?)))",
    JSON.stringify(derivationIds)
  ).changes
}

/** Deletes, before the subject goes, the names a model proposed from the claims about it, whoever made them, and returns how many. */
export function deleteAliasesReadAbout(db: Db, subjectId: string): number {
  return db.run("DELETE FROM alias WHERE claim_id IN (SELECT id FROM claim WHERE subject_id = ?)", subjectId).changes
}

/**
 * Everything a name names, by its folded form and nothing looser: each person and each thing once, people first, and nothing of
 * an account that is on its way out. A name of two things gives both, and a caller takes a name as resolved only when it gives one.
 */
export function resolveName(db: Db, name: string): NameMatch[] {
  const folded = foldName(name)
  if (folded === "") return []
  return db
    .all<MatchRow>(RESOLVE, folded)
    .map(({ kind, id, type }) => (kind === "entity" && type !== null ? { kind, entityId: id, type } : { kind: "person", principalId: id }))
}

/** Every name a person goes by in the accounts in use, as written: their identities' names and the names the user gave, each once. */
export function personNames(db: Db, principalId: string): string[] {
  const names = new Map<string, string>()
  for (const { alias, folded } of db.all<{ alias: string; folded: string }>(NAMES_OF_PERSON, principalId)) {
    if (!names.has(folded)) names.set(folded, alias)
  }
  return [...names.values()]
}
