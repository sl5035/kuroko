import { describe, expect, test } from "vitest"
import {
  ensureEntity,
  recomputeKey,
  refoldKey,
  replaceObjectClaims,
  replaceReadingClaims,
  type ObjectClaim,
  type SourceEntity
} from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { KurokoError } from "../../src/platform/errors"
import { seededRandom, type Random } from "../../src/platform/random"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { resolveName, type NameMatch } from "../../src/store/aliases"
import { deleteObjectClaims, insertClaim, type FactKey, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import type { ObjectRef } from "../../src/store/events"
import { insert } from "../store/migrations/support"
import { ACCOUNT, believedOf, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { ISSUE_OBJECT, OWNER, said, unsound, type Said } from "./support"

// The first issue's entity was stored by hand, under another id than its names give: these tests make a second issue's.
const SECOND_ISSUE: ObjectRef = { ...ISSUE_OBJECT, objectId: "issue:ENG-102" }
/** When the store first took the issue in, and a day after it took in the change of owner. */
const FIRST = "2026-10-01T09:31:00.000Z"
const NEXT_DAY = "2026-10-11T00:00:00.000Z"
/** When a message is read again, a day after that. */
const LATER = "2026-10-12T00:00:00.000Z"
/** What a name of the issue gives while it is looked up. */
const THE_ISSUE: NameMatch[] = [{ kind: "entity", entityId: ISSUE, type: "issue" }]
/** The issue's state: a second key of the same subject. */
const STATUS: FactKey = { subjectId: ISSUE, predicate: "status" }
/** A message of a channel: an object of its own, which a model reads claims from. */
const MESSAGE: ObjectRef = { accountId: ACCOUNT, source: "slack", objectId: "message:C01/1" }
/** A pull request on github: there an owner is one of several at once. */
const PULL_REQUEST: ObjectRef = { accountId: "acct-code", source: "github", objectId: "pull_request:tallybrook/ledger-service#214" }

// The issue's owner as its tracker recorded it, five changes, and what three messages said of it: one agrees with the
// tracker's last change, one names somebody new after it, and one contradicts what the tracker held at the time.
const HISTORY: Said[] = [
  { value: "maya", at: CREATED },
  { value: "theo", at: CHANGED },
  { value: "", at: "2026-10-14T12:00:00.000Z" },
  { value: "sam", at: "2026-10-20T08:00:00.000Z" },
  { value: "theo", at: "2026-10-25T08:00:00.000Z" },
  written("theo", "2026-10-26T08:00:00.000Z", "message:C01/1"),
  written("ines", "2026-11-02T08:00:00.000Z", "message:C01/2"),
  written("jonas", "2026-10-05T08:00:00.000Z", "message:C01/3")
]
/** What those eight claims come to, in whatever order they arrive. */
const BELIEF =
  "maya[10-01T09:30,10-10T10:05) jonas[10-05T08:00,10-10T10:05):disputed theo[10-10T10:05,10-14T12:00) [10-14T12:00,10-20T08:00) sam[10-20T08:00,10-25T08:00) theo[10-25T08:00,open) ines[11-02T08:00,open):proposed"

/** What a message says: written text, one tier below a tracker's own word. Each message is an object of its own. */
function written(value: string, at: string, message = MESSAGE.objectId): Said {
  return { value, at, tier: 2, object: { ...MESSAGE, objectId: message } }
}

/** A claim as whoever read it from an object hands it on: what `said` makes of it, without the object. */
function read(claim: Said): ObjectClaim {
  const { accountId: _accountId, source: _source, objectId: _objectId, ...rest } = said(claim)
  return rest
}

/** Stores a name of the issue that a model read from a claim: nothing in the core writes such a name yet. */
function readFrom(db: Db, alias: string, claimId: string): void {
  insert(db, "alias", {
    target_kind: "entity",
    target_id: ISSUE,
    alias,
    alias_norm: alias,
    kind: "phrase",
    origin: "llm",
    claim_id: claimId
  })
}

/** Every stored name, in the order of the names. */
function names(db: Db): string[] {
  return db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)
}

/** The list in an order the random source decides. */
function shuffled<T>(items: readonly T[], random: Random): T[] {
  const mixed = [...items]
  for (let last = mixed.length - 1; last > 0; last--) {
    const other = random.int(last + 1)
    const moved = mixed[last]
    mixed[last] = mixed[other] as T
    mixed[other] = moved as T
  }
  return mixed
}

interface Version {
  value: string
  why: string | null
  rests: string
}

/** Every version in the order the rows were written: its value, why it was retracted, and the roles of the links it has. */
function versions(db: Db): Version[] {
  return db
    .all<{ id: number; value: string; why: string | null }>("SELECT id, value_key AS value, retract_reason AS why FROM fact ORDER BY id")
    .map(({ id, value, why }) => {
      const links = db.all<{ role: string }>("SELECT role FROM fact_claim WHERE fact_id = ? ORDER BY role", id)
      return { value, why, rests: links.map((link) => link.role).join(" ") }
    })
}

/** The versions that are no longer believed, each with its reason, in the order the rows were written: "theo:gone maya:rebounded". */
function retracted(db: Db): string {
  return versions(db)
    .filter(({ why }) => why !== null)
    .map(({ value, why }) => `${value}:${why}`)
    .join(" ")
}

function count(db: Db, table: "claim" | "fact" | "fact_claim"): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${table}`)?.total ?? -1
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** Every row of the versions and of their links, all columns. */
function rows(db: Db): { facts: object[]; links: object[] } {
  return { facts: db.all("SELECT * FROM fact ORDER BY id"), links: db.all("SELECT * FROM fact_claim ORDER BY fact_id, claim_id, role") }
}

/** The row of the believed version of a value, where only one is. */
function believedRow(db: Db, value: string): number {
  return db.get<{ id: number }>("SELECT id FROM fact WHERE value_key = ? AND retracted_at IS NULL", value)?.id ?? -1
}

/**
 * What every believed version of a key rests on, each claim named by what it says rather than by its id, which names its subject:
 * "…, maya@10-01T09:30 basis maya@10-01T09:30, maya@10-01T09:30 closes theo@10-10T10:05, …".
 */
function evidenceOf(db: Db, { subjectId, predicate }: FactKey): string {
  return db
    .all<{ value: string; from: string; role: string; claimed: string; at: string }>(
      `SELECT fact.value_key AS value, fact.valid_from AS "from", link.role, claim.value_key AS claimed, claim.effective_from AS at
       FROM fact CROSS JOIN fact_claim AS link ON link.fact_id = fact.id CROSS JOIN claim ON claim.id = link.claim_id
       WHERE fact.subject_id = ? AND fact.predicate = ? AND fact.retracted_at IS NULL`,
      subjectId,
      predicate
    )
    .map(({ value, from, role, claimed, at }) => `${value}@${from.slice(5, 16)} ${role} ${claimed}@${at.slice(5, 16)}`)
    .sort()
    .join(", ")
}

describe("ensureEntity", () => {
  test("makes the entity of an object under the id its names give, and returns it", () => {
    const db = timelineDatabase()
    // A thing of another kind beside the issue: with issues alone, a kind that is not the one given would pass.
    const project: ObjectRef = { ...ISSUE_OBJECT, objectId: "project:billing-migration" }

    const id = ensureEntity(db, { ...SECOND_ISSUE, type: "issue", label: "ENG-102" }, CHANGED)
    const projectId = ensureEntity(db, { ...project, type: "project", label: "Billing migration" }, CREATED)

    expect(id).toBe(entityIdOf(SECOND_ISSUE))
    expect(readEntity(db, id)).toEqual({ id, type: "issue", ...SECOND_ISSUE, label: "ENG-102", createdAt: CHANGED })
    expect(projectId).toBe(entityIdOf(project))
    expect(readEntity(db, projectId)).toEqual({
      id: projectId,
      type: "project",
      ...project,
      label: "Billing migration",
      createdAt: CREATED
    })
  })

  test("gives whoever meets the object again the same id and no second row, and takes the label it is called by now", () => {
    const db = timelineDatabase()
    const entity: SourceEntity = { ...SECOND_ISSUE, type: "issue", label: "ENG-102" }
    const id = ensureEntity(db, entity, CREATED)

    expect(ensureEntity(db, { ...entity, label: "OPS-7" }, CHANGED)).toBe(id)

    expect(readEntity(db, id)).toMatchObject({ label: "OPS-7", createdAt: CREATED })
    expect(db.get("SELECT count(*) AS entities FROM entity")).toEqual({ entities: 2 })
  })
})

describe("recomputeKey", () => {
  test("a first value is one open stretch", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "maya", at: CREATED }))

    expect(recomputeKey(db, OWNER, FIRST)).toEqual({ retracted: 0, inserted: 1, kept: 0 })

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open)")
    expect(versions(db)).toEqual([{ value: "maya", why: null, rests: "basis" }])
  })

  test("a later value closes the earlier one: one version retracted as closed, two stored, and the open one kept as history", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    recomputeKey(db, OWNER, FIRST)
    insertClaim(db, said({ value: "theo", at: CHANGED }))

    expect(recomputeKey(db, OWNER, RECORDED)).toEqual({ retracted: 1, inserted: 2, kept: 0 })

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(
      db.all("SELECT value_key AS value, recorded_at AS recorded, retracted_at AS retracted, retract_reason AS why FROM fact ORDER BY id")
    ).toEqual([
      { value: "maya", recorded: FIRST, retracted: RECORDED, why: "closed" },
      { value: "theo", recorded: RECORDED, retracted: null, why: null },
      { value: "maya", recorded: RECORDED, retracted: null, why: null }
    ])
    expect(unsound(db, OWNER)).toEqual([])
  })

  test("a change that arrives late lands where its own time puts it, and leaves the current stretch its row", () => {
    const db = timelineDatabase()
    const current = (): object[] => db.all("SELECT id, recorded_at AS recorded FROM fact WHERE value_key = 'sam'")
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "sam", at: "2026-10-20T08:00:00.000Z" }))
    recomputeKey(db, OWNER, "2026-10-20T08:01:00.000Z")
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-20T08:00) sam[10-20T08:00,open)")
    expect(current()).toEqual([{ id: 1, recorded: "2026-10-20T08:01:00.000Z" }])
    // Theo's change is ten days older than Sam's, and the store hears of it a day after Sam's.
    insertClaim(db, said({ value: "theo", at: CHANGED }))

    expect(recomputeKey(db, OWNER, "2026-10-21T00:00:00.000Z")).toEqual({ retracted: 1, inserted: 2, kept: 1 })

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,10-20T08:00) sam[10-20T08:00,open)")
    expect(retracted(db)).toBe("maya:rebounded")
    expect(current()).toEqual([{ id: 1, recorded: "2026-10-20T08:01:00.000Z" }])
    expect(unsound(db, OWNER)).toEqual([])
  })

  test("200 orders of arrival, folded after every claim or once at the end, give one belief", () => {
    const db = timelineDatabase()
    const random = seededRandom(12345)
    const beliefs = new Set<string>()

    for (let run = 0; run < 200; run += 1) {
      // Each order has an issue of its own in the one database: its tracker's claims are read from it, the others from messages.
      const issue: ObjectRef = { ...ISSUE_OBJECT, objectId: `issue:RUN-${run}` }
      const key: FactKey = { subjectId: ensureEntity(db, { ...issue, type: "issue", label: `RUN-${run}` }, CREATED), predicate: "owner" }
      shuffled(HISTORY, random).forEach((claim, arrival) => {
        insertClaim(db, said({ ...claim, key, object: claim.object ?? issue }))
        // An even run folds as each claim arrives, an odd one only once all eight are there.
        if (run % 2 === 1) return
        recomputeKey(db, key, `2026-11-10T00:0${arrival}:00.000Z`)
        expect(unsound(db, key), `run ${run}, claim ${arrival}`).toEqual([])
      })
      recomputeKey(db, key, "2026-11-11T00:00:00.000Z")
      expect(unsound(db, key), `run ${run}`).toEqual([])
      expect(recomputeKey(db, key, "2026-11-12T00:00:00.000Z"), `run ${run}`).toEqual({ retracted: 0, inserted: 0, kept: 7 })
      beliefs.add(believedOf(db, key))
    }

    expect([...beliefs]).toEqual([BELIEF])
  })

  test("a key with 60 past values takes a 61st: one current value, and 59 versions left alone", () => {
    const db = timelineDatabase()
    // One owner a day from the first of January, 28 days to a month: the sixtieth is the fourth of March.
    for (let day = 0; day < 60; day += 1) {
      const date = `2026-0${1 + Math.floor(day / 28)}-${String(1 + (day % 28)).padStart(2, "0")}`
      insertClaim(db, said({ value: `person-${day}`, at: `${date}T00:00:00.000Z` }))
    }

    expect(recomputeKey(db, OWNER, "2026-04-01T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 60, kept: 0 })
    insertClaim(db, said({ value: "person-60", at: "2026-05-01T00:00:00.000Z" }))
    expect(recomputeKey(db, OWNER, "2026-05-01T00:01:00.000Z")).toEqual({ retracted: 1, inserted: 2, kept: 59 })

    expect(db.all("SELECT value_key AS value FROM fact WHERE retracted_at IS NULL AND valid_to IS NULL")).toEqual([{ value: "person-60" }])
    expect(db.get("SELECT count(*) AS believed FROM fact WHERE retracted_at IS NULL")).toEqual({ believed: 61 })
    expect(retracted(db)).toBe("person-59:closed")
    expect(unsound(db, OWNER)).toEqual([])
  })

  test("a claim under another predicate changes no row of the first key", () => {
    const db = timelineDatabase()
    const owners = (): object[] => db.all("SELECT * FROM fact WHERE predicate = 'owner' ORDER BY id")
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "theo", at: CHANGED }))
    recomputeKey(db, OWNER, RECORDED)
    const before = owners()
    insertClaim(db, said({ value: "state-2", at: NEXT_DAY, key: STATUS, kind: "category", text: "In Review", category: "started" }))

    expect(recomputeKey(db, STATUS, "2026-10-11T00:01:00.000Z")).toEqual({ retracted: 0, inserted: 1, kept: 0 })

    expect(before).toHaveLength(2)
    expect(owners()).toEqual(before)
    expect(db.all("SELECT value_key AS value, value_category AS category FROM fact WHERE predicate = 'status'")).toEqual([
      { value: "state-2", category: "started" }
    ])
  })

  test("a status whose category changed is restated with the new category", () => {
    const db = timelineDatabase()
    const state: Said = { value: "state-2", at: CREATED, key: STATUS, kind: "category", text: "In Review" }
    insertClaim(db, said({ ...state, category: "started" }))
    recomputeKey(db, STATUS, RECORDED)
    // The same state, text and time give the claim the same id: the claim that went and the one that came are one fold.
    deleteObjectClaims(db, ISSUE_OBJECT)
    insertClaim(db, said({ ...state, category: "done" }))

    expect(recomputeKey(db, STATUS, NEXT_DAY)).toEqual({ retracted: 1, inserted: 1, kept: 0 })

    expect(db.all("SELECT value_category AS category, retract_reason AS why FROM fact ORDER BY id")).toEqual([
      { category: "started", why: "restated" },
      { category: "done", why: null }
    ])
  })

  test("what a meeting said is proposed until the tracker shows it, and is then evidence of the asserted stretch", () => {
    const db = timelineDatabase()
    const dueDate: FactKey = { subjectId: ISSUE, predicate: "due_date" }
    // A line of a meeting's transcript is an object of the account the meeting log keeps, and speech is the weakest word.
    const line: ObjectRef = { accountId: "meetings", source: "meeting", objectId: "transcript_segment:meeting-1/4" }
    insertAccount(db, { id: "meetings", source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: CREATED })
    const due = (value: string, at: string, more: Partial<Said> = {}): Said => ({ value, at, kind: "date", key: dueDate, ...more })
    insertClaim(db, said(due("2026-11-14", CREATED)))
    insertClaim(db, said(due("2026-11-21", "2026-11-04T15:01:00.000Z", { tier: 3, object: line })))
    recomputeKey(db, dueDate, "2026-11-04T15:02:00.000Z")
    expect(believedOf(db, dueDate)).toBe("2026-11-14[10-01T09:30,open) 2026-11-21[11-04T15:01,open):proposed")
    insertClaim(db, said(due("2026-11-21", "2026-11-05T09:10:00.000Z", { ordinal: 1 })))

    expect(recomputeKey(db, dueDate, "2026-11-05T09:11:00.000Z")).toEqual({ retracted: 2, inserted: 2, kept: 0 })

    expect(believedOf(db, dueDate)).toBe("2026-11-14[10-01T09:30,11-05T09:10) 2026-11-21[11-05T09:10,open)")
    expect(versions(db)).toEqual([
      { value: "2026-11-21", why: "gone", rests: "basis" },
      { value: "2026-11-14", why: "closed", rests: "basis" },
      { value: "2026-11-21", why: null, rests: "basis corroborates" },
      { value: "2026-11-14", why: null, rests: "basis closes" }
    ])
  })

  test("two claims of one value at one instant are stored as one stretch, not refused as two", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "theo", at: CHANGED }))
    // Two messages say the same two things: that Sam owned the issue in Maya's time, and that Ines owns it after Theo.
    for (const message of ["message:C01/5", "message:C02/5"]) {
      insertClaim(db, said(written("sam", "2026-10-05T08:00:00.000Z", message)))
      insertClaim(db, said({ ...written("ines", "2026-10-20T08:00:00.000Z", message), ordinal: 1 }))
    }

    expect(recomputeKey(db, OWNER, "2026-10-21T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 4, kept: 0 })

    expect(believedOf(db, OWNER)).toBe(
      "maya[10-01T09:30,10-10T10:05) sam[10-05T08:00,10-10T10:05):disputed theo[10-10T10:05,open) ines[10-20T08:00,open):proposed"
    )
    expect(versions(db)).toEqual([
      { value: "ines", why: null, rests: "basis corroborates" },
      { value: "theo", why: null, rests: "basis" },
      { value: "sam", why: null, rests: "basis corroborates" },
      { value: "maya", why: null, rests: "basis closes disputes disputes" }
    ])
  })

  test("two values at one instant, after two earlier stretches: the later is stored, and the stretch before it names it", () => {
    const db = timelineDatabase()
    insertClaim(db, said({ value: "ines", at: "2026-09-01T00:00:00.000Z" }))
    insertClaim(db, said({ value: "maya", at: CREATED, ordinal: 1 }))
    // Sam and then Theo within one instant. Sam's stretch is not kept, so Maya's has to name Theo's: the table holds no other.
    insertClaim(db, said({ value: "sam", at: CHANGED, ordinal: 2 }))
    insertClaim(db, said({ value: "theo", at: CHANGED, ordinal: 3 }))

    expect(recomputeKey(db, OWNER, RECORDED)).toEqual({ retracted: 0, inserted: 3, kept: 0 })

    expect(believedOf(db, OWNER)).toBe("ines[09-01T00:00,10-01T09:30) maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(unsound(db, OWNER)).toEqual([])
  })

  test("an owner that only a message names is proposed, and a decision that a message states is asserted", () => {
    const db = timelineDatabase()
    const decision: FactKey = { subjectId: ISSUE, predicate: "decision" }
    insertClaim(db, said(written("theo", CHANGED, "message:C01/1")))
    insertClaim(db, said({ ...written("3", CHANGED, "message:C01/2"), kind: "text", text: "Retry three times", key: decision }))

    recomputeKey(db, OWNER, RECORDED)
    recomputeKey(db, decision, RECORDED)

    expect(believedOf(db, OWNER)).toBe("theo[10-10T10:05,open):proposed")
    expect(believedOf(db, decision)).toBe("3[10-10T10:05,open)")
  })

  test("the subject's source decides whether a key holds one value: an owner on github holds several", () => {
    const db = timelineDatabase()
    insertAccount(db, {
      id: "acct-code",
      source: "github",
      label: "A made-up organisation",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    const assignees: FactKey = {
      subjectId: ensureEntity(db, { ...PULL_REQUEST, type: "pull_request", label: "#214" }, CREATED),
      predicate: "owner"
    }
    const assigned = (value: string, at: string, op: Said["op"] = "add"): Said => ({ value, at, op, key: assignees, object: PULL_REQUEST })
    insertClaim(db, said(assigned("theo", "2026-10-27T11:00:00.000Z")))
    insertClaim(db, said(assigned("maya", "2026-10-28T09:00:00.000Z")))
    insertClaim(db, said(assigned("theo", "2026-10-30T09:00:00.000Z", "remove")))
    insertClaim(db, said(assigned("theo", "2026-11-01T09:00:00.000Z")))
    // A message names a third person: weaker than the pull request's own record, it gives nothing on a key of several values.
    insertClaim(db, said({ ...written("ines", "2026-10-29T09:00:00.000Z"), op: "add", key: assignees }))
    // The same kind of claim about the issue on linear, where an owner is one at a time: the second ends the first.
    insertClaim(db, said({ value: "ines", at: CREATED, op: "add" }))
    insertClaim(db, said({ value: "sam", at: CHANGED, op: "add" }))
    // And the pull request's own state: on github it is the owner that holds several, so a state still ends the one before.
    const state: FactKey = { subjectId: assignees.subjectId, predicate: "status" }
    insertClaim(db, said({ value: "open", at: CREATED, kind: "category", category: "started", key: state, object: PULL_REQUEST }))
    insertClaim(db, said({ value: "merged", at: CHANGED, kind: "category", category: "completed", key: state, object: PULL_REQUEST }))

    expect(recomputeKey(db, assignees, "2026-11-01T10:00:00.000Z")).toEqual({ retracted: 0, inserted: 3, kept: 0 })
    expect(recomputeKey(db, OWNER, "2026-11-01T10:00:00.000Z")).toEqual({ retracted: 0, inserted: 2, kept: 0 })
    expect(recomputeKey(db, state, "2026-11-01T10:00:00.000Z")).toEqual({ retracted: 0, inserted: 2, kept: 0 })

    expect(believedOf(db, assignees)).toBe("theo[10-27T11:00,10-30T09:00) maya[10-28T09:00,open) theo[11-01T09:00,open)")
    expect(believedOf(db, OWNER)).toBe("ines[10-01T09:30,10-10T10:05) sam[10-10T10:05,open)")
    expect(believedOf(db, state)).toBe("open[10-01T09:30,10-10T10:05) merged[10-10T10:05,open)")
    expect(db.all("SELECT DISTINCT subject_id AS subject, predicate, single FROM fact ORDER BY single, predicate")).toEqual([
      { subject: assignees.subjectId, predicate: "owner", single: 0 },
      { subject: ISSUE, predicate: "owner", single: 1 },
      { subject: assignees.subjectId, predicate: "status", single: 1 }
    ])
  })

  test("does nothing for a key nothing is claimed about, and for a subject that is no entity", () => {
    const db = timelineDatabase()
    // The issue's state is claimed and not folded: what is asked about is its owner, and a subject that was never stored.
    insertClaim(db, said({ value: "state-1", at: CREATED, key: STATUS, kind: "category", category: "todo" }))

    expect(recomputeKey(db, OWNER, RECORDED)).toEqual({ retracted: 0, inserted: 0, kept: 0 })
    expect(recomputeKey(db, { subjectId: "entity-nowhere", predicate: "status" }, RECORDED)).toEqual({ retracted: 0, inserted: 0, kept: 0 })

    expect(count(db, "fact")).toBe(0)
  })

  test("refuses a predicate the table of predicates does not hold", () => {
    const db = timelineDatabase()
    const reviewer: FactKey = { subjectId: ISSUE, predicate: "reviewer" }

    expect(() => recomputeKey(db, reviewer, RECORDED)).toThrow(/^predicate = reviewer is not one of owner, status, due_date, decision$/)
    expect(() => recomputeKey(db, reviewer, RECORDED)).toThrow(KurokoError)
  })
})

describe("refoldKey", () => {
  /** When Sam took the issue over, by its tracker's word, when the key was folded, and the next day. */
  const TAKEN_OVER = "2026-10-20T08:00:00.000Z"
  const FOLDED = "2026-10-20T08:01:00.000Z"
  const AGAIN = "2026-10-21T00:00:00.000Z"

  /** The issue's owner as its tracker recorded it, Maya, then Theo, then Sam, folded once: three believed versions. */
  function owned(db: Db): void {
    insertClaim(db, said({ value: "maya", at: CREATED }))
    insertClaim(db, said({ value: "theo", at: CHANGED }))
    insertClaim(db, said({ value: "sam", at: TAKEN_OVER }))
    recomputeKey(db, OWNER, FOLDED)
  }

  test("finds a sound key as it is: every believed version kept, and nothing retracted, stored or linked again", () => {
    const db = timelineDatabase()
    owned(db)
    const before = changes(db)
    const sound = rows(db)

    expect(refoldKey(db, OWNER, AGAIN)).toEqual({ retracted: 0, inserted: 0, kept: 3, relinked: 0 })

    expect(changes(db) - before).toBe(0)
    expect(rows(db)).toEqual(sound)
  })

  test("stores again a believed version that was deleted, so the key believes what it did, and finds nothing more the next time", () => {
    const db = timelineDatabase()
    owned(db)
    const belief = believedOf(db, OWNER)
    // Theo's, the middle one: Maya's version names it as what closed hers, so it has to come back under the name it had.
    db.run("DELETE FROM fact WHERE id = ?", believedRow(db, "theo"))

    expect(refoldKey(db, OWNER, AGAIN)).toEqual({ retracted: 0, inserted: 1, kept: 2, relinked: 0 })

    expect(believedOf(db, OWNER)).toBe(belief)
    expect(unsound(db, OWNER)).toEqual([])
    expect(refoldKey(db, OWNER, "2026-10-22T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 3, relinked: 0 })
  })

  test("stores again the open version that was retracted by hand, and leaves that retraction as history", () => {
    const db = timelineDatabase()
    owned(db)
    const belief = believedOf(db, OWNER)
    // A retraction is the one update the table takes.
    db.run("UPDATE fact SET retracted_at = ?, retract_reason = 'gone' WHERE id = ?", FOLDED, believedRow(db, "sam"))

    expect(refoldKey(db, OWNER, AGAIN)).toEqual({ retracted: 0, inserted: 1, kept: 2, relinked: 0 })

    expect(believedOf(db, OWNER)).toBe(belief)
    expect(retracted(db)).toBe("sam:gone")
  })

  test("200 orders of arrival leave every believed version resting on what a fold of all the claims gives, the same in each", () => {
    const db = timelineDatabase()
    const random = seededRandom(12345)
    const evidences = new Set<string>()

    for (let run = 0; run < 200; run += 1) {
      // The orders of the test of recomputeKey: an even run folds as each claim arrives, an odd one once all eight are there.
      const issue: ObjectRef = { ...ISSUE_OBJECT, objectId: `issue:RUN-${run}` }
      const key: FactKey = { subjectId: ensureEntity(db, { ...issue, type: "issue", label: `RUN-${run}` }, CREATED), predicate: "owner" }
      shuffled(HISTORY, random).forEach((claim, arrival) => {
        insertClaim(db, said({ ...claim, key, object: claim.object ?? issue }))
        if (run % 2 === 0) recomputeKey(db, key, `2026-11-10T00:0${arrival}:00.000Z`)
      })
      recomputeKey(db, key, "2026-11-11T00:00:00.000Z")

      expect(refoldKey(db, key, "2026-11-12T00:00:00.000Z"), `run ${run}`).toEqual({ retracted: 0, inserted: 0, kept: 7, relinked: 0 })
      evidences.add(evidenceOf(db, key))
    }

    expect([...evidences]).toHaveLength(1)
  })

  test("folds no subject that an account on its way out holds, nor one that is gone, and writes nothing", () => {
    const db = timelineDatabase()
    owned(db)
    // A claim the fold would store a version for, were the subject read: Ines after Sam.
    insertClaim(db, said({ value: "ines", at: "2026-10-20T12:00:00.000Z" }))
    setAccountStatus(db, ACCOUNT, "disconnected")
    const before = changes(db)
    const held = rows(db)

    expect(refoldKey(db, OWNER, AGAIN)).toBeUndefined()
    expect(refoldKey(db, { subjectId: "entity-nowhere", predicate: "owner" }, AGAIN)).toBeUndefined()

    expect(changes(db) - before).toBe(0)
    expect(rows(db)).toEqual(held)
  })

  test("refuses a predicate the table of predicates does not hold, and writes nothing", () => {
    const db = timelineDatabase()
    owned(db)
    const wombat: FactKey = { subjectId: ISSUE, predicate: "wombat" }
    // As a model's reply could have named it, read from a message.
    insertClaim(db, said({ ...written("maya", CHANGED), key: wombat }))
    const before = changes(db)
    const held = rows(db)

    expect(() => refoldKey(db, wombat, AGAIN)).toThrow(/^predicate = wombat is not one of owner, status, due_date, decision$/)
    expect(() => refoldKey(db, wombat, AGAIN)).toThrow(KurokoError)

    expect(changes(db) - before).toBe(0)
    expect(rows(db)).toEqual(held)
  })

  test("retracts as gone every believed version of a key whose every claim went, and then finds its history as it is", () => {
    const db = timelineDatabase()
    owned(db)
    db.run("DELETE FROM claim WHERE subject_id = ? AND predicate = 'owner'", ISSUE)

    expect(refoldKey(db, OWNER, AGAIN)).toEqual({ retracted: 3, inserted: 0, kept: 0, relinked: 0 })

    expect(believedOf(db, OWNER)).toBe("")
    expect(retracted(db)).toBe("sam:gone theo:gone maya:gone")
    // Retracted history alone, with no claim and no believed version: there is nothing to write.
    const before = changes(db)
    const held = rows(db)
    expect(refoldKey(db, OWNER, "2026-10-22T00:00:00.000Z")).toEqual({ retracted: 0, inserted: 0, kept: 0, relinked: 0 })
    expect(changes(db) - before).toBe(0)
    expect(rows(db)).toEqual(held)
  })
})

describe("replaceObjectClaims", () => {
  // What the issue's own record says: Maya from the start, Theo since the change, and a state that is still to do.
  const maya = read({ value: "maya", at: CREATED })
  const theo = read({ value: "theo", at: CHANGED, ordinal: 1 })
  const todo = read({ value: "state-1", at: CREATED, key: STATUS, kind: "category", text: "Todo", category: "todo", ordinal: 2 })

  test("stores an object's claims under the object, and names the keys whose facts changed, by subject and then predicate", () => {
    const db = timelineDatabase()
    const topic = "topic-billing"
    insert(db, "entity", { id: topic, type: "topic", label: "Billing migration", created_at: CREATED })
    // What one message says of two subjects: who owns the topic, what was decided on it, and who is to take the issue.
    const messageSays = [
      read({ ...written("ines", NEXT_DAY), key: { subjectId: topic, predicate: "owner" } }),
      read({ ...written("3", NEXT_DAY), kind: "text", key: { subjectId: topic, predicate: "decision" }, ordinal: 1 }),
      read({ ...written("sam", NEXT_DAY), ordinal: 2 })
    ]

    // Neither list is in the order of its keys: the state comes before the owners, and the topic before the issue.
    expect(replaceObjectClaims(db, ISSUE_OBJECT, [todo, maya, theo], RECORDED)).toEqual([OWNER, STATUS])
    expect(replaceObjectClaims(db, MESSAGE, messageSays, "2026-10-11T00:01:00.000Z")).toEqual([
      OWNER,
      { subjectId: topic, predicate: "decision" },
      { subjectId: topic, predicate: "owner" }
    ])

    expect(db.all("SELECT account_id, source, object_id, count(*) AS claims FROM claim GROUP BY 1, 2, 3 ORDER BY 3")).toEqual([
      { account_id: ACCOUNT, source: "linear", object_id: "issue:ENG-101", claims: 3 },
      { account_id: ACCOUNT, source: "slack", object_id: "message:C01/1", claims: 3 }
    ])
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open) sam[10-11T00:00,open):proposed")
    expect(believedOf(db, STATUS)).toBe("state-1[10-01T09:30,open)")
    expect(believedOf(db, { subjectId: topic, predicate: "decision" })).toBe("3[10-11T00:00,open)")
    expect(believedOf(db, { subjectId: topic, predicate: "owner" })).toBe("ines[10-11T00:00,open):proposed")
  })

  test("a claim that names another object is stored under the object being replaced, where the next reading of it finds the claim", () => {
    const db = timelineDatabase()
    // The other object shares none of its three names with the issue, and its account is stored, so the table would take
    // the claim under it.
    insertAccount(db, {
      id: "acct-code",
      source: "github",
      label: "A made-up organisation",
      config: {},
      status: "connected",
      createdAt: CREATED
    })
    // A whole claim, as whoever derived its id has it in hand: the type takes one, since it only leaves the object's names out.
    const whole = said({ value: "maya", at: CREATED, object: PULL_REQUEST })

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [whole], RECORDED)).toEqual([OWNER])

    expect(db.all("SELECT account_id, source, object_id FROM claim")).toEqual([
      { account_id: ACCOUNT, source: "linear", object_id: "issue:ENG-101" }
    ])
    expect(replaceObjectClaims(db, ISSUE_OBJECT, [], NEXT_DAY)).toEqual([OWNER])
    expect(count(db, "claim")).toBe(0)
  })

  test("the same claims again change no fact, and every believed version has its evidence again", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [todo, maya, theo], RECORDED)

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [todo, maya, theo], NEXT_DAY)).toEqual([])

    expect(versions(db)).toEqual([
      { value: "theo", why: null, rests: "basis" },
      { value: "maya", why: null, rests: "basis closes" },
      { value: "state-1", why: null, rests: "basis" }
    ])
    expect(unsound(db, OWNER)).toEqual([])
    // That evidence was linked again: the delete of an object's claims alone takes every link, and leaves no version sound.
    deleteObjectClaims(db, ISSUE_OBJECT)
    expect(count(db, "fact_claim")).toBe(0)
    expect(unsound(db, OWNER).sort()).toEqual(["version 1 rests on 0 bases", "version 2 rests on 0 bases"])
  })

  test("a version that a new reading of its object retracts keeps its row, and loses the evidence that object gave it", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [maya], FIRST)

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [maya, theo], RECORDED)).toEqual([OWNER])

    expect(versions(db)).toEqual([
      { value: "maya", why: "closed", rests: "" },
      { value: "theo", why: null, rests: "basis" },
      { value: "maya", why: null, rests: "basis closes" }
    ])
    expect(db.all("SELECT recorded_at AS recorded, retracted_at AS retracted FROM fact ORDER BY id")).toEqual([
      { recorded: FIRST, retracted: RECORDED },
      { recorded: RECORDED, retracted: null },
      { recorded: RECORDED, retracted: null }
    ])
  })

  test("a key that only the earlier claims spoke of is brought up to date too", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [todo, maya, theo], RECORDED)

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [maya, theo], NEXT_DAY)).toEqual([STATUS])

    expect(believedOf(db, STATUS)).toBe("")
    expect(retracted(db)).toBe("state-1:gone")
  })

  test("a claim that went is folded as a late one is: the value before it stands open again, and nothing is deleted", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [maya, theo], RECORDED)

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [maya], NEXT_DAY)).toEqual([OWNER])

    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,open)")
    expect(retracted(db)).toBe("theo:gone maya:rebounded")
    expect(count(db, "fact")).toBe(3)
  })

  test("an object that can no longer be seen has no claim, and its facts are retracted as gone", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [todo, maya, theo], RECORDED)

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [], NEXT_DAY)).toEqual([OWNER, STATUS])

    expect(count(db, "claim")).toBe(0)
    expect(retracted(db)).toBe("theo:gone maya:gone state-1:gone")
    expect(count(db, "fact")).toBe(3)
    expect(replaceObjectClaims(db, ISSUE_OBJECT, [], "2026-10-12T00:00:00.000Z")).toEqual([])
  })

  test("leaves another object's claims about the same key in place", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [maya], FIRST)
    // A message names Maya too, days later: it supports the stretch that is there, and so changes no fact.
    expect(replaceObjectClaims(db, MESSAGE, [read(written("maya", CHANGED))], RECORDED)).toEqual([])

    expect(replaceObjectClaims(db, ISSUE_OBJECT, [maya], NEXT_DAY)).toEqual([])

    expect(versions(db)).toEqual([{ value: "maya", why: null, rests: "basis corroborates" }])
    expect(db.all("SELECT object_id FROM claim ORDER BY object_id")).toEqual([
      { object_id: "issue:ENG-101" },
      { object_id: "message:C01/1" }
    ])
  })

  test("takes the names a model read from the claims it replaces, one stored again under its id too, and leaves another object's", () => {
    const db = timelineDatabase()
    const sam = read(written("sam", NEXT_DAY))
    const ines = read(written("ines", "2026-10-15T08:00:00.000Z"))
    const jonas = written("jonas", "2026-10-20T08:00:00.000Z", "message:C01/2")
    replaceObjectClaims(db, MESSAGE, [sam, ines], RECORDED)
    replaceObjectClaims(db, { ...MESSAGE, objectId: "message:C01/2" }, [read(jonas)], RECORDED)
    readFrom(db, "the ledger work", sam.id)
    readFrom(db, "the payments work", ines.id)
    readFrom(db, "the billing work", said(jonas).id)
    expect(resolveName(db, "the ledger work")).toEqual(THE_ISSUE)

    // The message is read again: it names Sam still, in the same claim, and Ines no more.
    replaceObjectClaims(db, MESSAGE, [sam], LATER)

    expect(names(db)).toEqual(["the billing work"])
    expect(resolveName(db, "the ledger work")).toEqual([])
    expect(resolveName(db, "the payments work")).toEqual([])
    expect(resolveName(db, "the billing work")).toEqual(THE_ISSUE)
    expect(db.all("SELECT id FROM claim WHERE object_id = ?", MESSAGE.objectId)).toEqual([{ id: sam.id }])
  })

  test("when one claim is refused, the object keeps the claims and the facts it had", () => {
    const db = timelineDatabase()
    replaceObjectClaims(db, ISSUE_OBJECT, [todo, maya, theo], RECORDED)
    const before = versions(db)

    // Refused by the store as the second claim comes in, and by the table of predicates once all are in and the owner is folded.
    expect(() => replaceObjectClaims(db, ISSUE_OBJECT, [maya, maya], NEXT_DAY)).toThrow(/^UNIQUE constraint failed: claim\.id$/)
    expect(() => replaceObjectClaims(db, ISSUE_OBJECT, [maya, { ...theo, predicate: "reviewer" }], NEXT_DAY)).toThrow(
      /^predicate = reviewer is not one of owner, status, due_date, decision$/
    )

    expect(count(db, "claim")).toBe(3)
    expect(believedOf(db, OWNER)).toBe("maya[10-01T09:30,10-10T10:05) theo[10-10T10:05,open)")
    expect(believedOf(db, STATUS)).toBe("state-1[10-01T09:30,open)")
    expect(versions(db)).toEqual(before)
    expect(retracted(db)).toBe("")
  })
})

describe("replaceReadingClaims", () => {
  /** A reply in the message's thread: an object of its own, read in the same unit. */
  const REPLY = "message:C01/1.1"
  /** A message of another channel, read in another unit. */
  const ELSEWHERE = "message:C02/1"
  // What the thread's first reading gave: its first line proposes Sam for the issue, and its reply says the issue is under way.
  const sam = (reading: string): NewClaim => readIn(reading, written("sam", NEXT_DAY))
  const started = (reading: string): NewClaim =>
    readIn(reading, { ...written("state-2", NEXT_DAY, REPLY), key: STATUS, kind: "category", text: "In Progress", category: "started" })
  /** What the other channel's reading gave: Ines, a few days later. */
  const ines = readIn("reading-other", written("ines", "2026-10-15T08:00:00.000Z", ELSEWHERE))

  /** A claim of one reading of a unit, from whichever of its lines. */
  function readIn(reading: string, claim: Said): NewClaim {
    return { ...said(claim), derivationId: reading }
  }

  /** The database with the thread's first reading and the other channel's stored. */
  function withReadings(): Db {
    const db = timelineDatabase()
    replaceReadingClaims(db, [], [sam("reading-1"), started("reading-1")], RECORDED)
    replaceReadingClaims(db, [], [ines], RECORDED)
    return db
  }

  test("stores a first reading's claims from every line, and names the keys whose facts changed, by subject and then predicate", () => {
    const db = timelineDatabase()

    expect(replaceReadingClaims(db, [], [started("reading-1"), sam("reading-1")], RECORDED)).toEqual([OWNER, STATUS])

    expect(db.all("SELECT derivation_id AS reading, object_id AS objectId, predicate FROM claim ORDER BY 2")).toEqual([
      { reading: "reading-1", objectId: MESSAGE.objectId, predicate: "owner" },
      { reading: "reading-1", objectId: REPLY, predicate: "status" }
    ])
    expect(believedOf(db, OWNER)).toBe("sam[10-11T00:00,open):proposed")
    expect(believedOf(db, STATUS)).toBe("state-2[10-11T00:00,open):proposed")
  })

  test("replaces every claim of the readings named, folds a key only the replaced claims spoke of, and keeps another reading's", () => {
    const db = withReadings()
    const topic = "topic-billing"
    insert(db, "entity", { id: topic, type: "topic", label: "Billing migration", created_at: CREATED })
    const decision: FactKey = { subjectId: topic, predicate: "decision" }
    // The thread read again in a new state: its first line says what it said, and its reply now decides on the topic instead.
    const decided = readIn("reading-2", { ...written("3", LATER, REPLY), kind: "text", key: decision })

    expect(replaceReadingClaims(db, ["reading-1"], [decided, sam("reading-2")], LATER)).toEqual([STATUS, decision])

    expect(db.all("SELECT derivation_id AS reading, object_id AS objectId, predicate FROM claim ORDER BY 1, 2")).toEqual([
      { reading: "reading-2", objectId: MESSAGE.objectId, predicate: "owner" },
      { reading: "reading-2", objectId: REPLY, predicate: "decision" },
      { reading: "reading-other", objectId: ELSEWHERE, predicate: "owner" }
    ])
    expect(believedOf(db, OWNER)).toBe("sam[10-11T00:00,10-15T08:00):proposed ines[10-15T08:00,open):proposed")
    expect(believedOf(db, decision)).toBe("3[10-12T00:00,open)")
    // The state's version is retracted, not deleted, and the reply is still known to have spoken of it, for a deletion to find.
    expect(believedOf(db, STATUS)).toBe("")
    expect(db.all("SELECT value_key AS value, retract_reason AS why, retracted_at AS at FROM fact WHERE predicate = 'status'")).toEqual([
      { value: "state-2", why: "gone", at: LATER }
    ])
    expect(db.all("SELECT predicate FROM object_key WHERE object_id = ? ORDER BY predicate", REPLY)).toEqual([
      { predicate: "decision" },
      { predicate: "status" }
    ])

    // The same lines read once more, under the next reading.
    expect(
      replaceReadingClaims(db, ["reading-2"], [{ ...decided, derivationId: "reading-3" }, sam("reading-3")], "2026-10-13T00:00:00.000Z")
    ).toEqual([])
  })

  test("a claim stored again under its id keeps the versions it is evidence of, each linked to it again", () => {
    const db = timelineDatabase()
    replaceReadingClaims(db, [], [sam("reading-1"), started("reading-1")], RECORDED)
    const before = rows(db)
    // The delete of a claim takes its links: they are made again, as they were.
    expect(before.links).toHaveLength(2)

    expect(replaceReadingClaims(db, ["reading-1"], [sam("reading-2"), started("reading-2")], LATER)).toEqual([])

    expect(rows(db)).toEqual(before)
    expect(db.all("SELECT DISTINCT derivation_id AS reading FROM claim")).toEqual([{ reading: "reading-2" }])
  })

  test("stores a claim the reading gives twice once", () => {
    const db = timelineDatabase()

    expect(replaceReadingClaims(db, [], [sam("reading-1"), started("reading-1"), sam("reading-1")], RECORDED)).toEqual([OWNER, STATUS])

    expect(count(db, "claim")).toBe(2)
  })

  test("takes the names read from the claims it replaces, one stored again under its id too, and leaves another reading's", () => {
    const db = withReadings()
    readFrom(db, "the ledger work", sam("reading-1").id)
    readFrom(db, "the payments work", started("reading-1").id)
    readFrom(db, "the billing work", ines.id)
    expect(resolveName(db, "the ledger work")).toEqual(THE_ISSUE)

    replaceReadingClaims(db, ["reading-1"], [sam("reading-2")], LATER)

    expect(names(db)).toEqual(["the billing work"])
    expect(resolveName(db, "the ledger work")).toEqual([])
    expect(resolveName(db, "the payments work")).toEqual([])
    expect(resolveName(db, "the billing work")).toEqual(THE_ISSUE)
  })

  test("when one claim is refused, the readings keep the claims, the names and the facts they had", () => {
    const db = withReadings()
    readFrom(db, "the ledger work", sam("reading-1").id)
    const stored = (): object => ({
      claims: db.all("SELECT * FROM claim ORDER BY id"),
      keys: db.all("SELECT * FROM object_key ORDER BY object_id, predicate"),
      ...rows(db)
    })
    const before = stored()
    const reviewer = readIn("reading-2", { ...written("sam", LATER), key: { subjectId: ISSUE, predicate: "reviewer" } })

    // Refused by the store when another reading's claim comes in again, and by the table of predicates half way through the
    // fold, once the owner's proposal is retracted.
    expect(() => replaceReadingClaims(db, ["reading-1"], [{ ...ines, derivationId: "reading-2" }], LATER)).toThrow(
      /^UNIQUE constraint failed: claim\.id$/
    )
    expect(() => replaceReadingClaims(db, ["reading-1"], [reviewer], LATER)).toThrow(
      /^predicate = reviewer is not one of owner, status, due_date, decision$/
    )

    expect(stored()).toEqual(before)
    expect(names(db)).toEqual(["the ledger work"])
  })
})
