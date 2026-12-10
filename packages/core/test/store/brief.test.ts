import { describe, expect, test } from "vitest"
import {
  itemsInRepository,
  readEntity,
  repositoryHoldsLiveItem,
  resolveName,
  setAccountStatus,
  type Db,
  type Entity
} from "../../src/store/index"
import { ACCOUNT, append, at, issue, numberFourteen, removal } from "../ingest/support"
import { sampleBench } from "../server/support"
import { planOf } from "./support"

/** The sample workspace's repository, by its owner and its name. */
const REPOSITORY = "tallybrook/ledger-service"

/** The one thing a name names, as `readEntity` reads it. */
function thingNamed(db: Db, name: string): Entity {
  const [match, ...more] = resolveName(db, name)
  const entity = match?.kind === "entity" && more.length === 0 ? readEntity(db, match.entityId) : undefined
  if (entity === undefined) throw new Error(`the sample workspace has no one thing named ${name}`)
  return entity
}

describe("the items a GitHub address names", () => {
  test("are, for #214 of the sample's repository, its pull request alone, whatever the case of the repository's name", async () => {
    const { db } = await sampleBench()

    const found = itemsInRepository(db, REPOSITORY, "#214")

    expect(found.map((id) => readEntity(db, id))).toEqual([
      expect.objectContaining({ type: "pull_request", source: "github", label: "#214" })
    ])
    expect(itemsInRepository(db, "TallyBrook/Ledger-Service", "#214")).toEqual(found)
    expect(itemsInRepository(db, "tallybrook/web-portal", "#214")).toEqual([])
    expect(itemsInRepository(db, REPOSITORY, "#88")).toEqual([])

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(itemsInRepository(db, REPOSITORY, "#214")).toEqual([])
  })

  test("are GitHub's alone: another source's item of the same key, in a container of the repository's name, is none of them", async () => {
    const bench = await sampleBench()
    append(bench, [issue("issue-named-214", { key: "#214", containerId: REPOSITORY })])

    const found = itemsInRepository(bench.db, REPOSITORY, "#214")

    expect(found.map((id) => readEntity(bench.db, id))).toEqual([
      expect.objectContaining({ type: "pull_request", source: "github", label: "#214" })
    ])
  })

  test.each([
    ["deleted", "tombstone"],
    ["out of sight", "absent"]
  ] as const)("are none once the item is %s, and the repository's other items are found", async (_said, op) => {
    const bench = await sampleBench()
    const fourteen = numberFourteen("pull_request", 0)
    append(bench, [fourteen])

    expect(itemsInRepository(bench.db, REPOSITORY, "#14")).toHaveLength(1)

    append(bench, [removal(op, fourteen, at(1))])

    expect(itemsInRepository(bench.db, REPOSITORY, "#14")).toEqual([])
    expect(itemsInRepository(bench.db, REPOSITORY, "#214")).toHaveLength(1)
  })

  test("are found through the index of keys, each one's entity and account by their keys, and no table is read whole", async () => {
    const { db } = await sampleBench()

    const steps = planOf(db, (noting) => itemsInRepository(noting, REPOSITORY, "#214"))

    expect(steps).toContain("SEARCH h USING INDEX object_head_key (key=?)")
    expect(steps).toContain("SEARCH e USING INDEX sqlite_autoindex_entity_2 (account_id=? AND source=? AND object_id=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("whether a repository holds a live item", () => {
  test("is yes for the sample's repository, and no for its name under another source", async () => {
    const { db } = await sampleBench()

    const repository = thingNamed(db, "ledger-service")

    expect(repository).toMatchObject({ type: "repository", source: "github", label: REPOSITORY })
    expect(repositoryHoldsLiveItem(db, repository)).toBe(true)
    expect(repositoryHoldsLiveItem(db, { ...repository, source: "linear" })).toBe(false)
  })

  test("is no for a repository whose only item was deleted", async () => {
    const bench = await sampleBench()
    const attic = { accountId: ACCOUNT, source: "github", label: "tallybrook/attic" }
    const item = numberFourteen("pull_request", 0, { containerId: attic.label })
    append(bench, [item])

    expect(repositoryHoldsLiveItem(bench.db, attic)).toBe(true)

    append(bench, [removal("tombstone", item, at(1))])

    expect(repositoryHoldsLiveItem(bench.db, attic)).toBe(false)
  })

  test("is read through the index of containers, and no table is read whole", async () => {
    const { db } = await sampleBench()
    const repository = thingNamed(db, "ledger-service")

    const steps = planOf(db, (noting) => repositoryHoldsLiveItem(noting, repository))

    expect(steps).toBe("SEARCH object_head USING INDEX object_head_container (account_id=? AND source=? AND container_id=?)")
  })
})
