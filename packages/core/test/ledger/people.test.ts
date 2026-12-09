import { describe, expect, test } from "vitest"
import { identityIdOf, principalIdOf } from "../../src/ledger/ids"
import { forgetPerson, recordPerson, ROLE_MAILBOXES, seeIdentity, type PersonRef, type PersonVersion } from "../../src/ledger/people"
import { removeTimelineStep } from "../../src/ledger/removal"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { resolveName, type NameMatch } from "../../src/store/aliases"
import type { Db } from "../../src/store/database"
import { readIdentity, readPrincipal, type Identity } from "../../src/store/people"
import { insert } from "../store/migrations/support"
import { ACCOUNT, CHANGED, CREATED, timelineDatabase } from "../store/timelineTables/support"

/** A chat's account and a code host's, beside the tracker's. */
const CHAT = "acct-chat"
const CODE = "acct-code"
/** After every other moment of these tests. */
const LATER = "2026-10-26T09:00:00.000Z"
/** Maya as the tracker, the chat and the code host each know her, and Theo as the chat knows him. */
const MAYA: PersonRef = { accountId: ACCOUNT, source: "linear", ref: "linear:user:u-maya" }
const MAYA_CHAT: PersonRef = { accountId: CHAT, source: "slack", ref: "slack:user:U01" }
const MAYA_CODE: PersonRef = { accountId: CODE, source: "github", ref: "github:user:4101" }
const THEO_CHAT: PersonRef = { accountId: CHAT, source: "slack", ref: "slack:user:U02" }
/** What the code host says of Maya: her login, which it also gives as her name, and no address. */
const LOGIN = { displayName: "MOkafor", handle: "MOkafor", email: null }
/** The code host's no-reply address of Maya, which names her by the number it knows her under. */
const NO_REPLY = "4101+mokafor@users.noreply.github.com"
/** What the chat says of Theo. */
const THEO = { displayName: "Theo Brandt", handle: "theo", email: "theo@example.test" }

/** The id of somebody's identity. */
function idOf({ accountId, source, ref }: PersonRef): string {
  return identityIdOf(accountId, source, ref)
}

/** The id of the person who is made for somebody's identity. */
function ownPerson(who: PersonRef): string {
  return principalIdOf(idOf(who))
}

/** One version of somebody's own event. What is left out is the newest word on Maya Okafor, at the moment her account was made. */
function version(who: PersonRef, says: Partial<PersonVersion> = {}): PersonVersion {
  return { ...who, displayName: "Maya Okafor", handle: "maya", email: "maya@example.test", bot: false, at: CREATED, newest: true, ...says }
}

/** The database with the chat's account and the code host's in it. */
function threeAccounts(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CHAT, source: "slack", label: "A made-up chat", config: {}, status: "connected", createdAt: CREATED })
  insertAccount(db, { id: CODE, source: "github", label: "A made-up code host", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** Somebody's identity, as the store reads it. */
function read(db: Db, who: PersonRef): Identity {
  const identity = readIdentity(db, idOf(who))
  if (identity === undefined) throw new Error(`the test stored no identity for ${who.ref}`)
  return identity
}

/** The names an identity goes by, each with its kind, in the order they were written. */
function names(db: Db, who: PersonRef): string[] {
  return db
    .all<{ name: string }>(
      "SELECT kind || ':' || alias AS name FROM alias WHERE target_kind = 'identity' AND target_id = ? ORDER BY rowid",
      idOf(who)
    )
    .map((row) => row.name)
}

/** A person's name twice: as it is read, and the copy the table holds. Outside an account's removal the two are one. */
function nameOf(db: Db, principalId: string): { read: string | null | undefined; stored: string | null | undefined } {
  return {
    read: readPrincipal(db, principalId)?.displayName,
    stored: db.get<{ name: string | null }>("SELECT display_name AS name FROM principal WHERE id = ?", principalId)?.name
  }
}

/** What `nameOf` gives for a person who is called this, or nothing, by the read and by the copy alike. */
function named(name: string | null): { read: string | null; stored: string | null } {
  return { read: name, stored: name }
}

/** What a lookup gives for a name that names this one person. */
function onlyPerson(principalId: string): NameMatch[] {
  return [{ kind: "person", principalId }]
}

/** How many rows a table holds, or as many of them as the condition written after its name picks. */
function count(db: Db, rows: string, ...params: string[]): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`, ...params)?.total ?? -1
}

/** How many identities the store holds, and how many people. */
function counts(db: Db): { identities: number; people: number } {
  return { identities: count(db, "identity"), people: count(db, "principal") }
}

/** How many rows the connection has written so far, in any table. */
function written(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** How many names hold these letters in a row, as the index of name parts finds them. */
function found(db: Db, letters: string): number {
  return count(db, "alias_tri WHERE alias_tri MATCH ?", `"${letters}"`)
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

describe("an identity that an event names by its id alone", () => {
  test("is made with a person of its own: both ids derived, no name, kind unknown, alone", () => {
    const db = timelineDatabase()

    const id = seeIdentity(db, MAYA, CHANGED)

    expect(id).toBe(idOf(MAYA))
    expect(readIdentity(db, id)).toEqual({
      id,
      accountId: ACCOUNT,
      source: "linear",
      externalId: "linear:user:u-maya",
      handle: null,
      displayName: null,
      emailNorm: null,
      kind: "unknown",
      principalId: principalIdOf(id),
      linkMethod: "alone",
      pinned: false,
      firstSeenAt: CHANGED,
      lastSeenAt: CHANGED
    })
    expect(readPrincipal(db, principalIdOf(id))).toEqual({ id: principalIdOf(id), displayName: null, isSelf: false, createdAt: CHANGED })
    expect(names(db, MAYA)).toEqual([])
    expect(counts(db)).toEqual({ identities: 1, people: 1 })
  })

  test("is made once: seen again it keeps its row, and the stretch it was seen in grows to hold each time, in either direction", () => {
    const db = timelineDatabase()
    seeIdentity(db, MAYA, CHANGED)
    const made = read(db, MAYA)

    for (const at of [LATER, CREATED, "2026-10-12T00:00:00.000Z"]) expect(seeIdentity(db, MAYA, at)).toBe(made.id)

    expect(read(db, MAYA)).toEqual({ ...made, firstSeenAt: CREATED, lastSeenAt: LATER })
    expect(counts(db)).toEqual({ identities: 1, people: 1 })
  })

  test("is another identity under the same id in another account or another source", () => {
    const db = threeAccounts()
    const three = [MAYA, { ...MAYA, accountId: CHAT }, { ...MAYA, source: "github" }]

    for (const who of three) seeIdentity(db, who, CREATED)

    expect(counts(db)).toEqual({ identities: 3, people: 3 })
    for (const who of three) {
      const { accountId, source } = who
      expect(read(db, who)).toMatchObject({ accountId, source, externalId: "linear:user:u-maya", principalId: ownPerson(who) })
    }
  })
})

describe("a person's own event", () => {
  test("names the identity and its person, and gives the identity its whole name, its given name and its handle to be found by", () => {
    const db = timelineDatabase()
    seeIdentity(db, MAYA, CREATED)
    const seen = read(db, MAYA)

    const id = recordPerson(db, version(MAYA, { handle: "mo", email: " Maya@Example.TEST " }))

    expect(id).toBe(idOf(MAYA))
    expect(read(db, MAYA)).toEqual({ ...seen, handle: "mo", displayName: "Maya Okafor", emailNorm: "maya@example.test", kind: "person" })
    expect(nameOf(db, ownPerson(MAYA))).toEqual(named("Maya Okafor"))
    expect(names(db, MAYA)).toEqual(["name:Maya Okafor", "given:Maya", "handle:mo"])
    for (const name of ["Maya Okafor", "maya", "MO"]) expect(resolveName(db, name)).toEqual(onlyPerson(ownPerson(MAYA)))
  })

  test("makes the identity when nothing named it before, seen at the event's own time", () => {
    const db = timelineDatabase()

    const id = recordPerson(db, version(MAYA, { at: LATER }))

    expect(id).toBe(idOf(MAYA))
    expect(read(db, MAYA)).toMatchObject({ firstSeenAt: LATER, lastSeenAt: LATER, kind: "person", principalId: ownPerson(MAYA) })
    expect(readPrincipal(db, ownPerson(MAYA))).toEqual({ id: ownPerson(MAYA), displayName: "Maya Okafor", isSelf: false, createdAt: LATER })
  })

  test("stores a name once for an identity when two kinds of it fold to one text: a handle that is the given name is the given name", () => {
    const db = timelineDatabase()

    recordPerson(db, version(MAYA))

    expect(names(db, MAYA)).toEqual(["name:Maya Okafor", "given:Maya"])
  })

  test("stores a login that the source also gives as the whole name as a handle and nothing more, however the two are written", () => {
    const db = threeAccounts()

    recordPerson(db, version(MAYA_CODE, { displayName: "MOkafor", handle: "mokafor", email: null }))
    recordPerson(db, version(MAYA, { displayName: "Maya", handle: "mo" }))

    expect(names(db, MAYA_CODE)).toEqual(["handle:mokafor"])
    // A name of one word is a name, and has no given name beside it.
    expect(names(db, MAYA)).toEqual(["name:Maya", "handle:mo"])
  })

  test.each(["maya.okafor", "maya_okafor", "Maya-Okafor"])(
    "keeps the whole name and the given name of somebody whose handle is their name written %s: a name of several words is no login",
    (handle) => {
      const db = timelineDatabase()

      recordPerson(db, version(MAYA, { handle }))

      expect(names(db, MAYA)).toEqual(["name:Maya Okafor", "given:Maya"])
      for (const name of ["Maya", "Maya Okafor", handle]) expect(resolveName(db, name), name).toEqual(onlyPerson(ownPerson(MAYA)))
    }
  )

  test("takes the first word of a name for the given name, whatever white space a source wrote before it and between its words", () => {
    const db = timelineDatabase()

    recordPerson(db, version(MAYA, { displayName: " Maya\u00a0Okafor", handle: null }))

    expect(read(db, MAYA).handle).toBeNull()
    expect(names(db, MAYA)).toEqual(["name: Maya\u00a0Okafor", "given:Maya"])
  })

  test("of a bot makes an identity of the kind bot, which no address joins to anybody and whose first word is no given name", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))

    recordPerson(db, version(MAYA, { displayName: "Maya Helper", handle: "deploy", bot: true }))

    expect(read(db, MAYA)).toMatchObject({ kind: "bot", emailNorm: null, linkMethod: "alone", principalId: ownPerson(MAYA) })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
    expect(names(db, MAYA)).toEqual(["name:Maya Helper", "handle:deploy"])
    expect(resolveName(db, "Maya")).toEqual(onlyPerson(ownPerson(MAYA_CHAT)))
  })

  test("of a bot whose handle is its name of several words written with a sign gives that name, and neither a handle nor a given name", () => {
    const db = timelineDatabase()

    recordPerson(db, version(MAYA, { displayName: "Linear Sync", handle: "linear-sync", bot: true }))

    expect(names(db, MAYA)).toEqual(["name:Linear Sync"])
    for (const name of ["Linear Sync", "linear-sync"]) expect(resolveName(db, name), name).toEqual(onlyPerson(ownPerson(MAYA)))
    expect(resolveName(db, "Linear")).toEqual([])
  })
})

describe("a later version of a person's event", () => {
  test("keeps the identity, its person and its link, says the new handle, and leaves the handle before it a name of the identity", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA, { handle: "mokafor" }))
    const joined = read(db, MAYA)
    expect(joined).toMatchObject({ principalId: ownPerson(MAYA_CHAT), linkMethod: "email" })

    recordPerson(db, version(MAYA, { handle: "mo", at: LATER }))

    expect(read(db, MAYA)).toEqual({ ...joined, handle: "mo", lastSeenAt: LATER })
    expect(counts(db)).toEqual({ identities: 2, people: 1 })
    expect(names(db, MAYA)).toEqual(["name:Maya Okafor", "given:Maya", "handle:mokafor", "handle:mo"])
    for (const handle of ["mo", "mokafor"]) expect(resolveName(db, handle)).toEqual(onlyPerson(ownPerson(MAYA_CHAT)))
  })

  test("that changes the display name renames the person, and the name before it still finds them", () => {
    const db = timelineDatabase()
    recordPerson(db, version(MAYA))

    recordPerson(db, version(MAYA, { displayName: "Maya Brandt", at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ displayName: "Maya Brandt", principalId: ownPerson(MAYA) })
    expect(nameOf(db, ownPerson(MAYA))).toEqual(named("Maya Brandt"))
    for (const name of ["Maya Okafor", "Maya Brandt"]) expect(resolveName(db, name)).toEqual(onlyPerson(ownPerson(MAYA)))
  })

  test("that changes the display name of an identity that joined a person renames the person it joined, in the copy the table holds too", () => {
    const db = threeAccounts()
    // The chat's identity is seen later than the tracker's, so the person made for it is called what the tracker calls her.
    recordPerson(db, version(MAYA_CHAT, { displayName: "Maya O.", at: LATER }))
    recordPerson(db, version(MAYA))
    const person = ownPerson(MAYA_CHAT)
    expect(nameOf(db, person)).toEqual(named("Maya Okafor"))

    recordPerson(db, version(MAYA, { displayName: "Maya Brandt", at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ principalId: person, linkMethod: "email", displayName: "Maya Brandt" })
    expect(nameOf(db, person)).toEqual(named("Maya Brandt"))
  })

  test("that arrives after a newer one adds its names and changes nothing the identity says now", () => {
    const db = threeAccounts()
    // Somebody the older version's address would join her to, were it her newest.
    recordPerson(db, version(THEO_CHAT, { ...THEO, email: "old@example.test" }))
    recordPerson(db, version(MAYA, { handle: "mo", at: LATER }))
    const now = read(db, MAYA)
    const older = { displayName: "Maya O.", handle: "maya", email: "old@example.test", at: CREATED, newest: false }

    const id = recordPerson(db, version(MAYA, older))

    expect(id).toBe(idOf(MAYA))
    expect(read(db, MAYA)).toEqual({ ...now, firstSeenAt: CREATED })
    expect(nameOf(db, ownPerson(MAYA))).toEqual(named("Maya Okafor"))
    expect(names(db, MAYA)).toEqual(["name:Maya Okafor", "given:Maya", "handle:mo", "name:Maya O."])
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
  })

  test("does not move an identity that is joined already, whatever address it brings", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA))
    recordPerson(db, version(THEO_CHAT, THEO))

    recordPerson(db, version(MAYA, { email: "theo@example.test", at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ principalId: ownPerson(MAYA_CHAT), linkMethod: "email", emailNorm: "theo@example.test" })
    expect(counts(db)).toEqual({ identities: 3, people: 2 })
  })
})

describe("an address a source vouches for", () => {
  test("joins the identity to the one person who has it elsewhere, whichever of the two is told of first; the person made for the newcomer goes", () => {
    for (const [first, second] of [
      [MAYA_CHAT, MAYA],
      [MAYA, MAYA_CHAT]
    ] as const) {
      const db = threeAccounts()
      // Each was somebody's actor before the source said who they are.
      for (const who of [first, second]) seeIdentity(db, who, CREATED)

      for (const who of [first, second]) recordPerson(db, version(who, { email: who === MAYA ? "MAYA@example.test" : "maya@example.test" }))

      expect(read(db, first)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(first), emailNorm: "maya@example.test" })
      expect(read(db, second)).toMatchObject({ linkMethod: "email", principalId: ownPerson(first), emailNorm: "maya@example.test" })
      expect(counts(db)).toEqual({ identities: 2, people: 1 })
      expect(readPrincipal(db, ownPerson(second))).toBeUndefined()
    }
  })

  test("joins the identity to a person who has it through two identities: the three are one person", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA))

    recordPerson(db, version(MAYA_CODE))

    expect(read(db, MAYA_CODE)).toMatchObject({ linkMethod: "email", principalId: ownPerson(MAYA_CHAT) })
    expect(counts(db)).toEqual({ identities: 3, people: 1 })
  })

  test("joins nobody when two people have it", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA_CODE))
    // The user has parted the two again, which no function does yet: each is a person, and both have the address.
    insert(db, "principal", { id: ownPerson(MAYA_CODE), created_at: CREATED })
    db.run("UPDATE identity SET principal_id = ?, link_method = 'user', pinned = 1 WHERE id = ?", ownPerson(MAYA_CODE), idOf(MAYA_CODE))

    recordPerson(db, version(MAYA))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(MAYA), emailNorm: "maya@example.test" })
    expect(counts(db)).toEqual({ identities: 3, people: 3 })
  })

  test.each(ROLE_MAILBOXES)("is no person's when its mailbox is %s: it is not kept and joins nobody", (mailbox) => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT, { email: `${mailbox}@example.test` }))

    recordPerson(db, version(MAYA, { email: `${mailbox.toUpperCase()}@Example.TEST` }))

    for (const who of [MAYA_CHAT, MAYA]) expect(read(db, who)).toMatchObject({ emailNorm: null, linkMethod: "alone" })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
  })

  test.each(["eng.maya@example.test", "maya-team@example.test", "maya@noreply.example.test"])(
    "is a person's when it reads %s, where a role's name is only a part of the mailbox or stands in the host: it is kept and joins",
    (email) => {
      const db = threeAccounts()
      recordPerson(db, version(MAYA_CHAT, { email }))

      recordPerson(db, version(MAYA, { email }))

      expect(read(db, MAYA)).toMatchObject({ emailNorm: email, linkMethod: "email", principalId: ownPerson(MAYA_CHAT) })
      expect(counts(db)).toEqual({ identities: 2, people: 1 })
    }
  )

  test.each([
    "n/a",
    "maya at example.test",
    "maya@",
    "@example.test",
    "maya@example.test or mo@example.test",
    "maya@work@example.test",
    "maya okafor@example.test",
    "maya@example.test (work)"
  ])("is no address when it reads %j: it is not kept and joins nobody", (email) => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT, { email }))

    recordPerson(db, version(MAYA, { email }))

    for (const who of [MAYA_CHAT, MAYA]) expect(read(db, who)).toMatchObject({ emailNorm: null, linkMethod: "alone" })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
  })

  test("is the list of role mailboxes it is", () => {
    expect(ROLE_MAILBOXES).toEqual(["eng", "team", "noreply", "no-reply"])
  })

  test("does not move an identity that somebody else has joined: its person stays whole", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA))
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA_CODE, { displayName: "Maya O", email: "mo@example.test" }))

    recordPerson(db, version(MAYA, { email: "mo@example.test", at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ principalId: ownPerson(MAYA), linkMethod: "alone", emailNorm: "mo@example.test" })
    expect(read(db, MAYA_CHAT).principalId).toBe(ownPerson(MAYA))
    expect(read(db, MAYA_CODE).principalId).toBe(ownPerson(MAYA_CODE))
    expect(counts(db)).toEqual({ identities: 3, people: 2 })
  })

  test("leaves an identity with the person it joined after the identity that person was made for has gone, and a newcomer still joins it", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA))
    // The chat's account is removed, and its identity with it: the person stays, for the tracker's.
    setAccountStatus(db, CHAT, "disconnected")
    removeTimelineStep(db, CHAT, LATER)
    expect(readIdentity(db, idOf(MAYA_CHAT))).toBeUndefined()
    recordPerson(db, version(MAYA_CODE, { ...LOGIN, email: "mo@example.test" }))

    recordPerson(db, version(MAYA, { email: "mo@example.test", at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "email", principalId: ownPerson(MAYA_CHAT) })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })

    recordPerson(db, version(MAYA_CODE, { ...LOGIN, email: "mo@example.test", at: LATER }))

    expect(read(db, MAYA_CODE)).toMatchObject({ linkMethod: "email", principalId: ownPerson(MAYA_CHAT) })
    expect(counts(db)).toEqual({ identities: 2, people: 1 })
  })

  test.each([
    ["has named", (db: Db, principalId: string): void => nameByUser(db, principalId, "Mo")],
    ["has said is them", (db: Db, principalId: string): void => void db.run("UPDATE principal SET is_self = 1 WHERE id = ?", principalId)]
  ] as const)("does not move an identity whose person the user %s: two people stay two, and nothing the user said is lost", (_, say) => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA, { email: null }))
    say(db, ownPerson(MAYA))

    recordPerson(db, version(MAYA, { at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(MAYA), emailNorm: "maya@example.test" })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
    expect(count(db, "alias WHERE origin = 'user'") + count(db, "principal WHERE is_self = 1")).toBe(1)
  })

  test("does not join to an identity of an account that is on its way out", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    setAccountStatus(db, CHAT, "disconnected")

    recordPerson(db, version(MAYA))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(MAYA), emailNorm: "maya@example.test" })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })

    // The tracker's account is in use, and its identity is one to join.
    recordPerson(db, version(MAYA_CODE))

    expect(read(db, MAYA_CODE)).toMatchObject({ linkMethod: "email", principalId: ownPerson(MAYA) })
    expect(counts(db)).toEqual({ identities: 3, people: 2 })
  })
})

describe("a no-reply address of GitHub", () => {
  test.each([
    ["4101+mokafor@users.noreply.github.com", "by the account's number"],
    ["MOkafor@Users.NoReply.GitHub.com", "by the login, whatever its case"]
  ])("%s joins the identity to that GitHub person %s, and is not kept as an address", (email) => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CODE, LOGIN))
    expect(nameOf(db, ownPerson(MAYA_CODE))).toEqual(named("MOkafor"))

    recordPerson(db, version(MAYA, { email }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "noreply", emailNorm: null, principalId: ownPerson(MAYA_CODE) })
    expect(counts(db)).toEqual({ identities: 2, people: 1 })
    expect(nameOf(db, ownPerson(MAYA_CODE))).toEqual(named("Maya Okafor"))
  })

  test("names the person by the account's number alone when it has one, whoever has the login it gives", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CODE, LOGIN))
    // Somebody else of the code host, under the login an address of hers still gives.
    recordPerson(db, version({ ...MAYA_CODE, ref: "github:user:4102" }, { displayName: "maya-o", handle: "maya-o", email: null }))

    recordPerson(db, version(MAYA, { email: "4101+maya-o@users.noreply.github.com" }))
    recordPerson(db, version(MAYA_CHAT, { email: "4199+mokafor@users.noreply.github.com" }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "noreply", principalId: ownPerson(MAYA_CODE) })
    // A number nobody is known under names nobody, whoever has the login.
    expect(read(db, MAYA_CHAT)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(MAYA_CHAT), emailNorm: null })
    expect(counts(db)).toEqual({ identities: 4, people: 3 })
  })

  test("joins nobody when GitHub's person is not known yet, and never as an equal address", () => {
    const db = threeAccounts()

    recordPerson(db, version(MAYA, { email: "4101+mokafor@users.noreply.github.com" }))
    recordPerson(db, version(MAYA_CHAT, { email: "4101+mokafor@users.noreply.github.com" }))

    for (const who of [MAYA, MAYA_CHAT]) expect(read(db, who)).toMatchObject({ linkMethod: "alone", emailNorm: null })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })

    // GitHub's person, told of afterwards, carries no such address and joins nobody.
    recordPerson(db, version(MAYA_CODE, LOGIN))

    expect(counts(db)).toEqual({ identities: 3, people: 3 })
  })

  test("joins nobody when it names two people, as when two accounts of the code host each know her under the number", () => {
    const db = threeAccounts()
    const second = "acct-code-second"
    insertAccount(db, { id: second, source: "github", label: "A second code host", config: {}, status: "connected", createdAt: CREATED })
    recordPerson(db, version(MAYA_CODE, LOGIN))
    recordPerson(db, version({ ...MAYA_CODE, accountId: second }, LOGIN))

    recordPerson(db, version(MAYA, { email: NO_REPLY }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(MAYA), emailNorm: null })
    expect(counts(db)).toEqual({ identities: 3, people: 3 })
  })

  test("does not move an identity that is joined already: it stays with the person it joined, and the address is not kept", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA))
    recordPerson(db, version(MAYA_CODE, LOGIN))

    recordPerson(db, version(MAYA, { email: NO_REPLY, at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ principalId: ownPerson(MAYA_CHAT), linkMethod: "email", emailNorm: null })
    expect(counts(db)).toEqual({ identities: 3, people: 2 })
  })

  test("does not move an identity that somebody else has joined: its person stays whole", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA))
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA_CODE, LOGIN))

    recordPerson(db, version(MAYA, { email: NO_REPLY, at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ principalId: ownPerson(MAYA), linkMethod: "alone", emailNorm: null })
    expect(read(db, MAYA_CHAT).principalId).toBe(ownPerson(MAYA))
    expect(counts(db)).toEqual({ identities: 3, people: 2 })
  })

  test.each([
    ["has named", (db: Db, principalId: string): void => nameByUser(db, principalId, "Mo")],
    ["has said is them", (db: Db, principalId: string): void => void db.run("UPDATE principal SET is_self = 1 WHERE id = ?", principalId)]
  ] as const)("does not move an identity whose person the user %s: two people stay two, and nothing the user said is lost", (_, say) => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CODE, LOGIN))
    recordPerson(db, version(MAYA, { email: null }))
    say(db, ownPerson(MAYA))

    recordPerson(db, version(MAYA, { email: NO_REPLY, at: LATER }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "alone", principalId: ownPerson(MAYA), emailNorm: null })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
    expect(count(db, "alias WHERE origin = 'user'") + count(db, "principal WHERE is_self = 1")).toBe(1)
  })

  test("does not join a bot to the person GitHub knows: a bot joins nobody, whatever address it says", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CODE, LOGIN))

    recordPerson(db, version(MAYA, { displayName: "Deploy Helper", handle: "deploy", bot: true, email: NO_REPLY }))

    expect(read(db, MAYA)).toMatchObject({ kind: "bot", emailNorm: null, linkMethod: "alone", principalId: ownPerson(MAYA) })
    expect(counts(db)).toEqual({ identities: 2, people: 2 })
  })

  test.each([
    "maya+mokafor@users.noreply.github.com",
    "mokafor@users-noreply.github.com",
    "mokafor@users.noreply-github.com",
    "mokafor@users.noreply.github-com",
    "mokafor@users.noreply.github.com.example.test"
  ])("is an address like any other when it reads %s, which is neither of GitHub's two forms: it is kept and compared", (email) => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CODE, LOGIN))
    recordPerson(db, version(MAYA_CHAT, { email }))

    recordPerson(db, version(MAYA, { email }))

    expect(read(db, MAYA)).toMatchObject({ linkMethod: "email", emailNorm: email, principalId: ownPerson(MAYA_CHAT) })
    expect(read(db, MAYA_CHAT)).toMatchObject({ linkMethod: "alone", emailNorm: email })
    expect(counts(db)).toEqual({ identities: 3, people: 2 })
  })
})

describe("a person's name", () => {
  test("is the name of the identity seen first, and an identity whose name is more than its handle goes before one whose name is its handle", () => {
    const db = threeAccounts()
    const hidden = "mokafor@users.noreply.github.com"
    recordPerson(db, version(MAYA_CODE, LOGIN))
    const person = ownPerson(MAYA_CODE)

    recordPerson(db, version(MAYA, { email: hidden, at: LATER }))
    expect(nameOf(db, person)).toEqual(named("Maya Okafor"))
    // The chat's is told of last, and was seen before the tracker's.
    recordPerson(db, version(MAYA_CHAT, { displayName: "Maya O.", email: hidden, at: CHANGED }))
    expect(nameOf(db, person)).toEqual(named("Maya O."))

    forgetPerson(db, MAYA_CHAT)
    expect(nameOf(db, person)).toEqual(named("Maya Okafor"))
    forgetPerson(db, MAYA)
    expect(nameOf(db, person)).toEqual(named("MOkafor"))
  })

  test("is stored again when an older event makes another of their identities the one seen first, and is written for no other sighting", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT, { displayName: "Maya O.", at: CHANGED }))
    recordPerson(db, version(MAYA, { at: LATER }))
    // Somebody an event named, of whom no source has said who they are.
    seeIdentity(db, THEO_CHAT, LATER)
    const person = ownPerson(MAYA_CHAT)
    expect(nameOf(db, person)).toEqual(named("Maya O."))
    const before = written(db)

    // Neither can change a name: the tracker's identity seen again at its own first moment, and one with no name seen before its.
    seeIdentity(db, MAYA, LATER)
    seeIdentity(db, THEO_CHAT, CREATED)

    // The one row is the stretch of the identity with no name.
    expect(written(db) - before).toBe(1)
    expect(nameOf(db, person)).toEqual(named("Maya O."))

    // What a backfill brings: an event from before the chat's first that names the tracker's identity.
    seeIdentity(db, MAYA, CREATED)

    expect(nameOf(db, person)).toEqual(named("Maya Okafor"))
  })
})

describe("a person deleted at the source", () => {
  test("loses the identity's names, its handle and its address, and its person's name; the identity stays with its person", () => {
    const db = timelineDatabase()
    recordPerson(db, version(MAYA))
    const told = read(db, MAYA)
    expect(found(db, "oka")).toBe(1)

    forgetPerson(db, MAYA)

    expect(read(db, MAYA)).toEqual({ ...told, handle: null, displayName: null, emailNorm: null })
    expect(nameOf(db, ownPerson(MAYA))).toEqual(named(null))
    expect(names(db, MAYA)).toEqual([])
    expect(resolveName(db, "Maya")).toEqual([])
    expect(found(db, "oka")).toBe(0)
  })

  test("makes nobody of a person never seen, and leaves a person deleted twice as the first deletion left them", () => {
    const db = timelineDatabase()

    forgetPerson(db, { ...MAYA, ref: "linear:user:u-nobody" })

    expect(counts(db)).toEqual({ identities: 0, people: 0 })

    recordPerson(db, version(MAYA))
    forgetPerson(db, MAYA)
    const once = read(db, MAYA)
    forgetPerson(db, MAYA)

    expect(read(db, MAYA)).toEqual(once)
    expect(nameOf(db, ownPerson(MAYA))).toEqual(named(null))
    expect(counts(db)).toEqual({ identities: 1, people: 1 })
  })

  test("leaves the person the name of an identity that is left", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT, { displayName: "Maya O." }))
    recordPerson(db, version(MAYA, { at: CHANGED }))
    const person = ownPerson(MAYA_CHAT)
    expect(nameOf(db, person)).toEqual(named("Maya O."))

    forgetPerson(db, MAYA_CHAT)

    expect(nameOf(db, person)).toEqual(named("Maya Okafor"))
    for (const who of [MAYA_CHAT, MAYA]) expect(read(db, who).principalId).toBe(person)
    expect(resolveName(db, "Maya O.")).toEqual([])
    expect(resolveName(db, "Maya Okafor")).toEqual(onlyPerson(person))
  })

  test("is told of again by a version that is taken in after the deletion: the identity says what that version says, and no more", () => {
    const db = threeAccounts()
    recordPerson(db, version(MAYA_CHAT))
    recordPerson(db, version(MAYA, { handle: "mokafor" }))
    const joined = read(db, MAYA)
    forgetPerson(db, MAYA)

    recordPerson(db, version(MAYA, { displayName: "Maya Brandt", handle: "mb", email: "mb@example.test", at: LATER }))

    expect(read(db, MAYA)).toEqual({ ...joined, displayName: "Maya Brandt", handle: "mb", emailNorm: "mb@example.test", lastSeenAt: LATER })
    expect(names(db, MAYA)).toEqual(["name:Maya Brandt", "given:Maya", "handle:mb"])
    expect(resolveName(db, "mokafor")).toEqual([])
    expect(resolveName(db, "Maya Brandt")).toEqual(onlyPerson(ownPerson(MAYA_CHAT)))
  })
})
