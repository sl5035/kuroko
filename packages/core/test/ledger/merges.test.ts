import { describe, expect, test } from "vitest"
import { recomputeKey } from "../../src/ledger/facts"
import { identityIdOf, principalIdOf } from "../../src/ledger/ids"
import { mergePeople, mergesInForce, undoMerge } from "../../src/ledger/merges"
import { recordPerson, seeIdentity, type PersonRef, type PersonVersion } from "../../src/ledger/people"
import { removeTimelineStep } from "../../src/ledger/removal"
import { subjectTimeline } from "../../src/ledger/timeline"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import { resolveName, type NameMatch } from "../../src/store/aliases"
import { insertClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import type { IdentityDecision } from "../../src/store/identityDecisions"
import { peopleNamedSince } from "../../src/store/keyterms"
import { deleteIdentity, readIdentity, readPrincipal, type Identity } from "../../src/store/people"
import { insert, rowsOf, TIMELINE_TABLES_NOW } from "../store/migrations/support"
import { ACCOUNT, CHANGED, CREATED, ISSUE, RECORDED, timelineDatabase } from "../store/timelineTables/support"
import { OWNER, said } from "./support"

/** A chat's account, a drive's and a code host's, beside the tracker's. */
const CHAT = "acct-chat"
const DRIVE = "acct-drive"
const CODE = "acct-code"
/** Before and after every other moment an event of these tests happened at. */
const EARLIER = "2026-09-15T08:00:00.000Z"
const LATER = "2026-10-26T09:00:00.000Z"
/** When the user merged two people, and when they undid a merge, by this installation's clock. */
const MERGED = "2026-11-02T10:00:00.000Z"
const UNDONE = "2026-11-03T10:00:00.000Z"
/** Maya as the tracker, the chat, the drive and the code host each know her, and Theo and Wren as the tracker and the chat do. */
const MAYA: PersonRef = { accountId: ACCOUNT, source: "linear", ref: "linear:user:u-maya" }
const MAYA_CHAT: PersonRef = { accountId: CHAT, source: "slack", ref: "slack:user:U01" }
const MAYA_DRIVE: PersonRef = { accountId: DRIVE, source: "gdrive", ref: "gdrive:user:maya" }
const MAYA_CODE: PersonRef = { accountId: CODE, source: "github", ref: "github:user:4101" }
const THEO: PersonRef = { accountId: ACCOUNT, source: "linear", ref: "linear:user:u-theo" }
const THEO_CHAT: PersonRef = { accountId: CHAT, source: "slack", ref: "slack:user:U02" }
const WREN: PersonRef = { accountId: ACCOUNT, source: "linear", ref: "linear:user:u-wren" }
const WREN_CHAT: PersonRef = { accountId: CHAT, source: "slack", ref: "slack:user:U03" }
/** The tables a merge must leave as they were: the facts, the links to their evidence, and the claims. */
const FACT_TABLES = ["fact", "fact_claim", "claim"]

/** The database with the chat's account, the drive's and the code host's in it. */
function fourAccounts(): Db {
  const db = timelineDatabase()
  for (const [id, source] of [
    [CHAT, "slack"],
    [DRIVE, "gdrive"],
    [CODE, "github"]
  ] as const) {
    insertAccount(db, { id, source, label: `A made-up ${source} account`, config: {}, status: "connected", createdAt: CREATED })
  }
  return db
}

/** The id of somebody's identity. */
function idOf({ accountId, source, ref }: PersonRef): string {
  return identityIdOf(accountId, source, ref)
}

/** The id of the person who is made for somebody's identity. */
function ownPerson(who: PersonRef): string {
  return principalIdOf(idOf(who))
}

/**
 * The newest version of somebody's own event, under the name given. What is left out is a person with no handle and no address,
 * at the moment the issue was made.
 */
function version(who: PersonRef, displayName: string, says: Partial<PersonVersion> = {}): PersonVersion {
  return { ...who, displayName, handle: null, email: null, bot: false, at: CREATED, newest: true, ...says }
}

/** Somebody's identity, as the store reads it. */
function read(db: Db, who: PersonRef): Identity {
  const identity = readIdentity(db, idOf(who))
  if (identity === undefined) throw new Error(`the test stored no identity for ${who.ref}`)
  return identity
}

/** A person's name twice: as it is read, and the copy the table holds. */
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

/** What a lookup gives for a name that names these people, each once. */
function namesPeople(...principalIds: string[]): NameMatch[] {
  return principalIds.toSorted().map((principalId) => ({ kind: "person", principalId }))
}

/** Every row of what the user decided, oldest first, as the table holds it. */
function decisions(db: Db): IdentityDecision[] {
  return db.all<IdentityDecision>(
    `SELECT seq, at, identity_id AS identityId, from_principal AS fromPrincipal, to_principal AS toPrincipal, action
     FROM identity_decision ORDER BY seq`
  )
}

/** That the user moved an identity from one person to another, as the row the move adds would say. */
function moved(
  seq: number,
  who: PersonRef,
  fromPrincipal: string,
  toPrincipal: string,
  { at = MERGED, action = "merge" }: Partial<Pick<IdentityDecision, "at" | "action">> = {}
): IdentityDecision {
  return { seq, at, identityId: idOf(who), fromPrincipal, toPrincipal, action }
}

/** The numbers of the merges an undo can take back now, in the order they are given. */
function inForce(db: Db): number[] {
  return mergesInForce(db).map((merge) => merge.seq)
}

/** Stores a name the user gave a person: no function writes such a name yet. */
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

/** How many rows a table holds, or as many of them as the condition written after its name picks. */
function count(db: Db, rows: string): number {
  return db.get<{ total: number }>(`SELECT count(*) AS total FROM ${rows}`)?.total ?? -1
}

/** How many rows the connection has changed so far, in any table and by any means. */
function changes(db: Db): number {
  return db.get<{ total: number }>("SELECT total_changes() AS total")?.total ?? -1
}

/** Every row of the tables, as text to compare. */
function rowsAsText(db: Db, tables: string[]): string {
  return JSON.stringify(rowsOf(db, tables))
}

/** The names a reader is shown for whoever owns the issue now. */
function owners(db: Db): string[] | undefined {
  return subjectTimeline(db, ISSUE)
    ?.keys.find((key) => key.predicate === "owner")
    ?.current.map((fact) => fact.text)
}

/** Marks an account for removal, and takes what the timeline holds of it, step by step, until a step finds nothing. */
function removeAccount(db: Db, accountId: string): void {
  setAccountStatus(db, accountId, "disconnected")
  let taken = true
  while (taken) taken = removeTimelineStep(db, accountId).taken
}

/** Maya as the chat knows her, seen first, as the tracker does, and as the drive does, seen last, each a person of their own. */
function threeMayas(db: Db): [string, string, string] {
  recordPerson(db, version(MAYA_CHAT, "Maya O."))
  recordPerson(db, version(MAYA, "Maya Okafor", { at: CHANGED }))
  recordPerson(db, version(MAYA_DRIVE, "M. Okafor", { at: LATER }))
  return [ownPerson(MAYA_CHAT), ownPerson(MAYA), ownPerson(MAYA_DRIVE)]
}

describe("a merge and its undo", () => {
  test("rewrite no fact: every row of the facts, their links and the claims stays as it was, and the owner is named as the person they are with", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor"))
    recordPerson(db, version(MAYA_CODE, "mokafor", { handle: "mokafor" }))
    // The tracker gave the issue to Maya, and then to her login on the code host, each named by the identity's id.
    insertClaim(db, said({ value: idOf(MAYA), at: CREATED }))
    insertClaim(db, said({ value: idOf(MAYA_CODE), at: CHANGED, ordinal: 1 }))
    recomputeKey(db, OWNER, RECORDED)
    const before = rowsAsText(db, FACT_TABLES)
    // Two stretches, each on its basis and the first closed by the second's claim, and the two claims.
    expect(Object.values(rowsOf(db, FACT_TABLES)).map((rows) => rows.length)).toEqual([2, 3, 2])
    expect(owners(db)).toEqual(["mokafor"])

    expect(mergePeople(db, ownPerson(MAYA_CODE), ownPerson(MAYA), MERGED)).toEqual([idOf(MAYA_CODE)])

    expect(rowsAsText(db, FACT_TABLES)).toBe(before)
    expect(owners(db)).toEqual(["Maya Okafor"])

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")

    expect(rowsAsText(db, FACT_TABLES)).toBe(before)
    expect(owners(db)).toEqual(["mokafor"])
  })

  test("make the two one key term, and one person for a name of either or for a given name both have; the undo makes them two again", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor"))
    recordPerson(db, version(MAYA_CHAT, "Maya Okafur", { at: CHANGED }))
    const [maya, chat] = [ownPerson(MAYA), ownPerson(MAYA_CHAT)]
    // The chat's was seen later, so it comes first; both go by Maya, which names two people and resolves to neither.
    expect(peopleNamedSince(db, CREATED, 50)).toEqual(["Maya Okafur", "Maya Okafor"])
    expect(resolveName(db, "maya")).toEqual(namesPeople(maya, chat))

    mergePeople(db, chat, maya, MERGED)

    expect(peopleNamedSince(db, CREATED, 50)).toEqual(["Maya Okafor"])
    for (const name of ["Maya Okafur", "Maya Okafor", "maya"]) expect(resolveName(db, name), name).toEqual(namesPeople(maya))

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")

    expect(peopleNamedSince(db, CREATED, 50)).toEqual(["Maya Okafur", "Maya Okafor"])
    expect(resolveName(db, "maya")).toEqual(namesPeople(maya, chat))
    expect(resolveName(db, "Maya Okafur")).toEqual(namesPeople(chat))
  })
})

describe("a merge", () => {
  test("moves every identity the person has, first seen first, each pinned with the user's link and a row of its own; the person left goes with the user's names", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor", { at: CHANGED }))
    // An event named the chat's Maya first; then her login was told of, seen before anything else; then the chat's own word on
    // her, with the code host's no-reply address, joined her to the login's person.
    seeIdentity(db, MAYA_CHAT, CREATED)
    recordPerson(db, version(MAYA_CODE, "mokafor", { handle: "mokafor", at: EARLIER }))
    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "mokafor@users.noreply.github.com" }))
    const [login, into] = [ownPerson(MAYA_CODE), ownPerson(MAYA)]
    nameByUser(db, login, "Mo")
    expect(read(db, MAYA_CHAT)).toMatchObject({ principalId: login, linkMethod: "noreply" })
    expect(nameOf(db, into)).toEqual(named("Maya Okafor"))

    const identities = mergePeople(db, login, into, MERGED)

    expect(identities).toEqual([idOf(MAYA_CODE), idOf(MAYA_CHAT)])
    expect(decisions(db)).toEqual([moved(1, MAYA_CODE, login, into), moved(2, MAYA_CHAT, login, into)])
    for (const who of [MAYA_CODE, MAYA_CHAT]) {
      expect(read(db, who), who.ref).toMatchObject({ principalId: into, linkMethod: "user", pinned: true })
    }
    expect(read(db, MAYA)).toMatchObject({ principalId: into, linkMethod: "alone", pinned: false })
    expect(readPrincipal(db, login)).toBeUndefined()
    expect(count(db, "alias WHERE target_kind = 'principal'")).toBe(0)
    // The login was seen first and is only a login, so the person is called by the chat's name, seen before the tracker's.
    expect(nameOf(db, into)).toEqual(named("Maya O."))
  })

  test("leaves a person who keeps an identity of an account on its way out, with that identity and no row of it, until the removal takes it", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor"))
    // The chat's Maya and the drive's, one person by the address both vouch for.
    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "maya@chat.test" }))
    recordPerson(db, version(MAYA_DRIVE, "Maya Okafor", { email: "maya@chat.test", at: CHANGED }))
    const [person, into] = [ownPerson(MAYA_CHAT), ownPerson(MAYA)]
    expect(read(db, MAYA_DRIVE)).toMatchObject({ principalId: person, linkMethod: "email" })
    setAccountStatus(db, DRIVE, "disconnected")

    expect(mergePeople(db, person, into, MERGED)).toEqual([idOf(MAYA_CHAT)])

    expect(decisions(db)).toEqual([moved(1, MAYA_CHAT, person, into)])
    expect(read(db, MAYA_CHAT).principalId).toBe(into)
    expect(read(db, MAYA_DRIVE)).toMatchObject({ principalId: person, linkMethod: "email", pinned: false })
    // No account in use names them any more.
    expect(nameOf(db, person)).toEqual(named(null))

    removeAccount(db, DRIVE)

    expect(readIdentity(db, idOf(MAYA_DRIVE))).toBeUndefined()
    expect(readPrincipal(db, person)).toBeUndefined()
    expect(decisions(db)).toEqual([moved(1, MAYA_CHAT, person, into)])
  })

  test("gives nothing and writes nothing for a person nobody knows, or whose every identity is of an account on its way out, on either side", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor"))
    recordPerson(db, version(MAYA_DRIVE, "Maya Okafor"))
    setAccountStatus(db, DRIVE, "disconnected")
    const [maya, going, nobody] = [ownPerson(MAYA), ownPerson(MAYA_DRIVE), "principal-of-nobody"]
    const written = changes(db)

    for (const [from, into] of [
      [nobody, maya],
      [maya, nobody],
      [going, maya],
      [maya, going]
    ] as const) {
      expect(mergePeople(db, from, into, MERGED), `${from} into ${into}`).toBeUndefined()
    }

    expect(changes(db) - written).toBe(0)
  })

  test("keeps the identity where it put it when a newer version of its own event brings another person's address, and an undo where the undo puts it", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor"))
    recordPerson(db, version(MAYA_CHAT, "Maya O."))
    recordPerson(db, version(THEO, "Theo Brandt", { email: "theo@example.test" }))
    const [left, into] = [ownPerson(MAYA_CHAT), ownPerson(MAYA)]
    mergePeople(db, left, into, MERGED)

    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "theo@example.test", at: CHANGED }))

    expect(read(db, MAYA_CHAT)).toMatchObject({ principalId: into, emailNorm: "theo@example.test", linkMethod: "user", pinned: true })

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")
    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "theo@example.test", at: LATER }))

    expect(read(db, MAYA_CHAT)).toMatchObject({ principalId: left, linkMethod: "user", pinned: true })
    expect(read(db, THEO).principalId).toBe(ownPerson(THEO))
    expect(count(db, "principal")).toBe(3)
  })

  test("that fails takes nothing: no row, no move and no deletion is left", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA, "Maya Okafor"))
    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "maya@chat.test" }))
    recordPerson(db, version(MAYA_DRIVE, "Maya Okafor", { email: "maya@chat.test", at: CHANGED }))
    nameByUser(db, ownPerson(MAYA_CHAT), "Mo")
    const before = rowsAsText(db, TIMELINE_TABLES_NOW)
    // The table lets the chat's identity move, and refuses the drive's, which the merge moves second: it was seen later.
    db.exec(
      `CREATE TRIGGER refuse_the_second BEFORE UPDATE ON identity WHEN NEW.id = '${idOf(MAYA_DRIVE)}'
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    expect(() => mergePeople(db, ownPerson(MAYA_CHAT), ownPerson(MAYA), MERGED)).toThrow("refused by the test")

    expect(rowsAsText(db, TIMELINE_TABLES_NOW)).toBe(before)
  })
})

describe("an undo", () => {
  test("puts the identity back with the person it left, made again under their id at the undo's time, still pinned, and both are called as before", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA_CHAT, "Maya O."))
    recordPerson(db, version(MAYA, "Maya Okafor", { at: CHANGED }))
    const [left, into] = [ownPerson(MAYA_CHAT), ownPerson(MAYA)]
    mergePeople(db, left, into, MERGED)
    expect(readPrincipal(db, left)).toBeUndefined()
    expect(nameOf(db, into)).toEqual(named("Maya O."))

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")

    expect(read(db, MAYA_CHAT)).toMatchObject({ principalId: left, linkMethod: "user", pinned: true })
    expect(readPrincipal(db, left)).toEqual({ id: left, displayName: "Maya O.", isSelf: false, createdAt: UNDONE })
    expect(decisions(db)).toEqual([moved(1, MAYA_CHAT, left, into), moved(2, MAYA_CHAT, into, left, { at: UNDONE, action: "undo" })])
    expect(nameOf(db, left)).toEqual(named("Maya O."))
    expect(nameOf(db, into)).toEqual(named("Maya Okafor"))
  })

  test("deletes the person merged into when it leaves them with nobody, as when the account of their own identity was removed meanwhile", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA_CHAT, "Maya O."))
    recordPerson(db, version(MAYA, "Maya Okafor"))
    const [left, into] = [ownPerson(MAYA_CHAT), ownPerson(MAYA)]
    mergePeople(db, left, into, MERGED)
    removeAccount(db, ACCOUNT)
    // The chat's identity alone keeps the person who was made for the tracker's.
    expect(nameOf(db, into)).toEqual(named("Maya O."))

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")

    expect(readPrincipal(db, into)).toBeUndefined()
    expect(read(db, MAYA_CHAT).principalId).toBe(left)
    expect(db.all("SELECT id FROM principal")).toEqual([{ id: left }])
  })

  test("names the person merged into again, so that nothing of an account removed afterwards stays in their name", () => {
    const db = fourAccounts()
    // Wren of the tracker, seen first, merged into Wren of the chat, who took the tracker's name with her.
    recordPerson(db, version(WREN, "Wren Quokka"))
    recordPerson(db, version(WREN_CHAT, "Wren Quoka", { at: CHANGED }))
    const into = ownPerson(WREN_CHAT)
    mergePeople(db, ownPerson(WREN), into, MERGED)
    expect(nameOf(db, into)).toEqual(named("Wren Quokka"))

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")
    removeAccount(db, ACCOUNT)

    expect(rowsAsText(db, TIMELINE_TABLES_NOW).toLowerCase()).not.toContain("quokka")
    expect(nameOf(db, into)).toEqual(named("Wren Quoka"))
  })

  test("of a row about another account's identity makes again, under their id at the undo's time, the person made for an identity of a removed account", () => {
    const db = fourAccounts()
    // The tracker's Maya, joined by the chat's through the address both vouch for, and the two merged into the drive's Maya.
    recordPerson(db, version(MAYA, "Maya Okafor", { email: "maya@example.test" }))
    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "maya@example.test", at: CHANGED }))
    recordPerson(db, version(MAYA_DRIVE, "M. Okafor"))
    const [made, into] = [ownPerson(MAYA), ownPerson(MAYA_DRIVE)]
    expect(read(db, MAYA_CHAT)).toMatchObject({ principalId: made, linkMethod: "email" })
    mergePeople(db, made, into, MERGED)
    removeAccount(db, ACCOUNT)
    // The row about the tracker's identity went with it, and the chat's names the person made for the tracker's.
    expect(decisions(db)).toEqual([moved(2, MAYA_CHAT, made, into)])
    expect(readPrincipal(db, made)).toBeUndefined()

    expect(undoMerge(db, 2, UNDONE)).toBe("undone")

    expect(readPrincipal(db, made)).toEqual({ id: made, displayName: "Maya O.", isSelf: false, createdAt: UNDONE })
    expect(read(db, MAYA_CHAT).principalId).toBe(made)
    expect(nameOf(db, into)).toEqual(named("M. Okafor"))
  })

  test("is not found for a number no row has or once the identity's account is on its way out, and refused for an undo's row and a merge undone", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA_CHAT, "Maya O."))
    recordPerson(db, version(MAYA, "Maya Okafor"))
    const [left, into] = [ownPerson(MAYA_CHAT), ownPerson(MAYA)]
    mergePeople(db, left, into, MERGED)
    expect(undoMerge(db, 1, UNDONE)).toBe("undone")
    const written = changes(db)

    expect(undoMerge(db, 99, UNDONE)).toBe("not_found")
    expect(undoMerge(db, 2, UNDONE)).toBe("conflict")
    expect(undoMerge(db, 1, UNDONE)).toBe("conflict")
    expect(changes(db) - written).toBe(0)

    // The same merge again, and then the chat's account is marked for removal.
    mergePeople(db, left, into, LATER)
    setAccountStatus(db, CHAT, "disconnected")
    const marked = changes(db)

    expect(undoMerge(db, 3, UNDONE)).toBe("not_found")

    expect(changes(db) - marked).toBe(0)
    expect(read(db, MAYA_CHAT).principalId).toBe(into)
  })

  test("takes merges stacked on one another back newest first: one that a later merge of its identity stands on is refused until that is undone", () => {
    const db = fourAccounts()
    const [p, q, r] = threeMayas(db)
    mergePeople(db, p, q, MERGED)
    // Q is merged into R with both the identities Q has now, the chat's first: it was seen first.
    expect(mergePeople(db, q, r, MERGED)).toEqual([idOf(MAYA_CHAT), idOf(MAYA)])

    expect(undoMerge(db, 1, UNDONE)).toBe("conflict")
    expect(undoMerge(db, 2, UNDONE)).toBe("undone")
    expect(read(db, MAYA_CHAT).principalId).toBe(q)
    expect(undoMerge(db, 1, UNDONE)).toBe("undone")
    expect(read(db, MAYA_CHAT).principalId).toBe(p)
    expect(readPrincipal(db, p)?.createdAt).toBe(UNDONE)
    expect(undoMerge(db, 3, UNDONE)).toBe("undone")
    expect(undoMerge(db, 1, UNDONE)).toBe("conflict")

    expect([MAYA_CHAT, MAYA, MAYA_DRIVE].map((who) => read(db, who).principalId)).toEqual([p, q, r])
    expect([p, q, r].map((id) => nameOf(db, id))).toEqual([named("Maya O."), named("Maya Okafor"), named("M. Okafor")])
    expect(count(db, "principal")).toBe(3)
  })

  test("that fails takes nothing: the person it left is not made again, and the identity stays where the merge put it", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA_CHAT, "Maya O."))
    recordPerson(db, version(MAYA, "Maya Okafor"))
    mergePeople(db, ownPerson(MAYA_CHAT), ownPerson(MAYA), MERGED)
    const before = rowsAsText(db, TIMELINE_TABLES_NOW)
    // The table refuses the undo's row, which comes after the person is made again and the identity is moved.
    db.exec(
      `CREATE TRIGGER refuse_the_undo BEFORE INSERT ON identity_decision WHEN NEW.action = 'undo'
       BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    )

    expect(() => undoMerge(db, 1, UNDONE)).toThrow("refused by the test")

    expect(rowsAsText(db, TIMELINE_TABLES_NOW)).toBe(before)
    expect(readPrincipal(db, ownPerson(MAYA_CHAT))).toBeUndefined()
  })

  test("moves nothing else: an identity that joined by the moved identity's address while the merge stood stays with the person merged into", () => {
    const db = fourAccounts()
    recordPerson(db, version(MAYA_CHAT, "Maya O.", { email: "maya@chat.test" }))
    recordPerson(db, version(MAYA, "Maya Okafor"))
    const [left, into] = [ownPerson(MAYA_CHAT), ownPerson(MAYA)]
    mergePeople(db, left, into, MERGED)
    // The drive's Maya comes, with the chat's address, while the merge stands.
    recordPerson(db, version(MAYA_DRIVE, "Maya Okafor", { email: "maya@chat.test", at: CHANGED }))
    expect(read(db, MAYA_DRIVE)).toMatchObject({ principalId: into, linkMethod: "email", pinned: false })

    expect(undoMerge(db, 1, UNDONE)).toBe("undone")

    expect(read(db, MAYA_CHAT).principalId).toBe(left)
    expect(read(db, MAYA_DRIVE)).toMatchObject({ principalId: into, linkMethod: "email", pinned: false })

    recordPerson(db, version(MAYA_DRIVE, "Maya Okafor", { email: "maya@chat.test", at: LATER }))

    expect(read(db, MAYA_DRIVE)).toMatchObject({ principalId: into, linkMethod: "email", pinned: false })
    expect(decisions(db).map((row) => row.identityId)).toEqual([idOf(MAYA_CHAT), idOf(MAYA_CHAT)])
  })
})

describe("the merges an undo can take back", () => {
  test("are of each identity its newest merge no undo took back, newest first, and the one before it once that is undone", () => {
    const db = fourAccounts()
    const [p, q, r] = threeMayas(db)

    mergePeople(db, p, q, MERGED)
    expect(inForce(db)).toEqual([1])
    mergePeople(db, q, r, MERGED)

    expect(mergesInForce(db)).toEqual([moved(3, MAYA, q, r), moved(2, MAYA_CHAT, q, r)])

    undoMerge(db, 2, UNDONE)
    expect(inForce(db)).toEqual([3, 1])
    undoMerge(db, 1, UNDONE)
    undoMerge(db, 3, UNDONE)
    expect(inForce(db)).toEqual([])
  })

  test("are a merge made again after its undo, and never the first of the two", () => {
    const db = fourAccounts()
    const [p, q] = threeMayas(db)

    mergePeople(db, p, q, MERGED)
    undoMerge(db, 1, UNDONE)
    mergePeople(db, p, q, LATER)

    expect(inForce(db)).toEqual([3])
    expect(undoMerge(db, 1, UNDONE)).toBe("conflict")
  })

  test("leave out a merge whose identity was moved since, one whose identity's account is on its way out, and one whose identity is gone", () => {
    const db = fourAccounts()
    // Maya of the chat, the drive and the code host, each merged into the tracker's Maya, then Theo and Wren of the chat into theirs.
    for (const [who, name] of [
      [MAYA, "Maya Okafor"],
      [THEO, "Theo Brandt"],
      [WREN, "Wren Quoka"],
      [MAYA_CHAT, "Maya O."],
      [MAYA_DRIVE, "M. Okafor"],
      [MAYA_CODE, "mokafor"],
      [THEO_CHAT, "Theo B."],
      [WREN_CHAT, "Wren Q."]
    ] as const) {
      recordPerson(db, version(who, name))
    }
    for (const [who, into] of [
      [MAYA_CHAT, MAYA],
      [MAYA_DRIVE, MAYA],
      [MAYA_CODE, MAYA],
      [THEO_CHAT, THEO],
      [WREN_CHAT, WREN]
    ] as const) {
      mergePeople(db, ownPerson(who), ownPerson(into), MERGED)
    }
    expect(inForce(db)).toEqual([5, 4, 3, 2, 1])

    db.run("UPDATE identity SET principal_id = ? WHERE id = ?", ownPerson(THEO), idOf(MAYA_CHAT))
    setAccountStatus(db, DRIVE, "disconnected")
    deleteIdentity(db, idOf(MAYA_CODE))

    expect(inForce(db)).toEqual([5, 4])
    expect(undoMerge(db, 1, UNDONE)).toBe("conflict")
    expect(undoMerge(db, 2, UNDONE)).toBe("not_found")
    expect(undoMerge(db, 3, UNDONE)).toBe("not_found")
  })
})
