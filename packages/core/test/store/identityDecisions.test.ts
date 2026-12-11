import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import type { Db } from "../../src/store/database"
import {
  appendIdentityDecision,
  decisionsAbout,
  decisionsInUse,
  deleteIdentityDecisions,
  readIdentityDecision,
  type IdentityDecision
} from "../../src/store/identityDecisions"
import { deleteIdentity, insertIdentity } from "../../src/store/people"
import { planOf } from "./support"
import { ACCOUNT, CHANGED, CREATED, timelineDatabase } from "./timelineTables/support"

/** A chat's account, beside the tracker's. */
const CHAT = "acct-chat"
/** After every other moment of these tests. */
const LATER = "2026-10-26T09:00:00.000Z"

/** That the user moved an identity from one person to another, each by a short name: a merge, unless the test says otherwise. */
function decision(
  name: string,
  from: string,
  to: string,
  { action = "merge", at = CHANGED }: Partial<Pick<IdentityDecision, "action" | "at">> = {}
): Omit<IdentityDecision, "seq"> {
  return { at, identityId: `i-${name}`, fromPrincipal: `p-${from}`, toPrincipal: `p-${to}`, action }
}

/**
 * What the user decided, in order: Mo of the chat joined to Maya, Sam joined to Theo, Mo parted from Maya, Kai joined to Theo,
 * and Mo joined to Maya again.
 */
const DECIDED = [
  decision("mo", "mo", "maya"),
  decision("sam", "sam", "theo"),
  decision("mo", "maya", "mo", { action: "undo" }),
  decision("kai", "kai", "theo"),
  decision("mo", "mo", "maya", { at: LATER })
]

/** The database with the chat's account, Maya, Theo, Sam and Kai as the tracker knows them and Mo as the chat does, each alone. */
function database(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  for (const name of ["maya", "theo", "sam", "kai", "mo"]) {
    const [accountId, source] = name === "mo" ? [CHAT, "slack"] : [ACCOUNT, "linear"]
    insertIdentity(db, { id: `i-${name}`, accountId, source, externalId: `${source}:user:${name}`, principalId: `p-${name}`, at: CREATED })
  }
  return db
}

/** Puts an identity with a person, each by a short name, as a merge would: the test's own update, with no decision stored. */
function move(db: Db, name: string, person: string): void {
  db.run("UPDATE identity SET principal_id = ? WHERE id = ?", `p-${person}`, `i-${name}`)
}

/** Stores what the user decided, and puts each identity where the decisions left it, as the moves that came with them did. */
function decideAll(db: Db): void {
  for (const row of DECIDED) appendIdentityDecision(db, row)
  move(db, "mo", "maya")
  move(db, "sam", "theo")
  move(db, "kai", "theo")
}

/** The decision of a number as the store gives it back, of those `decideAll` stores. */
function stored(seq: number): IdentityDecision {
  const row = DECIDED[seq - 1]
  if (row === undefined) throw new Error(`the test decided nothing numbered ${seq}`)
  return { seq, ...row }
}

/** What a plan reads whole: each table, index or list of rows it scans, by its name in the statement. */
function scans(steps: string): string[] {
  return steps.match(/\bSCAN \S+/g) ?? []
}

describe("the user's decisions about who is who", () => {
  test("are numbered 1, 2 and 3 as they come, and a number once given is not given again, even with every row gone", () => {
    const db = database()

    const numbers = DECIDED.slice(0, 3).map((row) => appendIdentityDecision(db, row))
    expect(deleteIdentityDecisions(db, "i-mo") + deleteIdentityDecisions(db, "i-sam")).toBe(3)

    expect(numbers).toEqual([1, 2, 3])
    expect(db.all("SELECT seq FROM identity_decision")).toEqual([])
    expect(appendIdentityDecision(db, decision("kai", "kai", "theo"))).toBe(4)
  })

  test("is read by number with its identity's person now, and not once the identity is gone or its account on its way out", () => {
    const db = database()
    decideAll(db)

    // The undo put Mo with his own person, and the merge after it put him with Maya, where he is now.
    expect(readIdentityDecision(db, 3)).toEqual({ ...stored(3), principalId: "p-maya" })
    expect(readIdentityDecision(db, 1)).toEqual({ ...stored(1), principalId: "p-maya" })
    expect(readIdentityDecision(db, 2)).toEqual({ ...stored(2), principalId: "p-theo" })
    expect(readIdentityDecision(db, 99)).toBeUndefined()

    setAccountStatus(db, CHAT, "disconnected")
    deleteIdentity(db, "i-sam")

    for (const seq of [1, 2, 3, 5]) expect(readIdentityDecision(db, seq), `${seq}`).toBeUndefined()
    expect(readIdentityDecision(db, 4)).toEqual({ ...stored(4), principalId: "p-theo" })
    // The rows are all still there: only the reads leave them out.
    expect(db.get("SELECT count(*) AS rows FROM identity_decision")).toEqual({ rows: 5 })
  })

  test("about one identity are its rows oldest first: none for one nobody decided anything about, nor of an account on its way out", () => {
    const db = database()
    decideAll(db)

    expect(decisionsAbout(db, "i-mo")).toEqual([stored(1), stored(3), stored(5)])
    // The rows name Maya's person, and nothing was decided about her identity.
    expect(decisionsAbout(db, "i-maya")).toEqual([])
    expect(decisionsAbout(db, "i-nobody")).toEqual([])

    setAccountStatus(db, CHAT, "disconnected")

    expect(decisionsAbout(db, "i-mo")).toEqual([])
    expect(decisionsAbout(db, "i-sam")).toEqual([stored(2)])
  })

  test("in use are the rows about identities still there, of accounts in use, oldest first, each with its identity's person now", () => {
    const db = database()
    decideAll(db)

    expect(decisionsInUse(db)).toEqual([
      { ...stored(1), principalId: "p-maya" },
      { ...stored(2), principalId: "p-theo" },
      { ...stored(3), principalId: "p-maya" },
      { ...stored(4), principalId: "p-theo" },
      { ...stored(5), principalId: "p-maya" }
    ])

    // Kai goes with Maya, as a later merge of Theo into her would take him.
    move(db, "kai", "maya")
    setAccountStatus(db, CHAT, "disconnected")
    deleteIdentity(db, "i-sam")

    expect(decisionsInUse(db)).toEqual([{ ...stored(4), principalId: "p-maya" }])
  })

  test.each(["paused", "error"] as const)(
    "are read through an account that is %s: only a removal that was asked for hides them",
    (status) => {
      const db = database()
      decideAll(db)

      setAccountStatus(db, CHAT, status)

      expect(readIdentityDecision(db, 1)).toEqual({ ...stored(1), principalId: "p-maya" })
      expect(decisionsAbout(db, "i-mo")).toEqual([stored(1), stored(3), stored(5)])
      expect(decisionsInUse(db)).toHaveLength(5)
    }
  )

  test("about an identity are deleted together, whatever the state of its account, and how many is returned; another's stay", () => {
    const db = database()
    decideAll(db)
    // As a removal finds them: the account is on its way out.
    setAccountStatus(db, CHAT, "disconnected")

    expect(deleteIdentityDecisions(db, "i-mo")).toBe(3)
    expect(deleteIdentityDecisions(db, "i-mo")).toBe(0)
    expect(deleteIdentityDecisions(db, "i-maya")).toBe(0)

    expect(db.all("SELECT seq, identity_id AS identityId FROM identity_decision ORDER BY seq")).toEqual([
      { seq: 2, identityId: "i-sam" },
      { seq: 4, identityId: "i-kai" }
    ])
  })

  test("are read by number through the row id, each identity and its account by key, and the table is read whole only for a list", () => {
    const db = database()
    decideAll(db)

    const byNumber = planOf(db, (noting) => readIdentityDecision(noting, 1))
    const aboutOne = planOf(db, (noting) => decisionsAbout(noting, "i-mo"))
    const inUse = planOf(db, (noting) => decisionsInUse(noting))

    expect(byNumber).toContain("SEARCH d USING INTEGER PRIMARY KEY (rowid=?)")
    for (const steps of [byNumber, aboutOne, inUse]) {
      expect(steps).toContain("SEARCH i USING INDEX sqlite_autoindex_identity_1 (id=?)")
      expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
      // The number is the row id, so the table is read in its order and nothing is sorted.
      expect(steps).not.toContain("TEMP B-TREE")
      expect(steps).not.toContain("AUTOMATIC")
    }
    expect(scans(byNumber)).toEqual([])
    // The table holds what one user decided, and has no index on the identity.
    expect(scans(aboutOne)).toEqual(["SCAN d"])
    expect(scans(inUse)).toEqual(["SCAN d"])
  })
})
