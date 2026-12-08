import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { addAlias, hasAliases, type AliasKind } from "../../src/store/aliases"
import type { Db } from "../../src/store/database"
import {
  deleteIdentity,
  describeIdentity,
  ensurePrincipal,
  eraseIdentityNames,
  identitiesInUse,
  insertIdentity,
  joinPerson,
  markSeen,
  peopleToCompare,
  peopleWithAddress,
  peopleWithAnyName,
  peopleWithEmail,
  peopleWithExternalId,
  peopleWithHandle,
  peopleWithName,
  pinIdentity,
  readIdentity,
  readPrincipal,
  renamePrincipal,
  settlePerson,
  standsAlone,
  type ComparedIdentity,
  type Identity,
  type IdentityNames
} from "../../src/store/people"
import { sampleBench } from "../server/support"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CHANGED, CREATED, timelineDatabase } from "./timelineTables/support"

/** A code host's account, beside the tracker's. */
const CODE = "acct-code"
/** Before and after every other moment of these tests. */
const EARLIER = "2026-09-15T08:00:00.000Z"
const LATER = "2026-10-26T09:00:00.000Z"
/** The address Maya is known by. */
const ADDRESS = "maya@example.test"

/** The database with the code host's account in it. */
function twoAccounts(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CODE, source: "github", label: "A made-up code host", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** Stores an identity under a short name as an event that names it by its id makes it: alone, with the person made for it. */
function seen(db: Db, name: string, at = CREATED, accountId = ACCOUNT): Identity {
  const source = accountId === CODE ? "github" : "linear"
  insertIdentity(db, { id: `i-${name}`, accountId, source, externalId: `${source}:user:${name}`, principalId: `p-${name}`, at })
  return read(db, name)
}

/** The identity stored under a short name, as the store reads it. */
function read(db: Db, name: string): Identity {
  const identity = readIdentity(db, `i-${name}`)
  if (identity === undefined) throw new Error(`the test stored no identity i-${name}`)
  return identity
}

/** What a person's own event says of an identity: a person, with no handle, name or address but what the test gives. */
function said(names: Partial<IdentityNames>): IdentityNames {
  return { handle: null, displayName: null, emailNorm: null, kind: "person", ...names }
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

/** The copy of a person's name that the table holds, which `readPrincipal` does not read. */
function storedName(db: Db, principalId: string): string | null | undefined {
  return db.get<{ name: string | null }>("SELECT display_name AS name FROM principal WHERE id = ?", principalId)?.name
}

/** A person's name twice: as it is read, and the copy the table holds. */
function nameOf(db: Db, principalId: string): { read: string | null | undefined; stored: string | null | undefined } {
  return { read: readPrincipal(db, principalId)?.displayName, stored: storedName(db, principalId) }
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** Describes an identity stored under a short name as a person's own event does: a person, going by the names given. */
function goesBy(db: Db, name: string, ...names: [AliasKind, string][]): void {
  describeIdentity(db, `i-${name}`, said({}))
  for (const [kind, alias] of names) addAlias(db, { targetKind: "identity", targetId: `i-${name}`, alias, kind })
}

/** A row the suggestions compare, of an identity stored under a short name, going by a folded name of a kind or by none. */
function compared(db: Db, name: string, goesByName: string | null = null, kind: ComparedIdentity["kind"] = null): ComparedIdentity {
  const { id, principalId, accountId, source, lastSeenAt } = read(db, name)
  return { principalId, identityId: id, accountId, source, lastSeenAt, name: goesByName, kind }
}

/** Rows in an order of the test's own: the store gives them in none. */
function sorted(rows: ComparedIdentity[]): ComparedIdentity[] {
  return rows.toSorted((a, b) =>
    JSON.stringify([a.identityId, a.name, a.kind]).localeCompare(JSON.stringify([b.identityId, b.name, b.kind]))
  )
}

/** What a plan reads whole: each table, index or list of rows it scans, by its name in the statement. */
function scans(steps: string): string[] {
  return steps.match(/\bSCAN \S+/g) ?? []
}

describe("an identity in the store", () => {
  test("is stored alone with the person made for it, neither with a name, and reads back whole", () => {
    const db = timelineDatabase()

    const maya = seen(db, "maya", CHANGED)

    expect(maya).toEqual({
      id: "i-maya",
      accountId: ACCOUNT,
      source: "linear",
      externalId: "linear:user:maya",
      handle: null,
      displayName: null,
      emailNorm: null,
      kind: "unknown",
      principalId: "p-maya",
      linkMethod: "alone",
      pinned: false,
      firstSeenAt: CHANGED,
      lastSeenAt: CHANGED
    })
    expect(readPrincipal(db, "p-maya")).toEqual({ id: "p-maya", displayName: null, isSelf: false, createdAt: CHANGED })
    expect(readIdentity(db, "i-nobody")).toBeUndefined()
    expect(readPrincipal(db, "p-nobody")).toBeUndefined()
  })

  test("reads back that it is pinned, and its person that they are the user, once the row says so", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    // Only a move the user decided pins an identity, and nothing marks a person as the user yet.
    db.run("UPDATE identity SET pinned = 1 WHERE id = 'i-maya'")
    db.run("UPDATE principal SET is_self = 1 WHERE id = 'p-maya'")

    expect(read(db, "maya").pinned).toBe(true)
    expect(readPrincipal(db, "p-maya")?.isSelf).toBe(true)
  })

  test("is read without its handle, its name and its address while its account is on its way out, and with them once the account is in use again", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    const texts = { handle: "maya", displayName: "Maya Okafor", emailNorm: ADDRESS }
    describeIdentity(db, "i-maya", { ...texts, kind: "person" })
    const maya = read(db, "maya")

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(maya).toMatchObject(texts)
    // The row is read, with its person and its times: what her source called her goes unread, as her person's name does.
    expect(read(db, "maya")).toEqual({ ...maya, handle: null, displayName: null, emailNorm: null })
    expect(readPrincipal(db, "p-maya")?.displayName).toBeNull()
    // Only a removal that was asked for hides the three, and nothing of them was erased.
    for (const status of ["paused", "error", "connected"] as const) {
      setAccountStatus(db, ACCOUNT, status)
      expect(read(db, "maya"), status).toEqual(maya)
    }
  })

  test("is refused a second time, and so is a second identity under the same id of the same account and source", () => {
    const db = timelineDatabase()
    const first = seen(db, "maya")
    const again = {
      id: "i-other",
      accountId: ACCOUNT,
      source: "linear",
      externalId: "linear:user:maya",
      principalId: "p-other",
      at: CREATED
    }
    const refusal = /^UNIQUE constraint failed: identity\.account_id, identity\.source, identity\.external_id$/

    // The person made for it is there and stays as they are, so the refusal of an identity that is there already is its own.
    expect(() => seen(db, "maya", LATER)).toThrow(refusal)
    expect(() => insertIdentity(db, again)).toThrow(refusal)
    expect(read(db, "maya")).toEqual(first)
    expect(readPrincipal(db, "p-maya")?.createdAt).toBe(CREATED)
  })

  test("comes back to the person made for it when somebody who joined that person has kept them, and the person's row is as it was", () => {
    const db = twoAccounts()
    const first = seen(db, "maya")
    const login = seen(db, "mokafor", CHANGED, CODE)
    describeIdentity(db, login.id, said({ displayName: "MOkafor" }))
    joinPerson(db, login, "p-maya", "email")
    renamePrincipal(db, "p-maya")
    // What the removal of her account takes: her identity, and not the person the code host's still has.
    deleteIdentity(db, "i-maya")
    const row = (): unknown => db.get("SELECT * FROM principal WHERE id = 'p-maya'")
    const kept = row()

    const back = seen(db, "maya", LATER)

    expect(back).toEqual({ ...first, firstSeenAt: LATER, lastSeenAt: LATER })
    expect(kept).toMatchObject({ display_name: "MOkafor", created_at: CREATED })
    expect(row()).toEqual(kept)
    expect(read(db, "mokafor")).toMatchObject({ principalId: "p-maya", linkMethod: "email" })
  })

  test("was seen from its earliest moment to its latest, whatever order they are told in, and is not written for a moment inside", () => {
    const db = timelineDatabase()
    for (const name of ["maya", "theo", "sam"]) seen(db, name, CHANGED)
    const stretch = (name: string): string[] => [read(db, name).firstSeenAt, read(db, name).lastSeenAt]

    for (const at of [LATER, CREATED]) markSeen(db, "i-maya", at)
    for (const at of [CREATED, LATER]) markSeen(db, "i-theo", at)

    expect(stretch("maya")).toEqual([CREATED, LATER])
    expect(stretch("theo")).toEqual([CREATED, LATER])
    // Nobody was told of Sam again.
    expect(stretch("sam")).toEqual([CHANGED, CHANGED])
    const written = changes(db)
    for (const at of [CREATED, CHANGED, LATER]) markSeen(db, "i-maya", at)
    expect(changes(db) - written).toBe(0)
  })

  test("says what its person's event says of it, in place of what the one before said", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")
    const theo = seen(db, "theo")
    describeIdentity(db, "i-maya", { handle: "maya", displayName: "Maya Okafor", emailNorm: ADDRESS, kind: "person" })
    expect(read(db, "maya")).toEqual({ ...maya, handle: "maya", displayName: "Maya Okafor", emailNorm: ADDRESS, kind: "person" })

    describeIdentity(db, "i-maya", { handle: null, displayName: "Maya O.", emailNorm: null, kind: "bot" })

    expect(read(db, "maya")).toEqual({ ...maya, handle: null, displayName: "Maya O.", emailNorm: null, kind: "bot" })
    expect(read(db, "theo")).toEqual(theo)
  })
})

describe("whether an identity may be moved by a rule", () => {
  test("is yes for one that is alone with the person made for it", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")
    // Somebody else, alone with a person of his own: neither holds the other.
    const theo = seen(db, "theo")

    expect(standsAlone(db, maya)).toBe(true)
    expect(standsAlone(db, theo)).toBe(true)
  })

  test("is no once somebody joined its person, once it joined another, and once it is pinned", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")
    joinPerson(db, seen(db, "mo"), "p-maya", "email")
    seen(db, "theo")
    db.run("UPDATE identity SET pinned = 1 WHERE id = 'i-theo'")

    expect(standsAlone(db, maya)).toBe(false)
    expect(standsAlone(db, read(db, "mo"))).toBe(false)
    expect(standsAlone(db, read(db, "theo"))).toBe(false)
  })

  test("stays no for one that joined a person, also once it is the last identity that person has", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    joinPerson(db, seen(db, "mo"), "p-maya", "email")

    // As an account's removal leaves it: the identity the person was made for is gone.
    deleteIdentity(db, "i-maya")

    expect(read(db, "mo")).toMatchObject({ principalId: "p-maya", linkMethod: "email" })
    expect(standsAlone(db, read(db, "mo"))).toBe(false)
  })

  test("is no once the user gave its person a name, and once the user said that person is them", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")
    const theo = seen(db, "theo")
    const sam = seen(db, "sam")
    nameByUser(db, "p-maya", "Mo")
    // A name of the identity itself is its source's word, and does not count.
    addAlias(db, { targetKind: "identity", targetId: "i-theo", alias: "theo", kind: "handle" })

    expect(standsAlone(db, maya)).toBe(false)
    expect(standsAlone(db, theo)).toBe(true)

    db.run("UPDATE principal SET is_self = 1 WHERE id = 'p-theo'")

    expect(standsAlone(db, theo)).toBe(false)
    // What the user said of the other two says nothing of Sam.
    expect(standsAlone(db, sam)).toBe(true)
  })
})

describe("the people a rule finds", () => {
  test("are those with another identity under the address, each once, never the asker's own, and none through an account on its way out", () => {
    const db = twoAccounts()
    for (const name of ["maya", "mo", "m", "theo"]) seen(db, name)
    seen(db, "code", CREATED, CODE)
    for (const name of ["maya", "mo", "m", "code"]) describeIdentity(db, `i-${name}`, said({ emailNorm: ADDRESS }))
    describeIdentity(db, "i-theo", said({ emailNorm: "theo@example.test" }))
    joinPerson(db, read(db, "mo"), "p-maya", "email")

    expect(peopleWithEmail(db, "i-m", ADDRESS)).toEqual(["p-code", "p-maya"])
    expect(peopleWithEmail(db, "i-maya", ADDRESS)).toEqual(["p-code", "p-m", "p-maya"])
    expect(peopleWithEmail(db, "i-m", "theo@example.test")).toEqual(["p-theo"])
    expect(peopleWithEmail(db, "i-m", "sam@example.test")).toEqual([])

    setAccountStatus(db, CODE, "disconnected")

    expect(peopleWithEmail(db, "i-m", ADDRESS)).toEqual(["p-maya"])

    // With both accounts on their way out at once, nobody is found through either.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(peopleWithEmail(db, "i-m", ADDRESS)).toEqual([])
  })

  test("are those of a source under an id of its own, and under a handle whatever its case", () => {
    const db = twoAccounts()
    seen(db, "4101", CREATED, CODE)
    describeIdentity(db, "i-4101", said({ handle: "MOkafor" }))
    // Somebody else of the code host, under another id and another handle.
    seen(db, "4102", CREATED, CODE)
    describeIdentity(db, "i-4102", said({ handle: "tbrandt" }))
    seen(db, "maya")
    describeIdentity(db, "i-maya", said({ handle: "mokafor" }))

    expect(peopleWithExternalId(db, "i-maya", "github", "github:user:4101")).toEqual(["p-4101"])
    expect(peopleWithExternalId(db, "i-maya", "linear", "github:user:4101")).toEqual([])
    expect(peopleWithExternalId(db, "i-4101", "github", "github:user:4101")).toEqual([])
    expect(peopleWithHandle(db, "i-maya", "github", "mokafor")).toEqual(["p-4101"])
    expect(peopleWithHandle(db, "i-maya", "github", "MOKAFOR")).toEqual(["p-4101"])
    expect(peopleWithHandle(db, "i-4101", "github", "mokafor")).toEqual([])
    // The tracker's Maya has the same handle, and is found among the tracker's people alone.
    expect(peopleWithHandle(db, "i-4101", "linear", "mokafor")).toEqual(["p-maya"])

    setAccountStatus(db, CODE, "disconnected")

    expect(peopleWithExternalId(db, "i-maya", "github", "github:user:4101")).toEqual([])
    expect(peopleWithHandle(db, "i-maya", "github", "mokafor")).toEqual([])
  })

  test.each(["paused", "error"] as const)(
    "are found through an account that is %s: only a removal that was asked for hides its people",
    (status) => {
      const db = twoAccounts()
      seen(db, "maya")
      seen(db, "code", CREATED, CODE)
      for (const name of ["maya", "code"]) describeIdentity(db, `i-${name}`, said({ emailNorm: ADDRESS }))

      setAccountStatus(db, CODE, status)

      expect(peopleWithEmail(db, "i-maya", ADDRESS)).toEqual(["p-code"])
    }
  )

  test("are found under an address through the index of addresses, each one's account by its id, and no table is read whole", () => {
    const steps = planOf(twoAccounts(), (noting) => peopleWithEmail(noting, "i-maya", ADDRESS))

    expect(steps).toContain("SEARCH i USING INDEX identity_email (email_norm=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("the people an invitation's address names", () => {
  test("are, in the sample workspace, the one person every source that gives the address knows, and nobody under an address none gives", async () => {
    const { db } = await sampleBench()

    const found = peopleWithAddress(db, "maya@tallybrook.example")

    expect(found.map((id) => readPrincipal(db, id)?.displayName)).toEqual(["Maya Okafor"])
    expect(peopleWithAddress(db, "nobody@example.com")).toEqual([])

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(peopleWithAddress(db, "maya@tallybrook.example")).toEqual([])
  })

  test("are every person who has an identity under the address, each once, though no identity of theirs asks", () => {
    const db = twoAccounts()
    for (const name of ["maya", "mo"]) seen(db, name)
    seen(db, "code", CREATED, CODE)
    for (const name of ["maya", "mo", "code"]) describeIdentity(db, `i-${name}`, said({ emailNorm: ADDRESS }))
    joinPerson(db, read(db, "mo"), "p-maya", "email")

    expect(peopleWithAddress(db, ADDRESS)).toEqual(["p-code", "p-maya"])

    setAccountStatus(db, CODE, "disconnected")

    expect(peopleWithAddress(db, ADDRESS)).toEqual(["p-maya"])
  })

  test("are found through the index of addresses, each one's account by its id, and no table is read whole", () => {
    const steps = planOf(twoAccounts(), (noting) => peopleWithAddress(noting, ADDRESS))

    expect(steps).toContain("SEARCH i USING INDEX identity_email (email_norm=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("a person's identities in the accounts in use", () => {
  test("are read whole, first seen first and by id between two seen at one moment, and none is of an account on its way out", () => {
    const db = twoAccounts()
    seen(db, "maya", CHANGED)
    // Two of hers seen at one later moment, the higher id stored first, one seen before her, and one of the code host.
    joinPerson(db, seen(db, "later", LATER), "p-maya", "email")
    joinPerson(db, seen(db, "late", LATER), "p-maya", "email")
    joinPerson(db, seen(db, "first", CREATED), "p-maya", "email")
    joinPerson(db, seen(db, "code", EARLIER, CODE), "p-maya", "email")
    // One of them pinned, which is read as `readIdentity` reads it.
    db.run("UPDATE identity SET pinned = 1 WHERE id = 'i-late'")
    // Somebody else.
    seen(db, "theo", EARLIER)

    expect(identitiesInUse(db, "p-maya")).toEqual(["code", "first", "maya", "late", "later"].map((name) => read(db, name)))
    expect(read(db, "late").pinned).toBe(true)

    setAccountStatus(db, CODE, "disconnected")

    expect(identitiesInUse(db, "p-maya").map((identity) => identity.id)).toEqual(["i-first", "i-maya", "i-late", "i-later"])
    expect(identitiesInUse(db, "p-theo")).toEqual([read(db, "theo")])
    expect(identitiesInUse(db, "p-nobody")).toEqual([])
  })

  test.each(["paused", "error"] as const)(
    "are read through an account that is %s: only a removal that was asked for hides them",
    (status) => {
      const db = twoAccounts()
      seen(db, "maya", CHANGED)
      joinPerson(db, seen(db, "code", EARLIER, CODE), "p-maya", "email")

      setAccountStatus(db, CODE, status)

      expect(identitiesInUse(db, "p-maya")).toEqual([read(db, "code"), read(db, "maya")])
    }
  )

  test("are found through the index on the person, each one's account by its id, and no table is read whole", () => {
    const steps = planOf(twoAccounts(), (noting) => identitiesInUse(noting, "p-maya"))

    expect(steps).toContain("SEARCH i USING INDEX identity_principal (principal_id=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).not.toContain("SCAN")
    expect(steps).not.toContain("AUTOMATIC")
  })
})

describe("the people the suggestions compare", () => {
  test("are a row for each full name, given name and handle an identity goes by, old ones too, and one without for one with none", () => {
    const db = twoAccounts()
    // Maya as the tracker knows her, by the name she had and the one she has now, and as the code host knows her, by her login.
    seen(db, "maya")
    goesBy(db, "maya", ["name", "Maya Okafor-Reyes"], ["given", "Maya"], ["handle", "mo"], ["name", "Maya Okafor"])
    joinPerson(db, seen(db, "login", CHANGED, CODE), "p-maya", "noreply")
    goesBy(db, "login", ["handle", "MOkafor"])
    // Hers too: an identity no event of its own described, and a bot's, which goes by a name.
    joinPerson(db, seen(db, "told"), "p-maya", "email")
    joinPerson(db, seen(db, "bot"), "p-maya", "email")
    describeIdentity(db, "i-bot", said({ kind: "bot" }))
    addAlias(db, { targetKind: "identity", targetId: "i-bot", alias: "Release Bot", kind: "name" })
    // Somebody whose own event gave no name, and a name of a kind no person's event gives, which is not compared.
    seen(db, "theo")
    goesBy(db, "theo", ["title", "Head of Platform"])

    expect(sorted(peopleToCompare(db, 10))).toEqual(
      sorted([
        compared(db, "maya", "maya okafor reyes", "name"),
        compared(db, "maya", "maya okafor", "name"),
        compared(db, "maya", "maya", "given"),
        compared(db, "maya", "mo", "handle"),
        compared(db, "login", "mokafor", "handle"),
        compared(db, "told"),
        compared(db, "bot"),
        compared(db, "theo")
      ])
    )
  })

  test("are as many as asked for, seen most recently by what a person's own event described, and by id of two seen at one moment", () => {
    const db = twoAccounts()
    // Two seen at one moment, the higher id stored first.
    for (const name of ["theo", "sam"]) {
      seen(db, name)
      goesBy(db, name)
    }
    // Maya, seen before them by the tracker and after them by the code host, and latest by an identity nothing described.
    seen(db, "maya", EARLIER)
    goesBy(db, "maya")
    joinPerson(db, seen(db, "login", CHANGED, CODE), "p-maya", "noreply")
    goesBy(db, "login")
    joinPerson(db, seen(db, "told", LATER), "p-maya", "email")
    // An identity nothing described is nobody's to compare.
    seen(db, "nobody", LATER)
    const people = (limit: number): string[] => [...new Set(peopleToCompare(db, limit).map((row) => row.principalId))].toSorted()

    expect([1, 2, 3, 4].map(people)).toEqual([
      ["p-maya"],
      ["p-maya", "p-sam"],
      ["p-maya", "p-sam", "p-theo"],
      ["p-maya", "p-sam", "p-theo"]
    ])
    expect(
      peopleToCompare(db, 1)
        .map((row) => row.identityId)
        .toSorted()
    ).toEqual(["i-login", "i-maya", "i-told"])

    setAccountStatus(db, CODE, "disconnected")

    expect([1, 2, 3].map(people)).toEqual([["p-sam"], ["p-sam", "p-theo"], ["p-maya", "p-sam", "p-theo"]])
    expect(peopleToCompare(db, 3).map((row) => row.identityId)).not.toContain("i-login")
  })

  test("leave out a person whom only an account on its way out knows", () => {
    const db = twoAccounts()
    seen(db, "theo", LATER, CODE)
    goesBy(db, "theo", ["name", "Theo Brandt"])
    seen(db, "maya")
    goesBy(db, "maya", ["name", "Maya Okafor"])

    setAccountStatus(db, CODE, "disconnected")

    expect(peopleToCompare(db, 1)).toEqual([compared(db, "maya", "maya okafor", "name")])
  })

  test.each(["paused", "error"] as const)(
    "keep a person whom only an account that is %s knows: only a removal that was asked for leaves them out",
    (status) => {
      const db = twoAccounts()
      seen(db, "theo", LATER, CODE)
      goesBy(db, "theo", ["name", "Theo Brandt"])
      seen(db, "maya")
      goesBy(db, "maya", ["name", "Maya Okafor"])

      setAccountStatus(db, CODE, status)

      expect(peopleToCompare(db, 1)).toEqual([compared(db, "theo", "theo brandt", "name")])
    }
  )

  test("are read through the index on the person, each account by its id and each name by its target, and no name is read whole", () => {
    const steps = planOf(twoAccounts(), (noting) => peopleToCompare(noting, 200))

    expect(steps).toContain("SCAN i USING INDEX identity_principal")
    expect(steps).toContain("SEARCH i USING INDEX identity_principal (principal_id=?)")
    expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
    expect(steps).toContain("SEARCH a USING INDEX sqlite_autoindex_alias_1 (target_kind=? AND target_id=?)")
    // Every identity, to find who was seen most recently, and those people; `alias` holds every issue key.
    expect(scans(steps)).toEqual(["SCAN i", "SCAN r"])
    expect(steps).not.toContain("AUTOMATIC")
  })
})

/**
 * Maya of the tracker, two identities of hers going by her name, one seen before everyone; somebody of the code host going by it
 * too; a login that folds to it; a namesake by her first name; and a bot of her name.
 */
function namesakes(): Db {
  const db = twoAccounts()
  seen(db, "maya", CHANGED)
  goesBy(db, "maya", ["name", "Maya Okafor"], ["given", "Maya"], ["handle", "mokafor"])
  joinPerson(db, seen(db, "old", EARLIER), "p-maya", "email")
  goesBy(db, "old", ["name", "maya okafor"])
  seen(db, "code", LATER, CODE)
  goesBy(db, "code", ["name", "Maya Okafor"])
  seen(db, "login", CREATED, CODE)
  goesBy(db, "login", ["handle", "maya.okafor"])
  seen(db, "okafur")
  goesBy(db, "okafur", ["name", "Maya Okafur"], ["given", "Maya"])
  seen(db, "bot")
  describeIdentity(db, "i-bot", said({ kind: "bot" }))
  addAlias(db, { targetKind: "identity", targetId: "i-bot", alias: "Maya Okafor", kind: "name" })
  return db
}

describe("the people who go by a name", () => {
  test("as a full name are those with an identity of a person going by it, in any account, each once; not a given name or handle", () => {
    const db = namesakes()

    expect(peopleWithName(db, "maya okafor")).toEqual(["p-code", "p-maya"])
    expect(peopleWithName(db, "maya okafur")).toEqual(["p-okafur"])
    expect(peopleWithName(db, "maya")).toEqual([])
    expect(peopleWithName(db, "mokafor")).toEqual([])

    setAccountStatus(db, CODE, "disconnected")

    expect(peopleWithName(db, "maya okafor")).toEqual(["p-maya"])
  })

  test("as any name are those with an identity of a person that goes by it as a full name, a given name or a handle, each once", () => {
    const db = namesakes()

    expect(peopleWithAnyName(db, "maya okafor")).toEqual(["p-code", "p-login", "p-maya"])
    expect(peopleWithAnyName(db, "maya")).toEqual(["p-maya", "p-okafur"])
    expect(peopleWithAnyName(db, "mokafor")).toEqual(["p-maya"])
    expect(peopleWithAnyName(db, "okafor")).toEqual([])

    setAccountStatus(db, CODE, "disconnected")

    expect(peopleWithAnyName(db, "maya okafor")).toEqual(["p-maya"])
  })

  test.each(["paused", "error"] as const)(
    "are found through an account that is %s: only a removal that was asked for hides its people",
    (status) => {
      const db = namesakes()

      setAccountStatus(db, CODE, status)

      expect(peopleWithName(db, "maya okafor")).toEqual(["p-code", "p-maya"])
      expect(peopleWithAnyName(db, "maya okafor")).toEqual(["p-code", "p-login", "p-maya"])
    }
  )

  test("are found through the index of folded names, each identity and its account by its key, and no table is read whole", () => {
    const db = twoAccounts()
    const byName = planOf(db, (noting) => peopleWithName(noting, "maya okafor"))
    const byAnyName = planOf(db, (noting) => peopleWithAnyName(noting, "maya"))

    for (const steps of [byName, byAnyName]) {
      expect(steps).toContain("SEARCH a USING INDEX alias_norm (alias_norm=?)")
      expect(steps).toContain("SEARCH i USING INDEX sqlite_autoindex_identity_1 (id=?)")
      expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
      expect(scans(steps)).toEqual([])
      expect(steps).not.toContain("AUTOMATIC")
    }
  })
})

describe("joining a person", () => {
  test("moves the identity, says how, and deletes the person that was made for it", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")
    const mo = seen(db, "mo")

    joinPerson(db, mo, "p-maya", "noreply")

    expect(read(db, "mo")).toEqual({ ...mo, principalId: "p-maya", linkMethod: "noreply" })
    expect(read(db, "maya")).toEqual(maya)
    expect(readPrincipal(db, "p-mo")).toBeUndefined()
    expect(db.all("SELECT id FROM principal")).toEqual([{ id: "p-maya" }])
  })

  test("is refused for a person that is not there, and the identity stays where it was", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")

    expect(() => db.transaction(() => joinPerson(db, maya, "p-nobody", "email"))).toThrow(/^FOREIGN KEY constraint failed$/)

    expect(read(db, "maya")).toEqual(maya)
    expect(db.all("SELECT id FROM principal")).toEqual([{ id: "p-maya" }])
  })
})

describe("moving an identity as the user decided", () => {
  test("puts it with the person chosen, pinned and linked by the user, so no rule moves it again, even back with its own person", () => {
    const db = timelineDatabase()
    const maya = seen(db, "maya")
    const mo = seen(db, "mo")
    expect(standsAlone(db, mo)).toBe(true)

    pinIdentity(db, "i-mo", "p-maya")

    expect(read(db, "mo")).toEqual({ ...mo, principalId: "p-maya", linkMethod: "user", pinned: true })
    expect(standsAlone(db, read(db, "mo"))).toBe(false)
    expect(read(db, "maya")).toEqual(maya)
    // The person it left is the mover's to settle.
    expect(readPrincipal(db, "p-mo")).toBeDefined()

    pinIdentity(db, "i-mo", "p-mo")

    expect(read(db, "mo")).toEqual({ ...mo, linkMethod: "user", pinned: true })
    expect(standsAlone(db, read(db, "mo"))).toBe(false)
  })
})

describe("a person's name in the store", () => {
  test("is the name of the identity seen first, after any whose name is more than its handle, and by id between two seen at one moment", () => {
    const db = timelineDatabase()
    // Somebody else, seen before everyone: his name is no name of hers, and nothing here names him again.
    seen(db, "theo", EARLIER)
    describeIdentity(db, "i-theo", said({ displayName: "Theo Brandt" }))
    // A login that its source also gives as the name, seen first of hers.
    seen(db, "login")
    describeIdentity(db, "i-login", said({ handle: "mokafor", displayName: "mokafor" }))
    renamePrincipal(db, "p-login")
    expect(storedName(db, "p-login")).toBe("mokafor")
    // Three more of hers: two with a name of her own seen at one later moment, the higher id stored first, and one seen
    // first that has no name.
    joinPerson(db, seen(db, "later", LATER), "p-login", "email")
    describeIdentity(db, "i-later", said({ displayName: "Maya O." }))
    joinPerson(db, seen(db, "late", LATER), "p-login", "email")
    describeIdentity(db, "i-late", said({ handle: "maya", displayName: "Maya Okafor" }))
    joinPerson(db, seen(db, "nameless"), "p-login", "email")
    // The copy waits for the rule to be asked.
    expect(storedName(db, "p-login")).toBe("mokafor")

    renamePrincipal(db, "p-login")
    expect(storedName(db, "p-login")).toBe("Maya Okafor")
    markSeen(db, "i-later", CHANGED)
    renamePrincipal(db, "p-login")

    expect(storedName(db, "p-login")).toBe("Maya O.")
    expect(storedName(db, "p-theo")).toBeNull()
  })

  test("is none when no identity of the person has one", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    describeIdentity(db, "i-maya", said({ displayName: "Maya Okafor" }))
    renamePrincipal(db, "p-maya")
    expect(storedName(db, "p-maya")).toBe("Maya Okafor")

    describeIdentity(db, "i-maya", said({}))
    renamePrincipal(db, "p-maya")

    expect(storedName(db, "p-maya")).toBeNull()
  })

  test("is read as the accounts in use give it, by the same rule, whatever copy the table holds", () => {
    const db = timelineDatabase()
    seen(db, "theo", EARLIER)
    describeIdentity(db, "i-theo", said({ displayName: "Theo Brandt" }))
    seen(db, "login")
    describeIdentity(db, "i-login", said({ handle: "mokafor", displayName: "mokafor" }))
    joinPerson(db, seen(db, "later", LATER), "p-login", "email")
    describeIdentity(db, "i-later", said({ displayName: "Maya O." }))
    joinPerson(db, seen(db, "late", LATER), "p-login", "email")
    describeIdentity(db, "i-late", said({ handle: "maya", displayName: "Maya Okafor" }))
    joinPerson(db, seen(db, "nameless"), "p-login", "email")

    // No rule has stored a name, and the read does not wait for one.
    expect(storedName(db, "p-login")).toBeNull()
    expect(readPrincipal(db, "p-login")).toEqual({ id: "p-login", displayName: "Maya Okafor", isSelf: false, createdAt: CREATED })

    renamePrincipal(db, "p-login")
    markSeen(db, "i-later", CHANGED)

    // The copy is the name from before, and the read is already the new one.
    expect(storedName(db, "p-login")).toBe("Maya Okafor")
    expect(readPrincipal(db, "p-login")?.displayName).toBe("Maya O.")
    expect(readPrincipal(db, "p-theo")?.displayName).toBe("Theo Brandt")
  })

  test("is never the name an account on its way out gave, at once: the read and a new copy take what another account says, or nothing", () => {
    const db = twoAccounts()
    // The tracker calls her by her name, and the code host, which came to know her later, by her login.
    seen(db, "tracker")
    describeIdentity(db, "i-tracker", said({ displayName: "Maya Okafor-Reyes" }))
    joinPerson(db, seen(db, "code", LATER, CODE), "p-tracker", "email")
    describeIdentity(db, "i-code", said({ handle: "mokafor", displayName: "mokafor" }))
    renamePrincipal(db, "p-tracker")
    expect(readPrincipal(db, "p-tracker")?.displayName).toBe("Maya Okafor-Reyes")

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(storedName(db, "p-tracker")).toBe("Maya Okafor-Reyes")
    expect(readPrincipal(db, "p-tracker")?.displayName).toBe("mokafor")
    renamePrincipal(db, "p-tracker")
    expect(storedName(db, "p-tracker")).toBe("mokafor")

    // With both accounts on their way out at once, no account in use calls her anything.
    setAccountStatus(db, CODE, "disconnected")

    expect(readPrincipal(db, "p-tracker")).toEqual({ id: "p-tracker", displayName: null, isSelf: false, createdAt: CREATED })
    renamePrincipal(db, "p-tracker")
    expect(storedName(db, "p-tracker")).toBeNull()
  })

  test.each(["paused", "error"] as const)(
    "is still the name an account that is %s gives: only a removal that was asked for takes a name away",
    (status) => {
      const db = timelineDatabase()
      seen(db, "maya")
      describeIdentity(db, "i-maya", said({ displayName: "Maya Okafor" }))

      setAccountStatus(db, ACCOUNT, status)
      renamePrincipal(db, "p-maya")

      expect(storedName(db, "p-maya")).toBe("Maya Okafor")
      expect(readPrincipal(db, "p-maya")?.displayName).toBe("Maya Okafor")
    }
  )

  test("is worked out from the person's own identities, found through the index on the person, and no table is read whole for it", () => {
    const db = timelineDatabase()

    const ofTheRead = planOf(db, (noting) => readPrincipal(noting, "p-maya"))
    const ofTheCopy = planOf(db, (noting) => renamePrincipal(noting, "p-maya"))

    // What a statement puts in order is one person's identities. A removal runs the second for every person it leaves known.
    for (const steps of [ofTheRead, ofTheCopy]) {
      expect(steps).toContain("SEARCH p USING INDEX sqlite_autoindex_principal_1 (id=?)")
      expect(steps).toContain("SEARCH i USING INDEX identity_principal (principal_id=?)")
      expect(steps).toContain("SEARCH s USING INDEX sqlite_autoindex_source_account_1 (id=?)")
      expect(steps).not.toContain("SCAN")
    }
  })
})

describe("a person a move leaves or comes back to", () => {
  test("is made when not there, named nothing until settled, and one who is there keeps their row as it is", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    describeIdentity(db, "i-maya", said({ displayName: "Maya Okafor" }))
    renamePrincipal(db, "p-maya")
    const row = (id: string): unknown => db.get("SELECT * FROM principal WHERE id = ?", id)
    const kept = row("p-maya")

    ensurePrincipal(db, "p-maya", LATER)
    ensurePrincipal(db, "p-mo", LATER)

    expect(kept).toMatchObject({ display_name: "Maya Okafor", created_at: CREATED })
    expect(row("p-maya")).toEqual(kept)
    expect(readPrincipal(db, "p-mo")).toEqual({ id: "p-mo", displayName: null, isSelf: false, createdAt: LATER })
    expect(storedName(db, "p-mo")).toBeNull()
  })

  test("is named again from the identities they have when settled, by the read and by the copy alike", () => {
    const db = twoAccounts()
    seen(db, "maya")
    describeIdentity(db, "i-maya", said({ displayName: "Maya Okafor" }))
    seen(db, "login", CHANGED, CODE)
    describeIdentity(db, "i-login", said({ handle: "mokafor", displayName: "mokafor" }))
    // Her login's person held both for a while, and was called by her name.
    pinIdentity(db, "i-maya", "p-login")
    settlePerson(db, "p-login")
    expect(nameOf(db, "p-login")).toEqual({ read: "Maya Okafor", stored: "Maya Okafor" })

    pinIdentity(db, "i-maya", "p-maya")
    // The read follows the move at once, and the copy waits to be settled.
    expect(nameOf(db, "p-login")).toEqual({ read: "mokafor", stored: "Maya Okafor" })
    expect(nameOf(db, "p-maya")).toEqual({ read: "Maya Okafor", stored: null })
    settlePerson(db, "p-login")
    settlePerson(db, "p-maya")

    expect(nameOf(db, "p-login")).toEqual({ read: "mokafor", stored: "mokafor" })
    expect(nameOf(db, "p-maya")).toEqual({ read: "Maya Okafor", stored: "Maya Okafor" })
  })

  test("is deleted when settled with nobody left, together with the names the user gave them, and nobody else's names go", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    seen(db, "mo")
    nameByUser(db, "p-mo", "Mo")
    nameByUser(db, "p-maya", "Maya")
    pinIdentity(db, "i-mo", "p-maya")

    settlePerson(db, "p-mo")

    expect(readPrincipal(db, "p-mo")).toBeUndefined()
    expect(hasAliases(db, "principal", "p-mo")).toBe(false)
    expect(hasAliases(db, "principal", "p-maya")).toBe(true)
    expect(read(db, "mo").principalId).toBe("p-maya")
  })

  test("is kept, named by nothing, while only an identity of an account on its way out names them, as a removal finds them", () => {
    const db = twoAccounts()
    seen(db, "login", CREATED, CODE)
    describeIdentity(db, "i-login", said({ handle: "mokafor", displayName: "mokafor" }))
    renamePrincipal(db, "p-login")
    setAccountStatus(db, CODE, "disconnected")

    settlePerson(db, "p-login")

    expect(nameOf(db, "p-login")).toEqual({ read: null, stored: null })
    expect(read(db, "login").principalId).toBe("p-login")
  })
})

describe("erasing what a source said of an identity", () => {
  test("empties its handle, its name and its address, and keeps the row, its kind, its person and when it was seen", () => {
    const db = timelineDatabase()
    seen(db, "maya")
    seen(db, "theo")
    describeIdentity(db, "i-maya", { handle: "maya", displayName: "Maya Okafor", emailNorm: ADDRESS, kind: "person" })
    describeIdentity(db, "i-theo", { handle: "theo", displayName: "Theo Brandt", emailNorm: "theo@example.test", kind: "person" })
    markSeen(db, "i-maya", LATER)
    const [maya, theo] = [read(db, "maya"), read(db, "theo")]

    eraseIdentityNames(db, "i-maya")

    expect(read(db, "maya")).toEqual({ ...maya, handle: null, displayName: null, emailNorm: null })
    expect(maya).toMatchObject({ kind: "person", principalId: "p-maya", firstSeenAt: CREATED, lastSeenAt: LATER })
    expect(read(db, "theo")).toEqual(theo)
  })
})
