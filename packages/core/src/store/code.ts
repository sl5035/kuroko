import fs from "node:fs"
import { errorFields, type Logger } from "../platform/logger"
import { openDatabase, truncateLog, type Db } from "./database"
import type { Visibility } from "./events"

/** One repository of an account, by the ids its source gives. */
export interface RepositoryRef {
  accountId: string
  repositoryId: string
}

/** The newest commit of a repository's main branch, and what it takes to name and open a file of it. */
export interface CodeHead {
  /** The owner and the repository, as in `tallybrook/ledger-service`. */
  name: string
  /** The repository's own address, with no slash at its end. */
  url: string
  visibility: Visibility
  branch: string
  commit: string
  committedAt: string
}

/** The code of one repository as it can be searched: every text file of one commit. */
export interface CodeCopy extends RepositoryRef, CodeHead {
  /** The copy's number in the file that holds it. */
  id: number
}

/** How the copy of one repository stands. */
export interface CodeStanding extends RepositoryRef {
  /** When the commit it holds was made; null until a first copy is whole. */
  committedAt: string | null
  files: number
  /** When its source was last asked and nothing newer was left to read; null until then. */
  checkedAt: string | null
  /** How many files of a newer commit are read, and of how many; null while none is being read. */
  reading: { done: number; total: number } | null
  /** Why the last read of it failed, as a short code; null when it did not. */
  error: string | null
}

/** A file of a commit, by the id its source gives its content. */
export interface CodeFile {
  path: string
  blob: string
}

/** Lines of a file of a copy, by what an answer that cites them keeps. */
export interface CodeLines extends RepositoryRef {
  /** The id of the file's content: once the file has changed, no copy holds it. */
  blob: string
  from: number
  to: number
}

/** Lines of code as an answer shows them. */
export interface OpenedCode {
  title: string
  url: string
  text: string
  committedAt: string
  visibility: Visibility
}

/** The id lines of code are cited and recorded by, where a chunk has its own: it names no path, which is a source's own text. */
export function codeId({ accountId, repositoryId, blob, from, to }: CodeLines): string {
  return `code:${accountId}:${repositoryId}:${blob}:${from}-${to}`
}

const CODE_ID = /^code:([^:]+):([^:]+):([0-9a-f]+):(\d{1,9})-(\d{1,9})$/

/** The lines an id of `codeId`'s names; undefined for any other id. */
export function codeOf(id: string): CodeLines | undefined {
  const [, accountId, repositoryId, blob, from, to] = CODE_ID.exec(id) ?? []
  if (accountId === undefined || repositoryId === undefined || blob === undefined) return undefined
  return { accountId, repositoryId, blob, from: Number(from), to: Number(to) }
}

/** The address of lines of a file as they stood at a commit: it goes on showing them whatever is committed later. */
export function codeUrl({ url, commit }: Pick<CodeHead, "url" | "commit">, path: string, from: number, to: number): string {
  const named = path.split("/").map(encodeURIComponent).join("/")
  // A page written in Markdown is shown as a page unless it is asked for as text, and a page has no lines to go to.
  const plain = /\.(?:md|mdx|markdown|rst)$/i.test(path) ? "?plain=1" : ""
  return `${url}/blob/${commit}/${named}${plain}#L${from}${to > from ? `-L${to}` : ""}`
}

/** Lines of code by what a person reads: the path, and the first and the last line. */
export function codeTitle(path: string, from: number, to: number): string {
  return `${path}:${from}${to > from ? `-${to}` : ""}`
}

/** The copies of the code the user's sources hold, in a file of their own. */
export interface CodeStore {
  /** Which of these contents are not held yet, each once. */
  missing(ref: RepositoryRef, blobs: readonly string[]): string[]
  /** Keeps the contents read so far; a `text` of null is a file that is no text, which is not asked for again. */
  keep(ref: RepositoryRef, contents: readonly { blob: string; text: string | null }[]): void
  /** Notes how far the reading of a commit has got. */
  reading(ref: RepositoryRef, progress: { done: number; total: number }): void
  /** Makes one commit the copy that is searched, all at once, and drops every content no file of it has. Every content must be held. */
  install(ref: RepositoryRef, head: CodeHead, files: readonly CodeFile[], at: string): void
  /** Notes that the source holds nothing newer than the copy. */
  checked(ref: RepositoryRef, at: string): void
  failed(ref: RepositoryRef, error: string): void
  /** The copies that can be searched now, by name. */
  copies(): CodeCopy[]
  standings(accountId: string): CodeStanding[]
  /** The lines as a copy still holds them; undefined once their file has changed or gone. */
  open(lines: CodeLines): OpenedCode | undefined
  /** Erases every copy but those of the repositories named, and says how many went. */
  keepOnly(refs: readonly RepositoryRef[]): number
  close(): void
}

// Raised with any change to the tables below: a file of another version is emptied, and its copies are read again.
const SCHEMA_VERSION = 1
const SCHEMA = `
CREATE TABLE repository (
  id INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  repository_id TEXT NOT NULL,
  name TEXT,
  url TEXT,
  visibility TEXT,
  branch TEXT,
  commit_id TEXT,
  committed_at TEXT,
  checked_at TEXT,
  reading_done INTEGER,
  reading_total INTEGER,
  error TEXT,
  UNIQUE (account_id, repository_id)
) STRICT;

CREATE TABLE blob (
  id INTEGER PRIMARY KEY,
  repository INTEGER NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  sha TEXT NOT NULL,
  text TEXT,
  UNIQUE (repository, sha)
) STRICT;

CREATE TABLE file (
  repository INTEGER NOT NULL REFERENCES repository(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  blob INTEGER NOT NULL,
  PRIMARY KEY (repository, path)
) STRICT, WITHOUT ROWID;

PRAGMA user_version = ${SCHEMA_VERSION};
`
// A file that is no text has a row, so that its content is not asked for again, and is never counted or searched.
const FILE_COUNT = "(SELECT count(*) FROM file f JOIN blob b ON b.id = f.blob WHERE f.repository = r.id AND b.text IS NOT NULL)"

/** Opens the file that holds the copies of code, making it anew when it cannot be read: everything in it can be read again. */
export function openCodeStore({ file, logger }: { file: string; logger: Logger }): CodeStore {
  try {
    return codeStore(openCurrent(file, logger))
  } catch (err) {
    logger.warn("store", "code_file_replaced", errorFields(err))
    for (const part of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(part, { force: true })
    return codeStore(openCurrent(file, logger))
  }
}

function openCurrent(file: string, logger: Logger): Db {
  const db = openDatabase({ file, vecExtensionPath: null, logger })
  try {
    if (db.get<{ version: number }>("SELECT user_version AS version FROM pragma_user_version")?.version !== SCHEMA_VERSION) {
      db.transaction(() => db.exec(`DROP TABLE IF EXISTS file; DROP TABLE IF EXISTS blob; DROP TABLE IF EXISTS repository; ${SCHEMA}`))
    }
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function codeStore(db: Db): CodeStore {
  function rowOf({ accountId, repositoryId }: RepositoryRef): number {
    db.run("INSERT INTO repository (account_id, repository_id) VALUES (?, ?) ON CONFLICT DO NOTHING", accountId, repositoryId)
    const sql = "SELECT id FROM repository WHERE account_id = ? AND repository_id = ?"
    return db.get<{ id: number }>(sql, accountId, repositoryId)?.id ?? 0
  }

  return {
    missing(ref, blobs) {
      return db
        .all<{ sha: string }>(
          `SELECT DISTINCT value AS sha FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM blob WHERE repository = ? AND sha = value)`,
          JSON.stringify(blobs),
          rowOf(ref)
        )
        .map(({ sha }) => sha)
    },
    keep(ref, contents) {
      db.transaction(() => {
        const repository = rowOf(ref)
        for (const { blob, text } of contents) {
          db.run("INSERT INTO blob (repository, sha, text) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", repository, blob, text)
        }
      })
    },
    reading(ref, { done, total }) {
      db.run("UPDATE repository SET reading_done = ?, reading_total = ?, error = NULL WHERE id = ?", done, total, rowOf(ref))
    },
    install(ref, { name, url, visibility, branch, commit, committedAt }, files, at) {
      db.transaction(() => {
        const repository = rowOf(ref)
        db.run("DELETE FROM file WHERE repository = ?", repository)
        for (const { path, blob } of files) {
          db.run("INSERT INTO file SELECT ?1, ?2, id FROM blob WHERE repository = ?1 AND sha = ?3", repository, path, blob)
        }
        db.run("DELETE FROM blob WHERE repository = ?1 AND id NOT IN (SELECT blob FROM file WHERE repository = ?1)", repository)
        db.run(
          `UPDATE repository SET name = ?, url = ?, visibility = ?, branch = ?, commit_id = ?, committed_at = ?, checked_at = ?,
             reading_done = NULL, reading_total = NULL, error = NULL WHERE id = ?`,
          ...[name, url, visibility, branch, commit, committedAt, at, repository]
        )
      })
    },
    checked(ref, at) {
      db.run("UPDATE repository SET checked_at = ?, error = NULL WHERE id = ?", at, rowOf(ref))
    },
    failed(ref, error) {
      db.run("UPDATE repository SET reading_done = NULL, reading_total = NULL, error = ? WHERE id = ?", error, rowOf(ref))
    },
    copies: () =>
      db.all<CodeCopy>(
        `SELECT id, account_id AS accountId, repository_id AS repositoryId, name, url, visibility, branch, commit_id AS "commit",
           committed_at AS committedAt FROM repository WHERE commit_id IS NOT NULL ORDER BY name, id`
      ),
    standings: (accountId) =>
      db
        .all<Omit<CodeStanding, "reading"> & { done: number | null; total: number | null }>(
          `SELECT r.account_id AS accountId, r.repository_id AS repositoryId, r.committed_at AS committedAt, ${FILE_COUNT} AS files,
             r.checked_at AS checkedAt, r.reading_done AS done, r.reading_total AS total, r.error
           FROM repository r WHERE r.account_id = ? ORDER BY r.name, r.id`,
          accountId
        )
        .map(({ done, total, ...standing }) => ({ ...standing, reading: done === null || total === null ? null : { done, total } })),
    open({ accountId, repositoryId, blob, from, to }) {
      const found = db.get<CodeHead & { path: string; text: string }>(
        `SELECT f.path, b.text, r.name, r.url, r.visibility, r.branch, r.commit_id AS "commit", r.committed_at AS committedAt
         FROM repository r JOIN blob b ON b.repository = r.id JOIN file f ON f.repository = r.id AND f.blob = b.id
         WHERE r.account_id = ? AND r.repository_id = ? AND r.commit_id IS NOT NULL AND b.sha = ? AND b.text IS NOT NULL
         ORDER BY f.path LIMIT 1`,
        accountId,
        repositoryId,
        blob
      )
      if (found === undefined) return undefined
      const { path, text, committedAt, visibility } = found
      const lines = text.split(/\r?\n/).slice(from - 1, to)
      return { title: codeTitle(path, from, to), url: codeUrl(found, path, from, to), text: lines.join("\n"), committedAt, visibility }
    },
    keepOnly(refs) {
      const kept = JSON.stringify(refs.map(({ accountId, repositoryId }) => [accountId, repositoryId]))
      const gone = db.run(
        `DELETE FROM repository WHERE NOT EXISTS
           (SELECT 1 FROM json_each(?) WHERE value ->> 0 = account_id AND value ->> 1 = repository_id)`,
        kept
      ).changes
      // The rows were overwritten as they went, and the log file still holds the pages as they were.
      if (gone > 0) truncateLog(db)
      return gone
    },
    close: () => db.close()
  }
}
