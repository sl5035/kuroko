import fs from "node:fs"
import { describe, expect, onTestFinished, test } from "vitest"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { seededRandom } from "../../src/platform/random"
import { insertClaim, openDatabase, openStore, type Db, type FactKey } from "../../src/store/index"
import { FakeClock, MemoryLogger, type TestCore } from "../../src/testing/index"
import { ACCOUNT, at, connect, OTHER_ACCOUNT, START } from "../ingest/support"
import { said } from "../ledger/support"
import { ownTempHome } from "../platform/support"
import { eventLoopTurn, ownTestCore } from "../server/support"
import { insert } from "../store/migrations/support"

// The word that marks everything the account brought, as it is written and as a name is folded, and three letters of
// it as the index of name parts keeps them. Nothing of the other account holds any of the three.
const TRACES = ["Wombat", "wombat", "wom"]

/** Who owns an issue: the one key each issue has. */
function ownerOf(subjectId: string): FactKey {
  return { subjectId, predicate: "owner" }
}

/** A connection of the test's own to a running core's database. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** Which of the traces a database file holds as it is now, whatever its log holds. */
function tracesIn(file: string): string[] {
  const bytes = fs.readFileSync(file)
  return TRACES.filter((trace) => bytes.includes(trace))
}

/** How many jobs a core says it has, which kinds its queue holds, and which of the traces its database file holds. */
async function stateOf({ client }: TestCore, own: Db) {
  return { jobs: (await client.call("health", {})).jobs, queued: own.all("SELECT kind FROM job"), inFile: tracesIn(own.file) }
}

/** Lets a core's background work go on, one job each time its clock lets it, until no step of a removal is queued. */
async function untilRemoved({ platform }: TestCore, own: Db): Promise<void> {
  while ((own.get<{ jobs: number }>("SELECT count(*) AS jobs FROM job WHERE kind = 'disconnect'")?.jobs ?? 0) > 0) {
    platform.clock.advance(0)
    await eventLoopTurn()
  }
}

describe("a core started on a data folder in which the removal of an account was begun", () => {
  test("tells whoever asked to hear of it which subjects' facts a step changed, and has the account's names overwritten in their rows, in their entries in the tables' indexes and in the index of name parts, once the log is emptied into the database file", async () => {
    // No promise for a whole file: a page the engine rearranged can keep a copy of a deleted row or entry in its unused part,
    // in a small store too, and the index of name parts a few letters that a page of its own began with.
    const temp = ownTempHome()
    const clock = new FakeClock(START)
    const db = openStore({ paths: temp.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null })
    connect(db, ACCOUNT)
    connect(db, OTHER_ACCOUNT)
    // Three issues of the account, each with its title as a name and an owner, and one of the other account's.
    const issues = [1, 2, 3].map((n) => {
      const issue = { accountId: ACCOUNT, source: "linear", objectId: `issue-${n}` }
      const id = ensureEntity(db, { ...issue, type: "issue", label: `ENG-${n}` }, at(0))
      const title = { alias: `Wombat rollout ${n}`, alias_norm: `wombat rollout ${n}`, kind: "title", origin: "code" }
      insert(db, "alias", { target_kind: "entity", target_id: id, ...title })
      insertClaim(db, said({ key: ownerOf(id), value: "wren", text: "Wren Wombat", at: at(1), object: issue }))
      recomputeKey(db, ownerOf(id), at(2))
      return id
    })
    const keptIssue = { accountId: OTHER_ACCOUNT, source: "linear", objectId: "issue-1" }
    const kept = ensureEntity(db, { ...keptIssue, type: "issue", label: "OPS-1" }, at(0))
    insertClaim(db, said({ key: ownerOf(kept), value: "theo", text: "Theo Brandt", at: at(1), object: keptIssue }))
    recomputeKey(db, ownerOf(kept), at(2))
    disconnectAccount({ db, clock, random: seededRandom(7) }, ACCOUNT)
    db.close()
    const asked = tracesIn(temp.paths.dbFile)

    const testCore = await ownTestCore({ clock: new FakeClock(START) }, temp)
    const { client, platform } = testCore
    const own = ownConnection(testCore)
    const entities = (): unknown[] => own.all("SELECT id FROM entity ORDER BY id")
    const told: { subjectIds: string[]; entities: unknown[] }[] = []
    client.on("facts.changed", ({ subjectIds }) => void told.push({ subjectIds, entities: entities() }))
    await client.subscribe(["facts.changed"])
    // The start took one step before the test could listen: two of the three issues, whichever the store listed first.
    const left = own.all<{ id: string }>("SELECT id FROM entity WHERE account_id = ?", ACCOUNT).map((entity) => entity.id)
    await untilRemoved(testCore, own)
    const whenItWasGone = { accounts: own.all("SELECT id FROM source_account"), entities: entities() }
    platform.clock.advance(1_999)
    const justBefore = await stateOf(testCore, own)
    platform.clock.advance(1)
    const after = await stateOf(testCore, own)

    expect(asked).toEqual(TRACES)
    expect(left).toHaveLength(1)
    expect(issues).toContain(left[0])
    // The one issue that was left is told of, by the step that took it.
    expect(told).toEqual([{ subjectIds: left, entities: [{ id: kept }] }])
    expect(whenItWasGone).toEqual({ accounts: [{ id: OTHER_ACCOUNT }], entities: [{ id: kept }] })
    // Every row is gone, and the file is as it was until the log is copied into it, two seconds after the last step.
    expect(justBefore).toEqual({ jobs: { pending: 1, running: 0, failed: 0 }, queued: [{ kind: TRUNCATE_LOG_JOB }], inFile: TRACES })
    expect(after).toEqual({ jobs: { pending: 0, running: 0, failed: 0 }, queued: [], inFile: [] })
    expect(fs.readFileSync(own.file).includes("Theo Brandt")).toBe(true)
  })
})
