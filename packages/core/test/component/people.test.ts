import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { z } from "zod"
import { personRef } from "../../src/connectors/contract"
import { entityIdOf, identityIdOf } from "../../src/ledger/ids"
import { openDatabase, readIdentity, readPrincipal, resolveName, type Db, type Identity } from "../../src/store/index"
import { FakeClock, type TestCore } from "../../src/testing/index"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

const SMALL = "fixture-small"
// The moment the tracker's handle for Sam Whitlock changes in the sample workspace.
const RENAMED_AT = Date.parse("2026-10-26T09:00:00.000Z")
// Who is who in the sample workspace, by the workspace's own word: each person's name, and their id in each source.
const PEOPLE = z
  .object({ people: z.array(z.object({ name: z.string(), ids: z.record(z.string(), z.string()) })) })
  .parse(JSON.parse(fs.readFileSync(path.join(SMALL_WORKSPACE, "workspace.json"), "utf8"))).people

/** A whole core that has loaded the sample workspace as far as its clock stands, and a connection of the test's own to its database. */
async function loaded(clock: FakeClock = clockAfter(SMALL_WORKSPACE)): Promise<TestCore & { db: Db }> {
  const testCore = await ownTestCore({ devMethods: true, clock })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  const db = openDatabase({ file: testCore.core.paths.dbFile, vecExtensionPath: null, logger: testCore.platform.logger })
  onTestFinished(() => db.close())
  return { ...testCore, db }
}

/** One of the workspace's people as one of its sources knows them. */
function known(db: Db, name: string, source: string): Identity {
  const id = PEOPLE.find((person) => person.name === name)?.ids[source]
  const identity = id === undefined ? undefined : readIdentity(db, identityIdOf(SMALL, source, personRef(source, id)))
  if (identity === undefined) throw new Error(`${name} has no identity of ${source}`)
  return identity
}

/** What a name finds: each person by what a read calls them, and each thing by its type. */
function found(db: Db, name: string): unknown[] {
  return resolveName(db, name).map((match) => (match.kind === "person" ? readPrincipal(db, match.principalId)?.displayName : match.type))
}

describe("the people of the sample workspace", () => {
  test("are seven for its fourteen identities: one person seen in the chat, the tracker and the documents is one, and a login of GitHub joins nobody", async () => {
    const { db } = await loaded()

    expect(db.get("SELECT count(*) AS identities, count(DISTINCT principal_id) AS people FROM identity")).toEqual({
      identities: 14,
      people: 7
    })
    // The copy of each name in the table is what a read works out: five people by the name their sources give, two by a login.
    expect(db.all<{ name: string | null }>("SELECT display_name AS name FROM principal ORDER BY 1").map(({ name }) => name)).toEqual([
      "Ines Calder",
      "Jonas Reiter",
      "Maya Okafor",
      "Sam Whitlock",
      "Theo Brandt",
      "mokafor",
      "tbrandt"
    ])
    // By the workspace's own word: the sources that vouch for an address know one person, under the name it gives them,
    // and GitHub, which vouches for none, knows another, who was made for its identity.
    for (const { name, ids } of PEOPLE) {
      const vouched = Object.keys(ids).filter((source) => source !== "github")
      const people = new Set(vouched.map((source) => known(db, name, source).principalId))
      const called = [...people].map((person) => readPrincipal(db, person)?.displayName)
      expect(called, name).toEqual([name])
      if (!("github" in ids)) continue
      const login = known(db, name, "github")
      expect(login.linkMethod, name).toBe("alone")
      expect(people.has(login.principalId), name).toBe(false)
    }
    expect(db.all("SELECT link_method AS method, count(*) AS identities FROM identity GROUP BY link_method ORDER BY link_method")).toEqual([
      { method: "alone", identities: 7 },
      { method: "email", identities: 7 }
    ])
  })

  test("are each found by every name a source gives them, and no name finds two", async () => {
    const { db } = await loaded()
    const names = db
      .all<{ name: string }>("SELECT DISTINCT alias_norm AS name FROM alias WHERE target_kind = 'identity' ORDER BY 1")
      .map(({ name }) => name)

    // A login finds the person GitHub alone knows, whom a read calls by that login.
    expect(Object.fromEntries(names.map((name) => [name, found(db, name)]))).toEqual({
      ines: ["Ines Calder"],
      "ines calder": ["Ines Calder"],
      jonas: ["Jonas Reiter"],
      "jonas reiter": ["Jonas Reiter"],
      maya: ["Maya Okafor"],
      "maya okafor": ["Maya Okafor"],
      mokafor: ["mokafor"],
      sam: ["Sam Whitlock"],
      "sam whitlock": ["Sam Whitlock"],
      tbrandt: ["tbrandt"],
      theo: ["Theo Brandt"],
      "theo brandt": ["Theo Brandt"],
      whit: ["Sam Whitlock"]
    })
    expect(resolveName(db, "Maya")).toEqual([{ kind: "person", principalId: known(db, "Maya Okafor", "slack").principalId }])
    // A handle that is the given name is no second row; a login that is the whole name is a handle, and so is the new handle.
    expect(db.all("SELECT kind, count(*) AS names FROM alias WHERE target_kind = 'identity' GROUP BY kind ORDER BY kind")).toEqual([
      { kind: "given", names: 12 },
      { kind: "handle", names: 3 },
      { kind: "name", names: 12 }
    ])
  })

  test("keep a renamed person whole: the new handle is a later version, and the identity, its person and its link are what they were", async () => {
    const { db, client, platform } = await loaded(new FakeClock(RENAMED_AT - 1))
    const before = known(db, "Sam Whitlock", "linear")
    expect(before).toMatchObject({ handle: "sam", linkMethod: "email", principalId: known(db, "Sam Whitlock", "slack").principalId })
    expect(resolveName(db, "whit")).toEqual([])

    // The next millisecond is the rename's: a second load brings that one event and no other.
    platform.clock.advance(1)
    await client.call("dev.seed", { path: SMALL_WORKSPACE })

    expect(known(db, "Sam Whitlock", "linear")).toEqual({ ...before, handle: "whit", lastSeenAt: "2026-10-26T09:00:00.000Z" })
    const sam = [{ kind: "person", principalId: before.principalId }]
    expect(resolveName(db, "whit")).toEqual(sam)
    expect(resolveName(db, "sam")).toEqual(sam)
    expect(readPrincipal(db, before.principalId)?.displayName).toBe("Sam Whitlock")
  })

  test("were last seen when an issue that names them last changed, also when somebody else changed it: whoever holds it and whoever gave it away", async () => {
    const { db } = await loaded()
    const lastSeen = (name: string): string => known(db, name, "linear").lastSeenAt

    // ENG-101 was last changed by Ines Calder, on the fifth: it is Theo Brandt's, who last acted on the third, and was Maya Okafor's.
    expect([lastSeen("Theo Brandt"), lastSeen("Maya Okafor")]).toEqual(["2026-11-05T09:10:00.000Z", "2026-11-05T09:10:00.000Z"])
    // ENG-102 is Sam Whitlock's, and its last change, his own, is the last event of the tracker that names him.
    expect(lastSeen("Sam Whitlock")).toBe("2026-10-30T16:00:00.000Z")
  })
})

describe("the things of the sample workspace", () => {
  test("are found by their names: ENG-101 is its issue, the project by its title, the repository with and without its owner", async () => {
    const { db } = await loaded()
    const entity = (source: string, objectId: string): string => entityIdOf({ accountId: SMALL, source, objectId })
    const issue = [{ kind: "entity", entityId: entity("linear", "issue:ENG-101"), type: "issue" }]
    const repository = [{ kind: "entity", entityId: entity("github", "repository:tallybrook/ledger-service"), type: "repository" }]

    expect(resolveName(db, "ENG-101")).toEqual(issue)
    expect(resolveName(db, "eng 101")).toEqual(issue)
    expect(resolveName(db, "Billing migration")).toEqual([
      { kind: "entity", entityId: entity("linear", "project:00000000-0000-4000-8000-000000000301"), type: "project" }
    ])
    expect(resolveName(db, "ledger-service")).toEqual(repository)
    expect(resolveName(db, "tallybrook/ledger-service")).toEqual(repository)
    expect(resolveName(db, "#214")).toEqual([
      { kind: "entity", entityId: entity("github", "pull_request:tallybrook/ledger-service#214"), type: "pull_request" }
    ])
    // A number is no key of a pull request without its sign: every sentence that holds one would find it.
    expect(resolveName(db, "214")).toEqual([])
    expect(db.all("SELECT type, label FROM entity ORDER BY type, label")).toEqual([
      { type: "issue", label: "ENG-101" },
      { type: "issue", label: "ENG-102" },
      { type: "project", label: "Billing migration" },
      { type: "pull_request", label: "#214" },
      { type: "repository", label: "tallybrook/ledger-service" }
    ])
    // No document but the project has a name, and no title of an issue or a pull request is one.
    expect(db.all("SELECT kind, alias FROM alias WHERE target_kind = 'entity' ORDER BY kind, alias")).toEqual([
      { kind: "key", alias: "#214" },
      { kind: "key", alias: "ENG-101" },
      { kind: "key", alias: "ENG-102" },
      { kind: "title", alias: "Billing migration" },
      { kind: "title", alias: "ledger-service" },
      { kind: "title", alias: "tallybrook/ledger-service" }
    ])
  })
})
