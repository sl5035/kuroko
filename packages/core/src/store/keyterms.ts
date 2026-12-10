import type { Db } from "./database"

const IN_USE = "status <> 'disconnected'"
// A person goes by the name an account in use gives them, as readPrincipal works it out, but never by a login alone or by an
// identity whose own entry is out of sight: such an identity keeps its names, which only the entry's deletion erases.
const nameOf = (person: string): string => `(SELECT n.display_name FROM identity n JOIN source_account ns ON ns.id = n.account_id
          WHERE n.principal_id = ${person} AND ns.${IN_USE} AND n.display_name IS NOT NULL AND n.display_name IS NOT n.handle
            AND NOT EXISTS (SELECT 1 FROM object_head h WHERE h.account_id = n.account_id AND h.source = n.source
                            AND h.object_id = n.external_id AND h.op <> 'upsert')
          ORDER BY n.first_seen_at, n.id LIMIT 1)`
const PEOPLE = `
  SELECT ${nameOf("i.principal_id")} AS name
  FROM identity i JOIN source_account s ON s.id = i.account_id
  WHERE s.${IN_USE} AND i.kind = 'person' AND i.last_seen_at >= ?1
  GROUP BY i.principal_id HAVING name IS NOT NULL
  ORDER BY max(i.last_seen_at) DESC, i.principal_id
  LIMIT ?2`
const OPEN_PROJECTS = `
  SELECT e.label AS name FROM entity e
  JOIN object_head h ON h.account_id = e.account_id AND h.source = e.source AND h.object_id = e.object_id
  JOIN source_event v ON v.seq = h.latest_seq JOIN source_account s ON s.id = e.account_id
  WHERE e.type = 'project' AND h.op = 'upsert' AND s.${IN_USE}
    AND json_extract(v.payload_json, '$.statusCategory') IN ('backlog', 'todo', 'started')
  ORDER BY e.label, e.id
  LIMIT ?1`
const REPOSITORIES = `
  SELECT e.label AS name FROM entity e JOIN source_account s ON s.id = e.account_id
  WHERE e.type = 'repository' AND s.${IN_USE}
    AND EXISTS (SELECT 1 FROM object_head h
                WHERE h.account_id = e.account_id AND h.source = e.source AND h.container_id = e.label AND h.op = 'upsert')
  ORDER BY e.label, e.id
  LIMIT ?1`
// An issue's entity is called by the key of its newest version, and so is its head. Each prefix's keys are walked in the index
// of keys until a live issue is met: the keys that begin `ENG-` are those from `ENG-` up to `ENG.`, the character after a hyphen.
const ISSUE_PREFIXES = `
  SELECT p.name FROM (
    SELECT DISTINCT substr(label, 1, instr(label, '-') - 1) AS name FROM entity WHERE type = 'issue' AND instr(label, '-') > 1) p
  WHERE EXISTS (SELECT 1 FROM object_head h JOIN source_account s ON s.id = h.account_id
                WHERE h.key >= p.name || '-' AND h.key < p.name || '.' AND h.kind = 'issue' AND h.op = 'upsert' AND s.${IN_USE})
  ORDER BY 1
  LIMIT ?1`

interface Named {
  name: string
}

const names = (rows: Named[]): string[] => rows.map((row) => row.name)

/**
 * The names of the people an event named at `since` or later, whoever was named last first, each by the name an account in use
 * gives them and still shows. A name that is the handle beside it to the letter is a login, and a person only logins name is left out.
 */
export function peopleNamedSince(db: Db, since: string, limit: number): string[] {
  return names(db.all<Named>(PEOPLE, since, limit))
}

/** What a person is called among the key terms: a name an account in use gives them and still shows, never a login alone. */
export function spokenName(db: Db, principalId: string): string | undefined {
  return db.get<{ name: string | null }>(`SELECT ${nameOf("?1")} AS name`, principalId)?.name ?? undefined
}

/** The titles of the projects that are open: live, of an account in use, and in the backlog, to do or started. */
export function openProjectNames(db: Db, limit: number): string[] {
  return names(db.all<Named>(OPEN_PROJECTS, limit))
}

/** The names, without their owner, of the repositories that hold a live item. */
export function repositoryNames(db: Db, limit: number): string[] {
  return names(db.all<Named>(REPOSITORIES, limit)).map((name) => name.slice(name.lastIndexOf("/") + 1))
}

/** What the keys of the live issues begin with before their hyphen, such as `ENG` of `ENG-101`. */
export function issuePrefixes(db: Db, limit: number): string[] {
  return names(db.all<Named>(ISSUE_PREFIXES, limit))
}
