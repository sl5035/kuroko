import { describe, expect, test } from "vitest"
import type { SourceEntity } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import {
  isProject,
  itemEntity,
  nameItem,
  nameProject,
  projectEntity,
  repositoryEntity,
  type ItemNames,
  type Naming
} from "../../src/ledger/names"
import { resolveName, type NameMatch } from "../../src/store/aliases"
import type { Db } from "../../src/store/database"
import { readEntity, type EntityType } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { ACCOUNT, CHANGED, CREATED, timelineDatabase } from "../store/timelineTables/support"

/** An issue and a project of the tracker, and a pull request of a code host. The issue is not the one the database is made with. */
const ISSUE: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue:0b7e" }
const PROJECT: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "project:0301" }
const PULL: ObjectRef = { accountId: ACCOUNT, source: "github", objectId: "9001#214" }
/** A pull request of a source that keeps its issues elsewhere than in repositories. */
const PULL_ELSEWHERE: ObjectRef = { ...PULL, source: "gitlab" }
/** Two repositories of one owner, each by its whole name. */
const SERVICE = "tallybrook/ledger-service"
const API = "tallybrook/api"
/** The newest version of a thing, taken in when its account was made; the one that takes its place later; one that arrives behind it. */
const NEWEST: Naming = { newest: true, at: CREATED }
const NEWER: Naming = { newest: true, at: CHANGED }
const OLDER: Naming = { newest: false, at: CHANGED }

/** What a version of an item says it is called. What is left out is no earlier key and no container. */
function called(key: string, rest: Partial<ItemNames> = {}): ItemNames {
  return { key, earlierKeys: [], containerId: null, ...rest }
}

/** The repository of this name as something facts can be about, on the code host unless another source is given. */
function repositoryCalled(name: string, source = "github"): SourceEntity {
  return { accountId: ACCOUNT, source, objectId: `repository:${name}`, type: "repository", label: name }
}

/** The id of that repository's entity. */
function repositoryId(name: string, source = "github"): string {
  return entityIdOf(repositoryCalled(name, source))
}

/** The names a thing goes by, each with its kind, in the order they were written. */
function names(db: Db, entityId: string): string[] {
  return db
    .all<{ name: string }>(
      "SELECT kind || ':' || alias AS name FROM alias WHERE target_kind = 'entity' AND target_id = ? ORDER BY rowid",
      entityId
    )
    .map((row) => row.name)
}

/** What every repository in the store is called, in order. */
function repositories(db: Db): string[] {
  return db.all<{ label: string }>("SELECT label FROM entity WHERE type = 'repository' ORDER BY label").map((row) => row.label)
}

/** What a lookup gives for a name that names these things of one type and nothing else: each once, in the order of their ids. */
function matches(type: EntityType, ...entityIds: string[]): NameMatch[] {
  return entityIds.toSorted().map((entityId) => ({ kind: "entity", entityId, type }))
}

describe("what a thing is called", () => {
  test("is an item's key, a project's title and a repository's whole name", () => {
    expect(itemEntity(ISSUE, "issue", "ENG-102")).toEqual({ ...ISSUE, type: "issue", label: "ENG-102" })
    expect(itemEntity(PULL, "pull_request", "#214")).toEqual({ ...PULL, type: "pull_request", label: "#214" })
    expect(projectEntity(PROJECT, "Billing migration")).toEqual({ ...PROJECT, type: "project", label: "Billing migration" })
    expect(repositoryEntity(PULL, "pull_request", "tallybrook/ledger-service")).toEqual({
      accountId: ACCOUNT,
      source: "github",
      objectId: "repository:tallybrook/ledger-service",
      type: "repository",
      label: "tallybrook/ledger-service"
    })
  })

  test("makes a repository of a pull request's container in any source, and of an issue's only where issues lie in repositories", () => {
    expect(repositoryEntity(PULL_ELSEWHERE, "pull_request", API)).toEqual(repositoryCalled(API, "gitlab"))
    expect(repositoryEntity(PULL, "issue", API)).toEqual(repositoryCalled(API))
    expect(repositoryEntity(PULL_ELSEWHERE, "issue", API)).toBeUndefined()
    expect(repositoryEntity(ISSUE, "issue", "team:0001")).toBeUndefined()
    // An item that says nothing of where it lies is in no repository, whatever its source.
    expect(repositoryEntity(PULL, "pull_request", null)).toBeUndefined()
    expect(repositoryEntity(PULL, "issue", null)).toBeUndefined()
  })

  test("takes a document for a project by the beginning of its id", () => {
    expect(isProject("project:0301")).toBe(true)
    expect(isProject("document:project:0301")).toBe(false)
    expect(isProject("projects/0301")).toBe(false)
  })
})

describe("an issue's names", () => {
  test("are its key and the keys it had before, on the entity its object's id derives", () => {
    const db = timelineDatabase()

    const id = nameItem(db, ISSUE, "issue", called("OPS-7", { earlierKeys: ["ENG-102", "WEB-3"] }), NEWEST)

    expect(id).toBe(entityIdOf(ISSUE))
    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...ISSUE, label: "OPS-7", createdAt: CREATED })
    expect(names(db, id)).toEqual(["key:OPS-7", "key:ENG-102", "key:WEB-3"])
    for (const key of ["OPS-7", "ENG-102", "web 3"]) expect(resolveName(db, key)).toEqual(matches("issue", id))
    // Each is a name that code read, of the issue and of nothing else.
    expect(db.all("SELECT DISTINCT target_kind, target_id, origin, claim_id FROM alias")).toEqual([
      { target_kind: "entity", target_id: id, origin: "code", claim_id: null }
    ])
  })

  test("follow the issue through a new key: the newest version says what it is called, and the key before still finds it", () => {
    const db = timelineDatabase()
    nameItem(db, ISSUE, "issue", called("ENG-102"), NEWEST)

    const id = nameItem(db, ISSUE, "issue", called("OPS-7"), NEWER)

    // The entity is the one it was: it keeps the day it was made.
    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...ISSUE, label: "OPS-7", createdAt: CREATED })
    expect(names(db, id)).toEqual(["key:ENG-102", "key:OPS-7"])
    for (const key of ["ENG-102", "OPS-7"]) expect(resolveName(db, key)).toEqual(matches("issue", id))
  })

  test("of a version that arrives after a newer one are added, and the entity keeps what the newest calls it", () => {
    const db = timelineDatabase()
    nameItem(db, ISSUE, "issue", called("OPS-7"), NEWEST)

    const id = nameItem(db, ISSUE, "issue", called("ENG-102"), OLDER)

    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...ISSUE, label: "OPS-7", createdAt: CREATED })
    expect(names(db, id)).toEqual(["key:OPS-7", "key:ENG-102"])
    for (const key of ["OPS-7", "ENG-102"]) expect(resolveName(db, key)).toEqual(matches("issue", id))
  })

  test("of a version that is not the newest still make the entity when nothing has made it", () => {
    const db = timelineDatabase()

    const id = nameItem(db, ISSUE, "issue", called("ENG-102"), OLDER)

    expect(id).toBe(entityIdOf(ISSUE))
    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...ISSUE, label: "ENG-102", createdAt: CHANGED })
    expect(names(db, id)).toEqual(["key:ENG-102"])
  })

  test("name no repository where the source keeps issues elsewhere", () => {
    const db = timelineDatabase()

    const id = nameItem(db, ISSUE, "issue", called("ENG-102", { containerId: "team:0001" }), NEWEST)

    expect(repositories(db)).toEqual([])
    expect(db.all("SELECT target_id, alias FROM alias")).toEqual([{ target_id: id, alias: "ENG-102" }])
    expect(resolveName(db, "team:0001")).toEqual([])
  })

  test("name the repository an issue lies in where issues lie in repositories, the one a pull request there names too", () => {
    const db = timelineDatabase()
    const issue: ObjectRef = { ...PULL, objectId: "9001#220" }

    const id = nameItem(db, issue, "issue", called("#220", { containerId: SERVICE }), NEWEST)
    nameItem(db, PULL, "pull_request", called("#214", { containerId: SERVICE }), NEWER)

    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...issue, label: "#220", createdAt: CREATED })
    // The issue made the repository, at its own moment, and the pull request found it there.
    expect(repositories(db)).toEqual([SERVICE])
    expect(readEntity(db, repositoryId(SERVICE))).toEqual({ id: repositoryId(SERVICE), ...repositoryCalled(SERVICE), createdAt: CREATED })
    expect(names(db, repositoryId(SERVICE))).toEqual(["title:tallybrook/ledger-service", "title:ledger-service"])
    expect(resolveName(db, "#220")).toEqual(matches("issue", id))
  })

  test("name two issues by a key that one of them left and the other took: a lookup of it gives both", () => {
    const db = timelineDatabase()

    const moved = nameItem(db, ISSUE, "issue", called("OPS-7", { earlierKeys: ["ENG-102"] }), NEWEST)
    const next = nameItem(db, { ...ISSUE, objectId: "issue:4c1d" }, "issue", called("ENG-102"), NEWEST)

    expect(resolveName(db, "ENG-102")).toEqual(matches("issue", moved, next))
    expect(resolveName(db, "OPS-7")).toEqual(matches("issue", moved))
  })
})

describe("a pull request's names", () => {
  test("are its key, and for its repository the whole name and the name without the owner", () => {
    const db = timelineDatabase()

    const id = nameItem(db, PULL, "pull_request", called("#214", { containerId: SERVICE }), NEWEST)

    const repository = repositoryId(SERVICE)
    expect(id).toBe(entityIdOf(PULL))
    expect(readEntity(db, id)).toEqual({ id, type: "pull_request", ...PULL, label: "#214", createdAt: CREATED })
    expect(readEntity(db, repository)).toEqual({ id: repository, ...repositoryCalled(SERVICE), createdAt: CREATED })
    expect(names(db, id)).toEqual(["key:#214"])
    expect(names(db, repository)).toEqual(["title:tallybrook/ledger-service", "title:ledger-service"])
    for (const name of ["Tallybrook/Ledger-Service", "ledger service"]) {
      expect(resolveName(db, name)).toEqual(matches("repository", repository))
    }
    expect(resolveName(db, "#214")).toEqual(matches("pull_request", id))
    expect(resolveName(db, "214")).toEqual([])
  })

  test("name one repository for every item in it, and a key that two repositories share names both items", () => {
    const db = timelineDatabase()

    const first = nameItem(db, PULL, "pull_request", called("#214", { containerId: SERVICE }), NEWEST)
    nameItem(db, { ...PULL, objectId: "9001#215" }, "pull_request", called("#215", { containerId: SERVICE }), NEWER)
    const second = nameItem(db, { ...PULL, objectId: "9002#214" }, "pull_request", called("#214", { containerId: API }), NEWEST)

    expect(repositories(db)).toEqual([API, SERVICE])
    // The repository is the one the first item made: it keeps its day, and has each of its names once.
    expect(readEntity(db, repositoryId(SERVICE))?.createdAt).toBe(CREATED)
    expect(names(db, repositoryId(SERVICE))).toEqual(["title:tallybrook/ledger-service", "title:ledger-service"])
    expect(resolveName(db, "#214")).toEqual(matches("pull_request", first, second))
  })

  test("name a repository in whatever source the pull request is, also one that keeps its issues elsewhere", () => {
    const db = timelineDatabase()

    const id = nameItem(db, PULL_ELSEWHERE, "pull_request", called("#214", { containerId: API }), NEWEST)

    const repository = repositoryId(API, "gitlab")
    expect(readEntity(db, id)).toEqual({ id, type: "pull_request", ...PULL_ELSEWHERE, label: "#214", createdAt: CREATED })
    expect(readEntity(db, repository)).toEqual({ id: repository, ...repositoryCalled(API, "gitlab"), createdAt: CREATED })
    expect(names(db, repository)).toEqual(["title:tallybrook/api", "title:api"])
  })

  test("name the repository a version from before a move lay in, beside the one the pull request lies in now", () => {
    const db = timelineDatabase()
    const id = nameItem(db, PULL, "pull_request", called("#214", { containerId: SERVICE }), NEWEST)

    nameItem(db, PULL, "pull_request", called("#214", { containerId: API }), OLDER)

    expect(repositories(db)).toEqual([API, SERVICE])
    expect(readEntity(db, repositoryId(API))).toEqual({ id: repositoryId(API), ...repositoryCalled(API), createdAt: CHANGED })
    expect(names(db, repositoryId(API))).toEqual(["title:tallybrook/api", "title:api"])
    expect(names(db, id)).toEqual(["key:#214"])
  })

  test("give a repository with no owner in its name one name", () => {
    const db = timelineDatabase()

    nameItem(db, PULL, "pull_request", called("#1", { containerId: "ledger" }), NEWEST)

    expect(db.all("SELECT target_id, alias FROM alias WHERE kind = 'title'")).toEqual([
      { target_id: repositoryId("ledger"), alias: "ledger" }
    ])
  })

  test("give a repository that lies in a group of a group its whole name and what follows the last slash", () => {
    const db = timelineDatabase()
    const nested = "tallybrook/platform/ledger-service"

    nameItem(db, PULL, "pull_request", called("#1", { containerId: nested }), NEWEST)

    expect(names(db, repositoryId(nested))).toEqual(["title:tallybrook/platform/ledger-service", "title:ledger-service"])
    expect(resolveName(db, "platform/ledger-service")).toEqual([])
  })

  test.each(["", " ", "/"])("name no repository when the container is %j, of which nothing is left once folded", (containerId) => {
    const db = timelineDatabase()

    const id = nameItem(db, PULL, "pull_request", called("#1", { containerId }), NEWEST)

    expect(db.all("SELECT id, type FROM entity WHERE source = 'github'")).toEqual([{ id, type: "pull_request" }])
    expect(names(db, id)).toEqual(["key:#1"])
    expect(db.get("SELECT count(*) AS names FROM alias")).toEqual({ names: 1 })
  })
})

describe("a project's name", () => {
  test("is its title, and a new title renames it while the one before still finds it", () => {
    const db = timelineDatabase()

    const id = nameProject(db, PROJECT, "Billing migration", NEWEST)
    const made = readEntity(db, id)
    const renamed = nameProject(db, PROJECT, "Ledger move", NEWER)

    expect(id).toBe(entityIdOf(PROJECT))
    expect(made).toEqual({ id, type: "project", ...PROJECT, label: "Billing migration", createdAt: CREATED })
    expect(renamed).toBe(id)
    expect(readEntity(db, id)).toEqual({ ...made, label: "Ledger move" })
    expect(names(db, id)).toEqual(["title:Billing migration", "title:Ledger move"])
    for (const title of ["billing migration", "Ledger move"]) expect(resolveName(db, title)).toEqual(matches("project", id))
  })

  test("of a version that arrives after a newer one is added, and the project keeps what the newest calls it", () => {
    const db = timelineDatabase()
    nameProject(db, PROJECT, "Ledger move", NEWEST)

    const id = nameProject(db, PROJECT, "Billing migration", OLDER)

    expect(readEntity(db, id)).toEqual({ id, type: "project", ...PROJECT, label: "Ledger move", createdAt: CREATED })
    expect(names(db, id)).toEqual(["title:Ledger move", "title:Billing migration"])
  })

  test("that is empty makes the entity and no name", () => {
    const db = timelineDatabase()

    const id = nameProject(db, PROJECT, "", NEWEST)

    expect(readEntity(db, id)).toEqual({ id, type: "project", ...PROJECT, label: "", createdAt: CREATED })
    expect(names(db, id)).toEqual([])
    expect(db.get("SELECT count(*) AS names FROM alias")).toEqual({ names: 0 })
  })
})
