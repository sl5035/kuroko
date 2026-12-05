import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { getLoadablePath } from "sqlite-vec"
import { describe, expect, onTestFinished, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { loadVectorExtension, openDatabase, truncateLog, type Db, type SqlValue } from "../../src/store/database"
import { MemoryLogger } from "../../src/testing/index"
import { closing, fileMode, tempDir, thrownBy } from "./support"

const UNSAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER) + 2n

function open(file: string): Db {
  return closing(openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() }))
}

function openWithNotes(file: string): Db {
  const db = open(file)
  db.exec("CREATE TABLE note (body TEXT) STRICT")
  return db
}

function bodies(db: Db): string[] {
  return db.all<{ body: string }>("SELECT body FROM note ORDER BY rowid").map((row) => row.body)
}

function vector(values: number[]): Uint8Array {
  return new Uint8Array(new Float32Array(values).buffer)
}

describe("openDatabase", () => {
  test("applies the connection settings", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = open(file)

    expect(db.file).toBe(file)
    expect(db.get("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" })
    expect(db.get("PRAGMA synchronous")).toEqual({ synchronous: 1 })
    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(db.get("PRAGMA busy_timeout")).toEqual({ timeout: 5000 })
    expect(db.get("PRAGMA secure_delete")).toEqual({ secure_delete: 1 })
    expect(db.get("PRAGMA recursive_triggers")).toEqual({ recursive_triggers: 1 })
  })

  test("overwrites what it deletes, so that a deleted text is not left in the file", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    db.run("INSERT INTO note (body) VALUES (?)", "the okapi-word note ".repeat(40))

    db.run("DELETE FROM note")
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")

    expect(fs.readFileSync(file).includes("okapi-word")).toBe(false)
  })

  test("fires a table's delete triggers for a row that REPLACE removes", () => {
    const db = openWithNotes(path.join(tempDir(), "kuroko.db"))
    db.exec(`
      CREATE TABLE keyed (name TEXT PRIMARY KEY, body TEXT) STRICT;
      CREATE TRIGGER keyed_gone AFTER DELETE ON keyed BEGIN INSERT INTO note (body) VALUES ('removed ' || OLD.body); END;
    `)
    db.run("INSERT INTO keyed (name, body) VALUES (?, ?)", "alpha", "first")

    db.run("INSERT OR REPLACE INTO keyed (name, body) VALUES (?, ?)", "alpha", "second")

    expect(bodies(db)).toEqual(["removed first"])
  })

  test("creates the file, its write-ahead log and its shared-memory file for the owner only", () => {
    const file = path.join(tempDir(), "kuroko.db")
    openWithNotes(file)

    expect([file, `${file}-wal`, `${file}-shm`].map(fileMode)).toEqual(["600", "600", "600"])
  })

  test("tightens an existing file that others could read", () => {
    const file = path.join(tempDir(), "kuroko.db")
    fs.writeFileSync(file, "")
    fs.chmodSync(file, 0o644)
    openWithNotes(file)

    expect([file, `${file}-wal`, `${file}-shm`].map(fileMode)).toEqual(["600", "600", "600"])
  })

  test("refuses a name that is not an absolute path, such as an in-memory database", () => {
    expect(() => open(":memory:")).toThrow(KurokoError)
    expect(() => open("kuroko.db")).toThrow('database file "kuroko.db" was not given as an absolute path')
  })

  test("refuses a file that is not a database", () => {
    const file = path.join(tempDir(), "kuroko.db")
    fs.writeFileSync(file, "not a database ".repeat(100))

    expect(() => open(file)).toThrow(/not a database/)
  })

  test("can be closed twice", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.close()
    db.close()

    expect(() => db.exec("SELECT 1")).toThrow(/not open/)
  })
})

describe("values", () => {
  test("run, get and all carry every kind of value", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, whole INTEGER, fraction REAL, label TEXT, bytes BLOB, missing TEXT) STRICT")
    const everyByte = Uint8Array.from({ length: 256 }, (_, index) => index)
    const insert = "INSERT INTO sample (whole, fraction, label, bytes, missing) VALUES (?, ?, ?, ?, ?)"

    expect(db.run(insert, 7n, 0.5, "héllo, 世界", everyByte, null)).toEqual({ changes: 1, lastInsertRowid: 1 })
    expect(db.run(insert, 8, -1.25, "", new Uint8Array(0), null)).toEqual({ changes: 1, lastInsertRowid: 2 })

    const first = { id: 1, whole: 7, fraction: 0.5, label: "héllo, 世界", bytes: everyByte, missing: null }
    const second = { id: 2, whole: 8, fraction: -1.25, label: "", bytes: new Uint8Array(0), missing: null }
    expect(db.get("SELECT * FROM sample WHERE id = ?", 1)).toEqual(first)
    expect(db.all("SELECT * FROM sample ORDER BY id")).toEqual([first, second])
    expect(db.run("UPDATE sample SET label = ? WHERE whole >= ?", "changed", 7)).toMatchObject({ changes: 2 })
  })

  test("a blob comes back as a Uint8Array with the same bytes", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    const backing = Uint8Array.from([9, 8, 7, 6, 5, 4])
    const row = db.get<{ whole: SqlValue; part: SqlValue }>("SELECT ? AS whole, ? AS part", backing, backing.subarray(2, 5))

    expect(row?.whole).toBeInstanceOf(Uint8Array)
    expect(row).toEqual({ whole: backing, part: Uint8Array.from([7, 6, 5]) })
  })

  test("get returns undefined and all returns nothing when no row matches", () => {
    const db = openWithNotes(path.join(tempDir(), "kuroko.db"))

    expect(db.get("SELECT body FROM note WHERE body = ?", "absent")).toBeUndefined()
    expect(db.all("SELECT body FROM note WHERE body = ?", "absent")).toEqual([])
  })

  test("binds a number as REAL and a bigint as INTEGER, and an INTEGER column stores a whole number as an integer", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    const typeOf = (value: SqlValue) => db.get<{ type: string }>("SELECT typeof(?) AS type", value)?.type

    expect([typeOf(3), typeOf(3n), typeOf(0.5), typeOf("3"), typeOf(new Uint8Array(1)), typeOf(null)]).toEqual([
      "real",
      "integer",
      "real",
      "text",
      "blob",
      "null"
    ])

    db.exec("CREATE TABLE counter (value INTEGER) STRICT")
    db.run("INSERT INTO counter (value) VALUES (?)", 3)
    expect(db.get("SELECT typeof(value) AS type, value FROM counter")).toEqual({ type: "integer", value: 3 })
  })

  test("an integer beyond the safe range throws instead of losing precision", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.exec("CREATE TABLE big (value INTEGER) STRICT")
    const insert = "INSERT INTO big (value) VALUES (?)"
    db.run(insert, BigInt(Number.MAX_SAFE_INTEGER))
    db.run(insert, BigInt(Number.MIN_SAFE_INTEGER))
    expect(db.all("SELECT value FROM big ORDER BY rowid")).toEqual([{ value: Number.MAX_SAFE_INTEGER }, { value: Number.MIN_SAFE_INTEGER }])

    db.run(insert, UNSAFE_INTEGER)
    db.run(insert, -UNSAFE_INTEGER)
    expect(() => db.get("SELECT max(value) AS value FROM big")).toThrow(/too large/)
    expect(() => db.get("SELECT min(value) AS value FROM big")).toThrow(/too large/)
    expect(() => db.all("SELECT value FROM big ORDER BY rowid")).toThrow(/too large/)
  })

  test("an insert whose row id is beyond the safe range is stored, and only reading that row id throws", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = open(file)
    db.exec("CREATE TABLE big (id INTEGER PRIMARY KEY) STRICT")

    const result = db.run("INSERT INTO big (id) VALUES (?)", UNSAFE_INTEGER)

    expect(result.changes).toBe(1)
    expect(() => result.lastInsertRowid).toThrow(KurokoError)
    expect(() => result.lastInsertRowid).toThrow(/lastInsertRowid is outside/)
    expect(open(file).get("SELECT count(*) AS total FROM big")).toEqual({ total: 1 })
  })

  test("a row id beyond the safe range does not make the statements after it fail, none of which set a row id", () => {
    const dir = tempDir()
    const db = open(path.join(dir, "kuroko.db"))
    db.exec(
      "CREATE TABLE big (id INTEGER PRIMARY KEY, label TEXT) STRICT; CREATE TABLE keyed (name TEXT PRIMARY KEY) STRICT, WITHOUT ROWID"
    )
    db.run("INSERT INTO big (id, label) VALUES (?, ?)", UNSAFE_INTEGER, "first")

    expect(db.run("UPDATE big SET label = ?", "changed").changes).toBe(1)
    expect(db.run("INSERT INTO keyed (name) VALUES (?)", "alpha").changes).toBe(1)
    expect(() => db.run("VACUUM INTO ?", path.join(dir, "copy.db"))).not.toThrow()
    expect(db.run("DELETE FROM keyed").changes).toBe(1)

    expect(db.all("SELECT label FROM big")).toEqual([{ label: "changed" }])
    expect(open(path.join(dir, "copy.db")).all("SELECT label FROM big")).toEqual([{ label: "changed" }])
  })

  test("a row id within the safe range is read as a number", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.exec("CREATE TABLE big (id INTEGER PRIMARY KEY) STRICT")

    expect(db.run("INSERT INTO big (id) VALUES (?)", BigInt(Number.MAX_SAFE_INTEGER))).toEqual({
      changes: 1,
      lastInsertRowid: Number.MAX_SAFE_INTEGER
    })
  })

  test("runs the same statement text again with other parameters, also after the schema changes", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.exec("CREATE TABLE item (id INTEGER PRIMARY KEY, label TEXT) STRICT")
    const insert = "INSERT INTO item (label) VALUES (?)"
    const select = "SELECT * FROM item WHERE id = ?"
    db.run(insert, "first")
    db.run(insert, "second")

    expect(db.get(select, 1)).toEqual({ id: 1, label: "first" })
    expect(db.get(select, 2)).toEqual({ id: 2, label: "second" })
    db.exec("ALTER TABLE item ADD COLUMN pinned INTEGER")
    expect(db.get(select, 1)).toEqual({ id: 1, label: "first", pinned: null })
  })
})

describe("transaction", () => {
  const insert = "INSERT INTO note (body) VALUES (?)"

  test("commits when the callback returns, and passes its value through", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const reader = open(file)

    const result = db.transaction(() => {
      db.run(insert, "kept")
      return "done"
    })

    expect(result).toBe("done")
    expect(bodies(reader)).toEqual(["kept"])
  })

  test("rolls back when the callback throws, and throws the same error", () => {
    const db = openWithNotes(path.join(tempDir(), "kuroko.db"))
    const failure = new Error("stop")

    const thrown = thrownBy(() =>
      db.transaction(() => {
        db.run(insert, "lost")
        throw failure
      })
    )

    expect(thrown).toBe(failure)
    expect(bodies(db)).toEqual([])
  })

  test("takes the write lock before the callback runs", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const other = open(file)
    other.exec("PRAGMA busy_timeout = 0")

    db.transaction(() => {
      expect(() => other.run(insert, "refused")).toThrow(/locked/)
    })
    other.run(insert, "after the commit")

    expect(bodies(db)).toEqual(["after the commit"])
  })

  test("a nested call that throws undoes only its own work", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const reader = open(file)

    db.transaction(() => {
      db.run(insert, "outer, before")
      expect(() =>
        db.transaction(() => {
          db.run(insert, "inner")
          throw new Error("inner failed")
        })
      ).toThrow("inner failed")
      db.run(insert, "outer, after")
    })

    expect(bodies(reader)).toEqual(["outer, before", "outer, after"])
  })

  test("a nested call that returns is kept or lost with the outer transaction", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const reader = open(file)

    db.transaction(() => {
      db.transaction(() => db.run(insert, "kept with the outer"))
    })
    expect(() =>
      db.transaction(() => {
        db.transaction(() => db.run(insert, "lost with the outer"))
        throw new Error("outer failed")
      })
    ).toThrow("outer failed")

    expect(bodies(reader)).toEqual(["kept with the outer"])
  })

  test("nests to any depth", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const reader = open(file)

    db.transaction(() => {
      db.run(insert, "one")
      expect(() =>
        db.transaction(() => {
          db.run(insert, "two")
          db.transaction(() => db.run(insert, "three"))
          throw new Error("level two failed")
        })
      ).toThrow("level two failed")
      db.transaction(() => db.run(insert, "four"))
    })

    expect(bodies(reader)).toEqual(["one", "four"])
  })

  test("a callback that returns a promise is rolled back and refused", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const reader = open(file)

    expect(() =>
      db.transaction(async () => {
        db.run(insert, "lost")
      })
    ).toThrow(KurokoError)
    db.transaction(() => db.run(insert, "kept"))

    expect(bodies(reader)).toEqual(["kept"])
  })

  test("a nested callback that returns a promise undoes only its own work", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const reader = open(file)

    db.transaction(() => {
      db.run(insert, "outer")
      expect(() =>
        db.transaction(async () => {
          db.run(insert, "inner")
        })
      ).toThrow(/returned a promise/)
    })

    expect(bodies(reader)).toEqual(["outer"])
  })

  test("a refused promise that rejects later is logged rather than left unhandled", async () => {
    const logger = new MemoryLogger()
    const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger }))
    const refused = Promise.reject(new TypeError("late failure"))

    expect(() => db.transaction(() => refused)).toThrow(KurokoError)
    await refused.catch(() => undefined)

    expect(logger.records).toEqual([
      { level: "warn", scope: "store", event: "transaction_promise_rejected", fields: { error: "TypeError" } }
    ])
  })

  test("a commit that fails rolls back and leaves the connection usable", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = open(file)
    const reader = open(file)
    db.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY) STRICT;
      CREATE TABLE child (parent_id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED) STRICT;
    `)

    expect(() => db.transaction(() => db.run("INSERT INTO child (parent_id) VALUES (?)", 99))).toThrow(/FOREIGN KEY/)
    db.transaction(() => db.run("INSERT INTO parent (id) VALUES (?)", 1))

    expect(reader.all("SELECT id FROM parent")).toEqual([{ id: 1 }])
    expect(reader.all("SELECT parent_id FROM child")).toEqual([])
  })
})

describe("a transaction that a statement ended early", () => {
  const insert = "INSERT INTO note (body) VALUES (?)"
  const ENDED = "an earlier error ended this transaction, so nothing more can run inside it"

  /** A table in which the body "taken" already exists and may not be stored twice. */
  function openWithUniqueNotes(file: string): Db {
    const db = open(file)
    db.exec("CREATE TABLE note (body TEXT UNIQUE) STRICT")
    db.run(insert, "taken")
    return db
  }

  test("refuses every statement the callback goes on to run, so nothing is kept from a unit that failed", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithUniqueNotes(file)
    const refused: unknown[] = []

    const thrown = thrownBy(() =>
      db.transaction(() => {
        db.run(insert, "before")
        // The conflict clause rolls the whole transaction back, where a plain insert would fail alone.
        expect(() => db.run("INSERT OR ROLLBACK INTO note (body) VALUES (?)", "taken")).toThrow(/UNIQUE/)
        refused.push(thrownBy(() => db.run(insert, "after")))
        refused.push(thrownBy(() => db.get("SELECT count(*) FROM note")))
        refused.push(thrownBy(() => db.all("SELECT body FROM note")))
        refused.push(thrownBy(() => db.exec("DELETE FROM note")))
      })
    )

    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toMatchObject({ message: ENDED })
    expect(refused).toEqual([1, 2, 3, 4].map(() => expect.objectContaining({ name: "KurokoError", message: ENDED })))
    expect(bodies(open(file))).toEqual(["taken"])
  })

  test("refuses a nested transaction too, which would otherwise commit on its own", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithUniqueNotes(file)

    expect(() =>
      db.transaction(() => {
        expect(() => db.transaction(() => db.run("INSERT OR ROLLBACK INTO note (body) VALUES (?)", "taken"))).toThrow(/UNIQUE/)
        expect(() => db.transaction(() => db.run(insert, "nested, after"))).toThrow(ENDED)
      })
    ).toThrow(ENDED)

    expect(bodies(open(file))).toEqual(["taken"])
  })

  test("also when it was a trigger that ended it", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    db.exec(`
      CREATE TRIGGER note_guard BEFORE INSERT ON note WHEN NEW.body = 'forbidden'
      BEGIN SELECT RAISE(ROLLBACK, 'that note may not be stored'); END
    `)

    expect(() =>
      db.transaction(() => {
        db.run(insert, "before")
        expect(() => db.run(insert, "forbidden")).toThrow("that note may not be stored")
        db.run(insert, "after")
      })
    ).toThrow(ENDED)

    expect(bodies(open(file))).toEqual([])
  })

  test("leaves the connection usable for the next transaction", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithUniqueNotes(file)
    expect(() => db.transaction(() => db.run("INSERT OR ROLLBACK INTO note (body) VALUES (?)", "taken"))).toThrow(/UNIQUE/)

    db.transaction(() => db.run(insert, "next"))
    db.run(insert, "outside any transaction")

    expect(bodies(open(file))).toEqual(["taken", "next", "outside any transaction"])
  })
})

describe("truncateLog", () => {
  const insert = "INSERT INTO note (body) VALUES (?)"
  const NOTE = "the okapi-word note ".repeat(40)

  function logBytes(file: string): number {
    return fs.statSync(`${file}-wal`).size
  }

  test("copies the log into the database file and leaves the log empty", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    db.run(insert, NOTE)
    const before = { log: logBytes(file), inFile: fs.readFileSync(file).includes("okapi-word") }

    expect(truncateLog(db)).toBe(true)

    expect(before.log).toBeGreaterThan(0)
    expect(before.inFile).toBe(false)
    expect(logBytes(file)).toBe(0)
    expect(fs.readFileSync(file).includes("okapi-word")).toBe(true)
    expect(bodies(db)).toEqual([NOTE])
  })

  test("leaves nothing of a deleted text in the log, which a checkpoint alone leaves there", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    db.run(insert, NOTE)
    db.run("DELETE FROM note")
    db.exec("PRAGMA wal_checkpoint(RESTART)")
    const afterACheckpoint = fs.readFileSync(`${file}-wal`).includes("okapi-word")

    expect(truncateLog(db)).toBe(true)

    expect(afterACheckpoint).toBe(true)
    expect([file, `${file}-wal`, `${file}-shm`].filter((name) => fs.readFileSync(name).includes("okapi-word"))).toEqual([])
  })

  test("empties a log that holds nothing new, and goes on taking what is written after it", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    truncateLog(db)

    expect(truncateLog(db)).toBe(true)
    db.run(insert, "written after")

    expect(logBytes(file)).toBeGreaterThan(0)
    expect(bodies(open(file))).toEqual(["written after"])
  })

  test("does not wait for another connection that still reads: it says that the log was not emptied, and empties it afterwards", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    db.run(insert, "first")
    const other = open(file)
    // A reader in the middle of its transaction sees the database as it was then, and holds the log for as long.
    other.exec("BEGIN")
    const seen = bodies(other)
    db.run(insert, "second")

    const whileItReads = truncateLog(db)
    const stillHeld = logBytes(file)
    other.exec("COMMIT")

    expect(seen).toEqual(["first"])
    expect(whileItReads).toBe(false)
    expect(stillHeld).toBeGreaterThan(0)
    expect(truncateLog(db)).toBe(true)
    expect(logBytes(file)).toBe(0)
    expect(bodies(db)).toEqual(["first", "second"])
  })

  test("does not wait for another connection that writes either", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const other = open(file)

    const whileItWrites = other.transaction(() => truncateLog(db))

    expect(whileItWrites).toBe(false)
    expect(truncateLog(db)).toBe(true)
  })

  test("leaves the connection waiting for a lock as long as it did before, whether the log was emptied or not", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)
    const other = open(file)

    truncateLog(db)
    const afterEmptying = db.get("PRAGMA busy_timeout")
    other.transaction(() => truncateLog(db))

    expect(afterEmptying).toEqual({ timeout: 5000 })
    expect(db.get("PRAGMA busy_timeout")).toEqual({ timeout: 5000 })
  })

  test("throws inside a transaction, which no checkpoint can run in, and leaves the transaction and the timeout as they were", () => {
    const file = path.join(tempDir(), "kuroko.db")
    const db = openWithNotes(file)

    db.transaction(() => {
      db.run(insert, "before")
      expect(() => truncateLog(db)).toThrow(/locked/)
      db.run(insert, "after")
    })

    expect(bodies(db)).toEqual(["before", "after"])
    expect(db.get("PRAGMA busy_timeout")).toEqual({ timeout: 5000 })
    expect(logBytes(file)).toBeGreaterThan(0)
  })
})

describe("full-text search", () => {
  test("matches word stems and ranks the best match first", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.exec("CREATE VIRTUAL TABLE doc USING fts5(title, body, tokenize = 'porter')")
    const insert = "INSERT INTO doc (title, body) VALUES (?, ?)"
    db.run(
      insert,
      "Release checklist",
      "The service is deployed every Friday after the freeze, once the checklist is signed off by two people"
    )
    db.run(insert, "Lunch", "Friday lunch is pizza")
    db.run(insert, "Deploys", "We deploy on Fridays. Deploying twice is fine, and a failed deploy is repeated")

    const hits = db.all<{ title: string; score: number }>(
      "SELECT title, bm25(doc) AS score FROM doc WHERE doc MATCH ? ORDER BY bm25(doc)",
      "deploying"
    )

    // bm25 gives a better match a lower score, so the best one sorts first.
    expect(hits.map((hit) => hit.title)).toEqual(["Deploys", "Release checklist"])
    const scores = hits.map((hit) => hit.score)
    expect(scores).toEqual([expect.any(Number), expect.any(Number)])
    expect(scores).toEqual([...scores].sort((left, right) => left - right))
    expect(new Set(scores).size).toBe(2)
  })
})

describe("vector search", () => {
  test("loads sqlite-vec and answers a nearest-neighbour query", () => {
    const logger = new MemoryLogger()
    const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), logger }))
    expect(db.vectorSearch).toBe(true)
    expect(logger.records).toEqual([])

    db.exec("CREATE VIRTUAL TABLE item USING vec0(embedding float[4])")
    const insert = "INSERT INTO item (rowid, embedding) VALUES (?, ?)"
    db.run(insert, 1n, vector([1, 0, 0, 0]))
    db.run(insert, 2n, vector([0, 1, 0, 0]))
    db.run(insert, 3n, vector([0.9, 0.1, 0, 0]))
    const nearest = db.all<{ rowid: number; distance: number }>(
      "SELECT rowid, distance FROM item WHERE embedding MATCH ? AND k = ? ORDER BY distance",
      vector([1, 0, 0, 0]),
      2
    )

    expect(nearest).toEqual([
      { rowid: 1, distance: 0 },
      { rowid: 3, distance: expect.closeTo(0.1414, 4) }
    ])
    // A whole number is still a REAL to SQLite, which vec0 refuses as a row id.
    expect(() => db.run(insert, 4, vector([0, 0, 1, 0]))).toThrow(/Only integers/)
  })

  test("loads no extension when the path is null", () => {
    const logger = new MemoryLogger()
    const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger }))

    expect(db.vectorSearch).toBe(false)
    expect(logger.records).toEqual([])
    expect(() => db.get("SELECT vec_version()")).toThrow(/no such function/)
  })

  test("carries on with keyword search when the extension cannot be loaded, and logs only its file name", () => {
    const dir = tempDir()
    const logger = new MemoryLogger()
    const db = closing(openDatabase({ file: path.join(dir, "kuroko.db"), vecExtensionPath: path.join(dir, "missing-vec0.dylib"), logger }))

    expect(db.vectorSearch).toBe(false)
    expect(logger.records).toEqual([
      { level: "warn", scope: "store", event: "vector_search_unavailable", fields: { file: "missing-vec0.dylib" } }
    ])
    expect(JSON.stringify(logger.records)).not.toContain(dir)

    db.exec("CREATE VIRTUAL TABLE doc USING fts5(body)")
    db.run("INSERT INTO doc (body) VALUES (?)", "keyword search still works")
    expect(db.all("SELECT body FROM doc WHERE doc MATCH ?", "keyword")).toEqual([{ body: "keyword search still works" }])
  })

  test("never lets SQL load an extension", () => {
    const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), logger: new MemoryLogger() }))

    expect(() => db.get("SELECT load_extension(?)", getLoadablePath())).toThrow(/not authorized/)
  })
})

describe("loadVectorExtension", () => {
  /** A connection of the test's own that may load extensions, as the store's is when it is first opened. */
  function rawConnection(): DatabaseSync {
    const database = new DatabaseSync(path.join(tempDir(), "kuroko.db"), { allowExtension: true })
    onTestFinished(() => database.close())
    return database
  }

  test("switches extension loading off once sqlite-vec is loaded, so the connection takes no other library", () => {
    const database = rawConnection()

    expect(loadVectorExtension(database, undefined, new MemoryLogger())).toBe(true)

    expect(database.prepare("SELECT vec_version() AS version").get()).toEqual({ version: expect.stringMatching(/^v\d/) })
    expect(() => database.loadExtension(getLoadablePath())).toThrow(/extension loading is not allowed/)
  })

  test("switches extension loading off when the library could not be loaded, too", () => {
    const database = rawConnection()

    expect(loadVectorExtension(database, path.join(tempDir(), "missing-vec0.dylib"), new MemoryLogger())).toBe(false)

    expect(() => database.loadExtension(getLoadablePath())).toThrow(/extension loading is not allowed/)
  })
})
