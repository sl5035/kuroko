import path from "node:path"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { backupDatabase } from "../../src/store/backup"
import { openDatabase, type Db } from "../../src/store/database"
import { migrate, schemaVersion, type Migration } from "../../src/store/migrate"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { closing, tempDir, thrownBy } from "./support"

const CREATE_NOTE: Migration = { version: 1, name: "note", sql: "CREATE TABLE note (body TEXT NOT NULL) STRICT" }
const ADD_PINNED: Migration = {
  version: 2,
  name: "note_pinned",
  sql: "ALTER TABLE note ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0; INSERT INTO note (body, pinned) VALUES ('welcome', 1)"
}
const CREATE_TAG: Migration = { version: 3, name: "tag", sql: "CREATE TABLE tag (label TEXT NOT NULL) STRICT" }
const BROKEN: Migration = {
  version: 2,
  name: "broken",
  sql: "CREATE TABLE half_made (label TEXT) STRICT; INSERT INTO missing_table VALUES (1)"
}
// Changes data only, so nothing in the engine stops it running twice.
const SHOUT: Migration = {
  version: 2,
  name: "shout",
  sql: "UPDATE note SET body = body || '!'; INSERT INTO note (body) VALUES ('seeded')"
}
const FAMILY: Migration = {
  version: 1,
  name: "family",
  sql: `
    CREATE TABLE parent (id INTEGER PRIMARY KEY, label TEXT NOT NULL) STRICT;
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent (id) ON DELETE CASCADE) STRICT;
    CREATE TABLE friend (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent (id) ON DELETE SET NULL) STRICT;
    INSERT INTO parent (id, label) VALUES (1, 'first');
    INSERT INTO child (id, parent_id) VALUES (10, 1);
    INSERT INTO friend (id, parent_id) VALUES (20, 1);
  `
}
// The engine's own recipe for changing a table it cannot alter in place: build the new one, copy, drop, rename.
const REBUILD_PARENT: Migration = {
  version: 2,
  name: "rebuild_parent",
  sql: `
    CREATE TABLE parent_new (id INTEGER PRIMARY KEY, label TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0) STRICT;
    INSERT INTO parent_new (id, label) SELECT id, label FROM parent;
    DROP TABLE parent;
    ALTER TABLE parent_new RENAME TO parent;
  `
}
const ORPHAN_CHILDREN: Migration = { version: 2, name: "orphan_children", sql: "DELETE FROM parent" }
// Each erases content, as a deletion would: a copy of the database taken before it holds what it took.
const BLANK_NOTES: Migration = { version: 2, name: "blank_notes", sql: "UPDATE note SET body = ''", erases: true }
const DROP_TAG: Migration = { version: 4, name: "drop_tag", sql: "DROP TABLE tag", erases: true }

function open(file: string): Db {
  return closing(openDatabase({ file, vecExtensionPath: null, logger: new MemoryLogger() }))
}

function version(db: Db): number | undefined {
  return db.get<{ user_version: number }>("PRAGMA user_version")?.user_version
}

function tables(db: Db): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").map((row) => row.name)
}

describe("migrate", () => {
  test("applies the migrations in order and records the version", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    const logger = new MemoryLogger()

    expect(migrate(db, [CREATE_NOTE, ADD_PINNED, CREATE_TAG], { logger })).toEqual({ from: 0, to: 3 })

    expect(version(db)).toBe(3)
    expect(tables(db)).toEqual(["note", "tag"])
    expect(db.all("SELECT body, pinned FROM note")).toEqual([{ body: "welcome", pinned: 1 }])
    expect(logger.records).toEqual([
      { level: "info", scope: "store", event: "migration_applied", fields: { version: 1, name: "note" } },
      { level: "info", scope: "store", event: "migration_applied", fields: { version: 2, name: "note_pinned" } },
      { level: "info", scope: "store", event: "migration_applied", fields: { version: 3, name: "tag" } }
    ])
  })

  test("does nothing when it runs again", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE, ADD_PINNED], { logger: new MemoryLogger() })
    const logger = new MemoryLogger()

    expect(migrate(db, [CREATE_NOTE, ADD_PINNED], { logger })).toEqual({ from: 2, to: 2 })

    expect(version(db)).toBe(2)
    expect(db.all("SELECT body FROM note")).toEqual([{ body: "welcome" }])
    expect(logger.records).toEqual([])
  })

  test("applies only the migrations the database has not seen", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    db.run("INSERT INTO note (body) VALUES (?)", "written before the upgrade")

    expect(migrate(db, [CREATE_NOTE, ADD_PINNED, CREATE_TAG], { logger: new MemoryLogger() })).toEqual({ from: 1, to: 3 })

    expect(db.all("SELECT body, pinned FROM note ORDER BY rowid")).toEqual([
      { body: "written before the upgrade", pinned: 0 },
      { body: "welcome", pinned: 1 }
    ])
  })

  test("a failing migration leaves the version and the schema as they were", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    const logger = new MemoryLogger()

    expect(() => migrate(db, [CREATE_NOTE, BROKEN, CREATE_TAG], { logger })).toThrow(/migration 2 \(broken\) failed/)

    expect(version(db)).toBe(1)
    expect(tables(db)).toEqual(["note"])
    expect(logger.records.map((record) => record.fields.version)).toEqual([1])
  })

  test("a failing migration keeps the engine's error as its cause", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))

    const thrown = thrownBy(() => migrate(db, [CREATE_NOTE, BROKEN], { logger: new MemoryLogger() }))

    expect(thrown).toBeInstanceOf(KurokoError)
    expect(thrown).toMatchObject({ cause: { message: expect.stringContaining("missing_table") } })
  })

  test.each([
    ["a gap in the numbering", [CREATE_NOTE, CREATE_TAG]],
    ["numbering that does not start at 1", [ADD_PINNED]],
    ["a repeated version", [CREATE_NOTE, CREATE_NOTE]],
    ["versions out of order", [ADD_PINNED, CREATE_NOTE]]
  ])("refuses %s before changing anything", (_case, migrations) => {
    const db = open(path.join(tempDir(), "kuroko.db"))

    expect(() => migrate(db, migrations, { logger: new MemoryLogger() })).toThrow(/versions must run 1, 2, 3/)

    expect(version(db)).toBe(0)
    expect(tables(db)).toEqual([])
  })

  test("refuses a database that a newer build wrote", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE, ADD_PINNED, CREATE_TAG], { logger: new MemoryLogger() })

    expect(() => migrate(db, [CREATE_NOTE, ADD_PINNED], { logger: new MemoryLogger() })).toThrow(
      "database schema version 3 is newer than this build's newest migration 2"
    )

    expect(version(db)).toBe(3)
  })

  test("refuses a database whose version is negative", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    db.exec("PRAGMA user_version = -1")

    expect(() => migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })).toThrow("database schema version -1 is negative")

    expect(tables(db)).toEqual([])
  })
})

describe("a migration another connection applied first", () => {
  /** Two connections to one database at version 1, holding one note. */
  function twoConnections(): { first: Db; second: Db } {
    const file = path.join(tempDir(), "kuroko.db")
    const first = open(file)
    migrate(first, [CREATE_NOTE], { logger: new MemoryLogger() })
    first.run("INSERT INTO note (body) VALUES (?)", "hello")
    return { first, second: open(file) }
  }

  test("is not applied a second time, and is not logged as applied by the connection that came late", () => {
    const { first, second } = twoConnections()
    const [lateLogger, earlyLogger] = [new MemoryLogger(), new MemoryLogger()]

    // The hook runs after the late connection has read the version: that is when the other one does the whole upgrade.
    const outcome = migrate(first, [CREATE_NOTE, SHOUT], {
      logger: lateLogger,
      beforeMigrate: () => void migrate(second, [CREATE_NOTE, SHOUT], { logger: earlyLogger })
    })

    expect(first.all("SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "hello!" }, { body: "seeded" }])
    expect(outcome).toEqual({ from: 1, to: 2 })
    expect(version(first)).toBe(2)
    expect(earlyLogger.records.map((record) => record.fields.version)).toEqual([2])
    expect(lateLogger.records).toEqual([])
  })

  test("leaves the version where the other connection put it, so the migrations after it are not attempted again", () => {
    const { first, second } = twoConnections()

    migrate(first, [CREATE_NOTE, SHOUT, CREATE_TAG], {
      logger: new MemoryLogger(),
      beforeMigrate: () => void migrate(second, [CREATE_NOTE, SHOUT, CREATE_TAG], { logger: new MemoryLogger() })
    })

    expect(version(first)).toBe(3)
    expect(first.all("SELECT body FROM note ORDER BY rowid")).toEqual([{ body: "hello!" }, { body: "seeded" }])
    expect(() => migrate(second, [CREATE_NOTE, SHOUT, CREATE_TAG], { logger: new MemoryLogger() })).not.toThrow()
  })
})

describe("a migration that rebuilds a table other tables refer to", () => {
  function openFamily(): Db {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [FAMILY], { logger: new MemoryLogger() })
    return db
  }

  test("keeps the rows that refer to it, whatever they are set to do when their row is deleted", () => {
    const db = openFamily()

    expect(migrate(db, [FAMILY, REBUILD_PARENT], { logger: new MemoryLogger() })).toEqual({ from: 1, to: 2 })

    expect(db.all("SELECT id, label, pinned FROM parent")).toEqual([{ id: 1, label: "first", pinned: 0 }])
    expect(db.all("SELECT id, parent_id FROM child")).toEqual([{ id: 10, parent_id: 1 }])
    expect(db.all("SELECT id, parent_id FROM friend")).toEqual([{ id: 20, parent_id: 1 }])
  })

  test("leaves references enforced afterwards, against the rebuilt table", () => {
    const db = openFamily()
    migrate(db, [FAMILY, REBUILD_PARENT], { logger: new MemoryLogger() })

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(() => db.run("INSERT INTO child (id, parent_id) VALUES (?, ?)", 11, 99)).toThrow(/FOREIGN KEY constraint failed/)
    db.run("DELETE FROM parent WHERE id = ?", 1)
    expect(db.all("SELECT id FROM child")).toEqual([])
    expect(db.all("SELECT id, parent_id FROM friend")).toEqual([{ id: 20, parent_id: null }])
  })

  test("fails, and is rolled back, when it leaves a row referring to one that is gone", () => {
    const db = openFamily()

    const thrown = thrownBy(() => migrate(db, [FAMILY, ORPHAN_CHILDREN], { logger: new MemoryLogger() }))

    expect(thrown).toMatchObject({
      message: "migration 2 (orphan_children) failed and was rolled back",
      cause: { name: "KurokoError", message: "2 rows refer to rows that are gone, in child, friend" }
    })
    expect(version(db)).toBe(1)
    expect(db.all("SELECT id FROM parent")).toEqual([{ id: 1 }])
    expect(db.all("SELECT id FROM child")).toEqual([{ id: 10 }])
  })

  test("enforces references again after a migration that failed", () => {
    const db = openFamily()
    expect(() => migrate(db, [FAMILY, BROKEN], { logger: new MemoryLogger() })).toThrow(/failed and was rolled back/)

    expect(db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 })
    expect(() => db.run("INSERT INTO child (id, parent_id) VALUES (?, ?)", 11, 99)).toThrow(/FOREIGN KEY constraint failed/)
  })

  test("refuses to migrate inside a transaction, where enforcement cannot be switched off", () => {
    const db = openFamily()

    expect(() => db.transaction(() => migrate(db, [FAMILY, REBUILD_PARENT], { logger: new MemoryLogger() }))).toThrow(
      "migrations cannot run inside a transaction: foreign-key enforcement cannot be switched off there"
    )

    expect(version(db)).toBe(1)
    expect(db.all("SELECT id, parent_id FROM child")).toEqual([{ id: 10, parent_id: 1 }])
  })
})

describe("beforeMigrate", () => {
  test("is not called for a new database", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    const calls: number[] = []

    migrate(db, [CREATE_NOTE, ADD_PINNED], { logger: new MemoryLogger(), beforeMigrate: () => calls.push(version(db) ?? -1) })

    expect(calls).toEqual([])
  })

  test("is not called when nothing is pending", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    const calls: number[] = []

    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger(), beforeMigrate: () => calls.push(version(db) ?? -1) })

    expect(calls).toEqual([])
  })

  test("is called once, before the first pending migration, when the database already has a schema", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    const seen: { version: number | undefined; tables: string[] }[] = []

    migrate(db, [CREATE_NOTE, ADD_PINNED, CREATE_TAG], {
      logger: new MemoryLogger(),
      beforeMigrate: () => seen.push({ version: version(db), tables: tables(db) })
    })

    expect(seen).toEqual([{ version: 1, tables: ["note"] }])
    expect(version(db)).toBe(3)
  })

  test("stops the migrations when it throws", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    const beforeMigrate = (): void => {
      throw new Error("no backup")
    }

    expect(() => migrate(db, [CREATE_NOTE, ADD_PINNED], { logger: new MemoryLogger(), beforeMigrate })).toThrow("no backup")

    expect(version(db)).toBe(1)
  })

  test("can take a backup that holds the schema and rows from before the migration", () => {
    const dir = tempDir()
    const db = open(path.join(dir, "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    db.run("INSERT INTO note (body) VALUES (?)", "written before the upgrade")
    const copyFiles: string[] = []

    migrate(db, [CREATE_NOTE, ADD_PINNED], {
      logger: new MemoryLogger(),
      beforeMigrate: () =>
        copyFiles.push(backupDatabase(db, { dir: path.join(dir, "backups"), clock: new FakeClock(0), logger: new MemoryLogger() }))
    })

    expect(copyFiles).toEqual([path.join(dir, "backups", "kuroko-1970-01-01T00-00-00-000Z.db")])
    const copy = open(path.join(dir, "backups", "kuroko-1970-01-01T00-00-00-000Z.db"))
    expect(version(copy)).toBe(1)
    expect(copy.all("SELECT * FROM note")).toEqual([{ body: "written before the upgrade" }])
  })
})

describe("onErasure", () => {
  test("is called for each migration that erases, after its statements and before its version is written, and for no other", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    db.run("INSERT INTO note (body) VALUES (?)", "written before the upgrade")
    const seen: unknown[] = []

    migrate(db, [CREATE_NOTE, BLANK_NOTES, CREATE_TAG, DROP_TAG], {
      logger: new MemoryLogger(),
      onErasure: () => seen.push({ version: version(db), tables: tables(db), notes: db.all("SELECT body FROM note") })
    })

    expect(seen).toEqual([
      { version: 1, tables: ["note"], notes: [{ body: "" }] },
      { version: 3, tables: ["note"], notes: [{ body: "" }] }
    ])
    expect(version(db)).toBe(4)
  })

  test("rolls back the migration it was called for when it throws, as any failure would, and keeps those before", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    migrate(db, [CREATE_NOTE], { logger: new MemoryLogger() })
    const onErasure = (): void => {
      throw new Error("the erasure was not marked")
    }

    const thrown = thrownBy(() =>
      migrate(db, [CREATE_NOTE, ADD_PINNED, { ...CREATE_TAG, erases: true }], { logger: new MemoryLogger(), onErasure })
    )

    expect(thrown).toMatchObject({
      message: "migration 3 (tag) failed and was rolled back",
      cause: { message: "the erasure was not marked" }
    })
    expect(version(db)).toBe(2)
    expect(tables(db)).toEqual(["note"])
  })

  test("is not called for a new database, which held nothing to erase", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))
    const calls: number[] = []

    migrate(db, [CREATE_NOTE, BLANK_NOTES, CREATE_TAG, DROP_TAG], {
      logger: new MemoryLogger(),
      onErasure: () => calls.push(version(db) ?? -1)
    })

    expect(calls).toEqual([])
    expect(version(db)).toBe(4)
  })
})

describe("schemaVersion", () => {
  test("is 0 for a new file, and afterwards the version of the newest migration applied", () => {
    const db = open(path.join(tempDir(), "kuroko.db"))

    expect(schemaVersion(db)).toBe(0)
    migrate(db, [CREATE_NOTE, ADD_PINNED], { logger: new MemoryLogger() })

    expect(schemaVersion(db)).toBe(2)
  })
})
