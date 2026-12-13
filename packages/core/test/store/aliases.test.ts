import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { addAlias, foldName, hasAliases, personNames, resolveName, type NameMatch } from "../../src/store/aliases"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CREATED, ISSUE, timelineDatabase } from "./timelineTables/support"

/** A code host's account, beside the tracker's. */
const CODE = "acct-code"
/** What a lookup gives for the tracker's issue. */
const ISSUE_MATCH: NameMatch = { kind: "entity", entityId: ISSUE, type: "issue" }

/** The database with the code host's account in it. */
function twoAccounts(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CODE, source: "github", label: "A made-up code host", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** Stores a person as an account knows them, and the person too when no account knew them yet. */
function person(db: Db, principalId: string, identityId: string, accountId = ACCOUNT): void {
  if (db.get("SELECT 1 AS found FROM principal WHERE id = ?", principalId) === undefined) {
    insert(db, "principal", { id: principalId, display_name: null, created_at: CREATED })
  }
  insert(db, "identity", {
    id: identityId,
    account_id: accountId,
    source: accountId === CODE ? "github" : "linear",
    external_id: `user:${identityId}`,
    kind: "person",
    principal_id: principalId,
    link_method: "alone",
    first_seen_at: CREATED,
    last_seen_at: CREATED
  })
}

/** Stores a name of one word that the user gave a person: no function writes such a name yet. */
function nameByUser(db: Db, principalId: string, alias: string): void {
  insert(db, "alias", {
    target_kind: "principal",
    target_id: principalId,
    alias,
    alias_norm: alias.toLowerCase(),
    kind: "name",
    origin: "user"
  })
}

describe("a folded name", () => {
  test.each([
    ["Maya Okafor", "maya okafor"],
    ["ENG-101", "eng 101"],
    ["eng 101", "eng 101"],
    ["tallybrook/ledger-service", "tallybrook ledger service"],
    ["  Inès   Çalder ", "ines calder"],
    ["#214", "#214"],
    ["O'Brien", "o brien"],
    ["ＥＮＧ‑７", "eng 7"],
    ["—", ""],
    ["", ""]
  ])("of %j is %j", (name, folded) => {
    expect(foldName(name)).toBe(folded)
  })
})

describe("a name that code read", () => {
  test("is stored as written beside its folded form, by code, and is in the index of three letters", () => {
    const db = timelineDatabase()

    expect(addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })).toBe(true)

    expect(db.all("SELECT target_kind, target_id, alias, alias_norm, kind, origin FROM alias")).toEqual([
      { target_kind: "entity", target_id: ISSUE, alias: "ENG-101", alias_norm: "eng 101", kind: "key", origin: "code" }
    ])
    expect(db.all("SELECT rowid FROM alias_tri WHERE alias_tri MATCH ?", '"g 1"')).toHaveLength(1)
  })

  test("is stored once for a target however it is written and of whatever kind, and the first writing stays", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "eng 101", kind: "title" })).toBe(false)

    expect(db.all("SELECT alias, kind FROM alias")).toEqual([{ alias: "ENG-101", kind: "key" }])
  })

  test("is not stored when nothing is left of it once folded", () => {
    const db = timelineDatabase()

    expect(addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: " — ", kind: "title" })).toBe(false)

    expect(db.get("SELECT count(*) AS names FROM alias")).toEqual({ names: 0 })
  })

  test("is known of its own target alone: a target of another kind under the same id goes by none", () => {
    const db = timelineDatabase()
    expect(hasAliases(db, "entity", ISSUE)).toBe(false)

    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(hasAliases(db, "entity", ISSUE)).toBe(true)
    expect(hasAliases(db, "identity", ISSUE)).toBe(false)
    expect(hasAliases(db, "entity", "entity-other")).toBe(false)
  })
})

describe("looking a name up", () => {
  test("finds the thing a key names, however the key is written", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "eng 101")).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "Eng-101.")).toEqual([ISSUE_MATCH])
  })

  test("finds nothing for a name nobody goes by, for part of a name, and for a name of which folding leaves nothing", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(resolveName(db, "ENG-102")).toEqual([])
    expect(resolveName(db, "ENG")).toEqual([])
    expect(resolveName(db, " ?! ")).toEqual([])
    // Such a name is not looked up at all: the connection is handed no statement for it, and one for a name that folds to something.
    expect(planOf(db, (noting) => resolveName(noting, " ?! "))).toBe("")
    expect(planOf(db, (noting) => resolveName(noting, "ENG-102"))).not.toBe("")
  })

  test("finds a person once through however many of their identities carry the name", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya-tracker")
    person(db, "p-maya", "i-maya-code", CODE)
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-code", alias: "maya", kind: "handle" })

    expect(resolveName(db, "Maya")).toEqual([{ kind: "person", principalId: "p-maya" }])
  })

  test("gives both when a name names two people, and both when it names a person and a thing: people first, each by id", () => {
    const db = timelineDatabase()
    person(db, "p-sam-w", "i-sam-w")
    person(db, "p-sam-a", "i-sam-a")
    addAlias(db, { targetKind: "identity", targetId: "i-sam-w", alias: "Sam", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-sam-a", alias: "Sam", kind: "given" })
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "sam", kind: "title" })

    expect(resolveName(db, "sam")).toEqual([
      { kind: "person", principalId: "p-sam-a" },
      { kind: "person", principalId: "p-sam-w" },
      ISSUE_MATCH
    ])
  })

  test("keeps a person, an identity and a thing under one id apart: each is found by its own name alone", () => {
    const db = timelineDatabase()
    // The issue's id is also the id of an identity of Theo's, and of a person, Maya, whom the user has named.
    person(db, "p-theo", ISSUE)
    person(db, ISSUE, "i-maya")
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
    addAlias(db, { targetKind: "identity", targetId: ISSUE, alias: "Theo", kind: "given" })
    nameByUser(db, ISSUE, "Mo")

    expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "Theo")).toEqual([{ kind: "person", principalId: "p-theo" }])
    expect(resolveName(db, "Mo")).toEqual([{ kind: "person", principalId: ISSUE }])
  })

  test("leaves out the names an account on its way out gave, at once, and keeps the person their other account still names", () => {
    const db = twoAccounts()
    const pullRequest = "entity-pr-214"
    insert(db, "entity", {
      id: pullRequest,
      type: "pull_request",
      account_id: CODE,
      source: "github",
      object_id: "pull_request:tallybrook/ledger-service#214",
      label: "#214",
      created_at: CREATED
    })
    person(db, "p-theo", "i-theo-tracker")
    person(db, "p-theo", "i-theo-code", CODE)
    addAlias(db, { targetKind: "identity", targetId: "i-theo-tracker", alias: "Theo Brandt", kind: "name" })
    addAlias(db, { targetKind: "identity", targetId: "i-theo-code", alias: "tbrandt", kind: "handle" })
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
    addAlias(db, { targetKind: "entity", targetId: pullRequest, alias: "#214", kind: "key" })
    const theo = { kind: "person", principalId: "p-theo" }
    const found = () => ["Theo Brandt", "ENG-101", "tbrandt", "#214"].map((name) => resolveName(db, name))
    // A thing's name is left out exactly while the thing itself is read no more.
    const read = () => [ISSUE, pullRequest].map((id) => readEntity(db, id)?.label)

    expect(found()).toEqual([[theo], [ISSUE_MATCH], [theo], [{ kind: "entity", entityId: pullRequest, type: "pull_request" }]])
    expect(read()).toEqual(["ENG-101", "#214"])

    setAccountStatus(db, CODE, "disconnected")

    expect(found()).toEqual([[theo], [ISSUE_MATCH], [], []])
    expect(read()).toEqual(["ENG-101", undefined])

    // With both accounts on their way out at once, nothing of either is found.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(found()).toEqual([[], [], [], []])
    expect(read()).toEqual([undefined, undefined])
  })

  test.each(["paused", "error"] as const)(
    "finds the names of an account that is %s: only a removal that was asked for stops the lookup",
    (status) => {
      const db = timelineDatabase()
      person(db, "p-maya", "i-maya")
      addAlias(db, { targetKind: "identity", targetId: "i-maya", alias: "Maya Okafor", kind: "name" })
      addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
      nameByUser(db, "p-maya", "Mo")

      setAccountStatus(db, ACCOUNT, status)

      expect(resolveName(db, "Maya Okafor")).toEqual([{ kind: "person", principalId: "p-maya" }])
      expect(resolveName(db, "Mo")).toEqual([{ kind: "person", principalId: "p-maya" }])
      expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
    }
  )

  test("finds a person by a name the user gave them, while an account in use still knows them", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya")
    person(db, "p-theo", "i-theo", CODE)
    nameByUser(db, "p-maya", "Mo")

    // No source has given her a name here: the user's is the one name she goes by.
    expect(resolveName(db, "mo")).toEqual([{ kind: "person", principalId: "p-maya" }])
    expect(resolveName(db, "Maya")).toEqual([])

    // The code host stays in use and knows Theo alone: the tracker was the one account that knew Maya.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(resolveName(db, "mo")).toEqual([])
  })

  test("still finds a person by a name the user gave them while one of the two accounts that know them is on its way out", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya-tracker")
    person(db, "p-maya", "i-maya-code", CODE)
    nameByUser(db, "p-maya", "Mo")

    setAccountStatus(db, CODE, "disconnected")

    expect(resolveName(db, "mo")).toEqual([{ kind: "person", principalId: "p-maya" }])
  })

  test("searches the index on the folded name in each of its three parts, and scans no table", () => {
    const steps = planOf(timelineDatabase(), (noting) => resolveName(noting, "ENG-101"))

    expect(steps.match(/alias_norm \(alias_norm=\?\)/g)).toHaveLength(3)
    expect(steps).not.toContain("SCAN")
  })
})

describe("the names a person goes by", () => {
  test("are their identities' names, given names and handles and the names the user gave, and none of an account on its way out", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya-code", CODE)
    person(db, "p-maya", "i-maya-tracker")
    person(db, "p-theo", "i-theo")
    addAlias(db, { targetKind: "identity", targetId: "i-maya-code", alias: "mokafor", kind: "handle" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya Okafor", kind: "name" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "maya.o", kind: "handle" })
    addAlias(db, { targetKind: "identity", targetId: "i-theo", alias: "Theo Brandt", kind: "name" })
    nameByUser(db, "p-maya", "Mo")
    const before = personNames(db, "p-maya")

    setAccountStatus(db, CODE, "disconnected")

    expect(before).toEqual(["mokafor", "Maya Okafor", "Maya", "maya.o", "Mo"])
    expect(personNames(db, "p-maya")).toEqual(["Maya Okafor", "Maya", "maya.o", "Mo"])
    // With no account in use that knows her, the name the user gave her goes too, as the lookup of names leaves it out.
    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(personNames(db, "p-maya")).toEqual([])
  })

  test("are each given once, however each identity writes them, as the one seen first writes it", () => {
    const db = twoAccounts()
    insert(db, "principal", { id: "p-maya", display_name: null, created_at: CREATED })
    for (const [identityId, accountId, seen] of [
      ["i-maya-tracker", ACCOUNT, "2026-10-02T09:00:00.000Z"],
      ["i-maya-code", CODE, "2026-10-01T09:00:00.000Z"]
    ] as const) {
      insert(db, "identity", {
        id: identityId,
        account_id: accountId,
        source: accountId === CODE ? "github" : "linear",
        external_id: `user:${identityId}`,
        kind: "person",
        principal_id: "p-maya",
        link_method: "alone",
        first_seen_at: seen,
        last_seen_at: seen
      })
    }
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-code", alias: "maya", kind: "handle" })
    nameByUser(db, "p-maya", "MAYA")

    expect(personNames(db, "p-maya")).toEqual(["maya"])
  })

  test("are found through the index of a person's identities and the one of each target's names, and scan no table", () => {
    const steps = planOf(timelineDatabase(), (noting) => personNames(noting, "p-maya"))

    expect(steps).toContain("SEARCH i USING INDEX identity_principal (principal_id=?)")
    expect(steps).not.toContain("SCAN")
  })
})
