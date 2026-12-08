import { describe, expect, test } from "vitest"
import { identityIdOf, principalIdOf } from "../../src/ledger/ids"
import { mergePeople } from "../../src/ledger/merges"
import { recordPerson, type PersonVersion } from "../../src/ledger/people"
import { PEOPLE_COMPARED, sharedTriples, suggestPeople, type Suggestion } from "../../src/ledger/suggestions"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import type { Db } from "../../src/store/database"
import { ACCOUNT, CHANGED, CREATED, timelineDatabase } from "../store/timelineTables/support"

/** A chat's account, a drive's, a code host's, and one account that holds the people of two sources. */
const CHAT = "acct-chat"
const DRIVE = "acct-drive"
const CODE = "acct-code"
const FIXTURE = "acct-fixture"
/** Before and after every other moment an event of these tests happened at. */
const EARLIER = "2026-09-15T08:00:00.000Z"
const LATER = "2026-10-26T09:00:00.000Z"
/** When the user merged two people, by this installation's clock. */
const MERGED = "2026-11-02T10:00:00.000Z"

/** One account of one source, which tells apart the people it knows. */
interface Place {
  accountId: string
  source: string
}

const TRACKER: Place = { accountId: ACCOUNT, source: "linear" }
const CHAT_ROOM: Place = { accountId: CHAT, source: "slack" }
const DRIVE_FOLDER: Place = { accountId: DRIVE, source: "gdrive" }
const CODE_HOST: Place = { accountId: CODE, source: "github" }

/** The database with the chat's account, the drive's, the code host's and the one of two sources in it. */
function fiveAccounts(): Db {
  const db = timelineDatabase()
  for (const [id, source] of [
    [CHAT, "slack"],
    [DRIVE, "gdrive"],
    [CODE, "github"],
    [FIXTURE, "fixture"]
  ] as const) {
    insertAccount(db, { id, source, label: `A made-up ${source} account`, config: {}, status: "connected", createdAt: CREATED })
  }
  return db
}

/**
 * Takes in the newest version of somebody's own event, under the name given, and returns the id of the person made for their
 * identity. What is left out is a person with no handle and no address, at the moment the issue was made.
 */
function person(db: Db, place: Place, ref: string, displayName: string, says: Partial<PersonVersion> = {}): string {
  recordPerson(db, { ...place, ref, displayName, handle: null, email: null, bot: false, at: CREATED, newest: true, ...says })
  return principalIdOf(identityIdOf(place.accountId, place.source, ref))
}

/** Somebody known by a login alone, which their source gives as both their name and their handle, as GitHub does. */
function loginPerson(db: Db, login: string, place = CODE_HOST, at = CREATED): string {
  return person(db, place, `${place.source}:user:${login}`, login, { handle: login, at })
}

/** The suggestion of two people who have as many identities: the one whose id sorts later moves. */
function evenPair(one: string, other: string): Suggestion {
  return one > other ? { principalId: one, intoPrincipalId: other } : { principalId: other, intoPrincipalId: one }
}

/** A moment some minutes after another, in the form the store keeps. */
function minutesAfter(at: string, minutes: number): string {
  return new Date(Date.parse(at) + minutes * 60_000).toISOString()
}

/**
 * People of the code host, each known by a login of their own and seen a minute after the one before, from the moment given:
 * nothing suggests any of them, and each is one of the people seen most recently that the suggestions compare.
 */
function crowd(db: Db, count: number, from: string): void {
  for (let n = 0; n < count; n++) loginPerson(db, `crowd${n}`, CODE_HOST, minutesAfter(from, n))
}

describe("the letter triples two names share", () => {
  test("are counted as the report's table counts them, each word padded with two spaces before and one after", () => {
    expect(sharedTriples("maya okafur", "maya okafor")).toEqual({ shared: 9, either: 15 })
    expect(sharedTriples("sam whitlok", "sam whitlock")).toEqual({ shared: 10, either: 15 })
    expect(sharedTriples("theo brant", "theo brandt")).toEqual({ shared: 9, either: 14 })
    expect(sharedTriples("inez calder", "ines calder")).toEqual({ shared: 10, either: 14 })
    expect(sharedTriples("sam whitlock", "sean whitlock")).toEqual({ shared: 10, either: 17 })
    expect(sharedTriples("mokafor", "maya okafor")).toEqual({ shared: 6, either: 14 })
    expect(sharedTriples("maya okafor", "maia okafur")).toEqual({ shared: 6, either: 18 })
  })
})

describe("the suggestions", () => {
  test("join two people whose full names share three fifths of the letter triples either has, and not two whose names share fewer", () => {
    const db = fiveAccounts()
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor")
    const okafur = person(db, CHAT_ROOM, "U01", "Maya Okafur")
    // 9 of 15 is exactly three fifths, and 10 of 17 less.
    person(db, TRACKER, "u-sam", "Sam Whitlock")
    person(db, CHAT_ROOM, "U03", "Sean Whitlock")

    expect(suggestPeople(db)).toEqual([evenPair(okafor, okafur)])
  })

  test("join two people of one full name, and none of three who have it", () => {
    const db = fiveAccounts()
    const tracker = person(db, TRACKER, "u-ines", "Ines Calder")
    const chat = person(db, CHAT_ROOM, "U04", "Ines Calder")
    expect(suggestPeople(db)).toEqual([evenPair(tracker, chat)])

    person(db, DRIVE_FOLDER, "ines", "Ines Calder")

    expect(suggestPeople(db)).toEqual([])
  })

  test("join nobody to a person whose name is alike two people's", () => {
    const db = fiveAccounts()
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor")
    const okafur = person(db, CHAT_ROOM, "U01", "Maya Okafur")
    expect(suggestPeople(db)).toEqual([evenPair(okafor, okafur)])

    // Alike both of them, 9 of 15 each, as they are alike each other.
    person(db, DRIVE_FOLDER, "maya", "Maya Okafar")

    expect(suggestPeople(db)).toEqual([])
  })

  test("join two people only when each is the other's one candidate, so a name alike two names that are not alike joins nobody", () => {
    const db = fiveAccounts()
    const between = person(db, CHAT_ROOM, "U01", "Maya Okafur")
    const maia = person(db, DRIVE_FOLDER, "maia-okafur", "Maia Okafur")
    expect(suggestPeople(db)).toEqual([evenPair(between, maia)])

    // Alike Maya Okafur alone, as Maia Okafur is: taking both suggestions would join three people.
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor")
    // One id sorts before the middle one's and the other after, so that a pair taken from either side alone would show.
    expect([maia, okafor].map((id) => id < between)).toEqual([true, false])

    expect(suggestPeople(db)).toEqual([])
  })

  test("compare each full name a person goes by on its own, never the letter triples of all their names together", () => {
    const db = fiveAccounts()
    // One person by the address both vouch for, called by the whole name in the tracker and in short in the chat.
    const sam = person(db, TRACKER, "u-sam", "Sam Whitlock", { email: "sam@example.test" })
    person(db, CHAT_ROOM, "U03", "Sam W.", { email: "sam@example.test" })
    // Alike the whole name, 10 of 15; Sean Whitlock is alike neither name, 10 of 17 and 2 of 18.
    const whitlok = person(db, DRIVE_FOLDER, "sam", "Sam Whitlok")
    person(db, CODE_HOST, "github:user:sean", "Sean Whitlock")

    expect(suggestPeople(db)).toEqual([{ principalId: whitlok, intoPrincipalId: sam }])
  })

  test("try the same full name before a name alike: the alike one is suggested once the two of one name are joined", () => {
    const db = fiveAccounts()
    const tracker = person(db, TRACKER, "u-maya", "Maya Okafor")
    const chat = person(db, CHAT_ROOM, "U01", "Maya Okafor")
    const drive = person(db, DRIVE_FOLDER, "maya", "Maya Okafur", { at: CHANGED })
    const exact = evenPair(tracker, chat)
    expect(suggestPeople(db)).toEqual([exact])

    mergePeople(db, exact.principalId, exact.intoPrincipalId, MERGED)

    expect(suggestPeople(db)).toEqual([{ principalId: drive, intoPrincipalId: exact.intoPrincipalId }])
  })

  test("never join two people one account of one source tells apart, and count each against a third", () => {
    const db = fiveAccounts()
    // The chat says these two are two people.
    person(db, CHAT_ROOM, "U05", "Alex Kim")
    person(db, CHAT_ROOM, "U06", "Alex Kim")
    expect(suggestPeople(db)).toEqual([])

    person(db, TRACKER, "u-alex", "Alex Kim")

    expect(suggestPeople(db)).toEqual([])
  })

  // Ines Calder of the tracker and of the chat is one person, by the address both vouch for, and has the places of both.
  test.each([
    { place: DRIVE_FOLDER, ref: "ines", joined: true, other: "of the drive is joined to her" },
    { place: CHAT_ROOM, ref: "U05", joined: false, other: "of the chat is not, since the chat tells the two apart" }
  ])("compare every place a person has an identity in: another Ines Calder $other", ({ place, ref, joined }) => {
    const db = fiveAccounts()
    const ines = person(db, TRACKER, "u-ines", "Ines Calder", { email: "ines@example.test" })
    person(db, CHAT_ROOM, "U04", "Ines Calder", { email: "ines@example.test" })
    const other = person(db, place, ref, "Ines Calder")

    expect(suggestPeople(db)).toEqual(joined ? [{ principalId: other, intoPrincipalId: ines }] : [])
  })

  test("count against a person the one their own source tells apart from them, so that a third alike them both stays apart", () => {
    const db = fiveAccounts()
    const okafor = person(db, CHAT_ROOM, "U01", "Maya Okafor")
    const okafore = person(db, TRACKER, "u-maya", "Maya Okafore")
    expect(suggestPeople(db)).toEqual([evenPair(okafor, okafore)])

    // Alike Maya Okafor and not Maya Okafore, and of the chat, as Maya Okafor is.
    person(db, CHAT_ROOM, "U02", "Maya Okafur")
    expect(sharedTriples("maya okafore", "maya okafur")).toEqual({ shared: 9, either: 16 })

    expect(suggestPeople(db)).toEqual([])
  })

  test("join two people of one account whom two of its sources know", () => {
    const db = fiveAccounts()
    const ines = person(db, { accountId: FIXTURE, source: "linear" }, "linear:user:104", "Ines Calder")
    const inez = person(db, { accountId: FIXTURE, source: "gdrive" }, "gdrive:user:7009", "Inez Calder")

    expect(suggestPeople(db)).toEqual([evenPair(ines, inez)])
  })

  test("never join a bot, nor count one of a person's name", () => {
    const db = fiveAccounts()
    person(db, TRACKER, "u-bot", "Release Bot", { bot: true })
    person(db, CHAT_ROOM, "B01", "Release Bot", { bot: true })
    const tracker = person(db, TRACKER, "u-ines", "Ines Calder")
    const chat = person(db, CHAT_ROOM, "U04", "Ines Calder")
    person(db, DRIVE_FOLDER, "ines-bot", "Ines Calder", { bot: true })

    expect(suggestPeople(db)).toEqual([evenPair(tracker, chat)])
  })

  test("neither join nor count anybody of an account on its way out", () => {
    const db = fiveAccounts()
    const chat = person(db, CHAT_ROOM, "U05", "Alex Kim")
    const tracker = person(db, TRACKER, "u-alex", "Alex Kim")
    person(db, DRIVE_FOLDER, "alex", "Alex Kim")
    const inez = person(db, TRACKER, "u-inez", "Inez Calder")
    const ines = person(db, DRIVE_FOLDER, "ines", "Ines Calder")
    expect(suggestPeople(db)).toEqual([evenPair(inez, ines)])

    setAccountStatus(db, DRIVE, "disconnected")

    expect(suggestPeople(db)).toEqual([evenPair(chat, tracker)])
  })

  test("move the one with fewer identities, and of two with as many the one whose id sorts later; one person's are no pair", () => {
    const db = fiveAccounts()
    // One person by the address both vouch for, who goes by her name twice.
    const ines = person(db, TRACKER, "u-ines", "Ines Calder", { email: "ines@example.test" })
    person(db, CHAT_ROOM, "U04", "Ines Calder", { email: "ines@example.test" })
    const inez = person(db, DRIVE_FOLDER, "inez", "Inez Calder")

    expect(suggestPeople(db)).toEqual([{ principalId: inez, intoPrincipalId: ines }])
  })

  test("come newest first, by the later of the moments the two of a pair were last seen", () => {
    const db = fiveAccounts()
    // One of these two was seen before everyone else, and the other after.
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor", { at: EARLIER })
    const okafur = person(db, CHAT_ROOM, "U01", "Maya Okafur", { at: LATER })
    const whitlock = person(db, TRACKER, "u-sam", "Sam Whitlock", { at: CHANGED })
    const whitlok = person(db, CHAT_ROOM, "U03", "Sam Whitlok", { at: CHANGED })

    expect(suggestPeople(db)).toEqual([evenPair(okafor, okafur), evenPair(whitlock, whitlok)])
  })

  test("count a person as seen when any identity of theirs was last seen, so one seen both first and last makes their pair the newest", () => {
    const db = fiveAccounts()
    // Ines of the tracker, seen before everyone else, and of the chat, seen after: one person by the address both vouch for.
    const ines = person(db, TRACKER, "u-ines", "Ines Calder", { email: "ines@example.test", at: EARLIER })
    person(db, CHAT_ROOM, "U04", "Ines Calder", { email: "ines@example.test", at: LATER })
    const inez = person(db, DRIVE_FOLDER, "inez", "Inez Calder", { at: EARLIER })
    // A pair seen in between.
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor", { at: CHANGED })
    const okafur = person(db, CHAT_ROOM, "U01", "Maya Okafur", { at: CHANGED })

    expect(suggestPeople(db)).toEqual([{ principalId: inez, intoPrincipalId: ines }, evenPair(okafor, okafur)])
  })

  test("come by the id of the person who moves when two pairs were last seen at one moment", () => {
    const db = fiveAccounts()
    const pairs = [
      evenPair(person(db, TRACKER, "u-maya", "Maya Okafor", { at: CHANGED }), person(db, CHAT_ROOM, "U01", "Maya Okafur", { at: CHANGED })),
      evenPair(person(db, TRACKER, "u-theo", "Theo Brandt", { at: CHANGED }), person(db, CHAT_ROOM, "U02", "Theo Brant", { at: CHANGED }))
    ]

    expect(suggestPeople(db)).toEqual(pairs.toSorted((a, b) => (a.principalId < b.principalId ? -1 : 1)))
  })
})

describe("the suggestions of a person known by a login alone", () => {
  test.each([
    { by: "a given name", login: "theo", name: "Theo Brandt", handle: null },
    { by: "a full name, folded", login: "maya-okafor", name: "Maya Okafor", handle: null },
    { by: "a first initial and a surname", login: "mokafor", name: "Maya Okafor", handle: null },
    { by: "a first initial and the last word of the name", login: "tbrandt", name: "Theo J. Brandt", handle: null },
    { by: "a handle", login: "inesc", name: "Ines Calder", handle: "inesc" }
  ])("join the login to the one person whose name it is, by $by", ({ login, name, handle }) => {
    const db = fiveAccounts()
    const named = person(db, TRACKER, "u-1", name, { handle })
    const code = loginPerson(db, login)

    expect(suggestPeople(db)).toEqual([evenPair(code, named)])
  })

  test("join a login to the same login of another code host", () => {
    const db = fiveAccounts()
    const code = loginPerson(db, "mokafor")
    const other = loginPerson(db, "mokafor", { accountId: FIXTURE, source: "github" })

    expect(suggestPeople(db)).toEqual([evenPair(code, other)])
  })

  // Folded, the second shares 9 of its 15 letter triples with her name, as a name alike does.
  test.each(["mokafur", "maya-okafur", "okafor", "m.okafor", "mayaokafor", "maya_o"])(
    "join no login only alike a name, nor one of another shape: %s",
    (login) => {
      const db = fiveAccounts()
      person(db, TRACKER, "u-maya", "Maya Okafor")
      loginPerson(db, login)

      expect(suggestPeople(db)).toEqual([])
    }
  )

  test("join no login that two people go by, as the given name of each", () => {
    const db = fiveAccounts()
    const theo = person(db, TRACKER, "u-theo", "Theo Brandt")
    const code = loginPerson(db, "theo")
    expect(suggestPeople(db)).toEqual([evenPair(code, theo)])

    person(db, CHAT_ROOM, "U02", "Theo Nakamura")

    expect(suggestPeople(db)).toEqual([])
  })

  test("join no login that two people's names make, one by a first initial and a surname and the other by a handle", () => {
    const db = fiveAccounts()
    const maya = person(db, TRACKER, "u-maya", "Maya Okafor")
    const code = loginPerson(db, "mokafor")
    expect(suggestPeople(db)).toEqual([evenPair(code, maya)])

    person(db, CHAT_ROOM, "U08", "Moses Kafor", { handle: "mokafor" })

    expect(suggestPeople(db)).toEqual([])
  })

  test("join no person whom two logins name, nor either login", () => {
    const db = fiveAccounts()
    const maya = person(db, TRACKER, "u-maya", "Maya Okafor")
    const code = loginPerson(db, "mokafor")
    expect(suggestPeople(db)).toEqual([evenPair(code, maya)])

    // The drive knows somebody by her given name alone.
    loginPerson(db, "maya", DRIVE_FOLDER)

    expect(suggestPeople(db)).toEqual([])
  })

  test("try a person's full name before a login: the login is suggested once the two of that name are joined", () => {
    const db = fiveAccounts()
    // The login is the handle of the tracker's Maya, and not of the chat's.
    const tracker = person(db, TRACKER, "u-maya", "Maya Okafor", { handle: "mo" })
    const chat = person(db, CHAT_ROOM, "U01", "Maya Okafor")
    const code = loginPerson(db, "mo")
    const exact = evenPair(tracker, chat)
    expect(suggestPeople(db)).toEqual([exact])

    mergePeople(db, exact.principalId, exact.intoPrincipalId, MERGED)

    expect(suggestPeople(db)).toEqual([{ principalId: code, intoPrincipalId: exact.intoPrincipalId }])
  })

  test("try a login before a name alike: the alike one is suggested once the login is joined", () => {
    const db = fiveAccounts()
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor")
    const okafur = person(db, CHAT_ROOM, "U01", "Maya Okafur")
    const code = loginPerson(db, "mokafor")
    const byLogin = evenPair(code, okafor)
    expect(suggestPeople(db)).toEqual([byLogin])

    mergePeople(db, byLogin.principalId, byLogin.intoPrincipalId, MERGED)

    expect(suggestPeople(db)).toEqual([{ principalId: okafur, intoPrincipalId: byLogin.intoPrincipalId }])
  })

  test("never join a login to the person it names when one account of one source knows both", () => {
    const db = fiveAccounts()
    person(db, CHAT_ROOM, "U01", "Maya Okafor")
    loginPerson(db, "mokafor", CHAT_ROOM)

    expect(suggestPeople(db)).toEqual([])
  })

  test("never join two people who each have a full name by the rule for a login, though each one's handle is the other's", () => {
    const db = fiveAccounts()
    // Her handle is his given name, and his handle is her first initial and surname; the two names are not alike.
    person(db, TRACKER, "u-maya", "Maya Okafor", { handle: "mo" })
    person(db, CHAT_ROOM, "U09", "Mo Kafor", { handle: "mokafor" })

    expect(suggestPeople(db)).toEqual([])
  })
})

describe("the people the suggestions compare", () => {
  test("are the 200 seen most recently: the 200th is compared, and once somebody else is seen, no longer", () => {
    const db = fiveAccounts()
    // The least recently seen of 200, then 198 others, then the one whose name is alike hers.
    const okafor = person(db, TRACKER, "u-maya", "Maya Okafor", { at: EARLIER })
    crowd(db, 198, CREATED)
    const okafur = person(db, CHAT_ROOM, "U01", "Maya Okafur", { at: CHANGED })
    expect(PEOPLE_COMPARED).toBe(200)

    expect(suggestPeople(db)).toEqual([evenPair(okafor, okafur)])

    loginPerson(db, "latecomer", CODE_HOST, LATER)

    expect(suggestPeople(db)).toEqual([])
  })

  test("are counted against everybody who has a full name of theirs, one seen before the 200 too", () => {
    const db = fiveAccounts()
    crowd(db, 198, CREATED)
    const chat = person(db, CHAT_ROOM, "U05", "Alex Kim", { at: CHANGED })
    const tracker = person(db, TRACKER, "u-alex", "Alex Kim", { at: CHANGED })
    expect(suggestPeople(db)).toEqual([evenPair(chat, tracker)])

    // The 201st, seen before everyone else.
    person(db, CHAT_ROOM, "U06", "Alex Kim", { at: EARLIER })

    expect(suggestPeople(db)).toEqual([])
  })

  test("are counted against everybody whose full name, given name or handle a login is, one seen before the 200 too", () => {
    const db = fiveAccounts()
    crowd(db, 198, CREATED)
    const theo = person(db, TRACKER, "u-theo", "Theo Brandt", { at: CHANGED })
    const code = loginPerson(db, "theo", CODE_HOST, CHANGED)
    expect(suggestPeople(db)).toEqual([evenPair(code, theo)])

    // The 201st, seen before everyone else.
    person(db, CHAT_ROOM, "U02", "Theo Nakamura", { at: EARLIER })

    expect(suggestPeople(db)).toEqual([])
  })
})
