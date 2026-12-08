import { describe, expect, test } from "vitest"
import { principalIdOf } from "../../../src/ledger/ids"
import { recordPerson } from "../../../src/ledger/people"
import { namesIn, type NameLookup } from "../../../src/live/questions/names"
import { setAccountStatus } from "../../../src/store/accounts"
import { addAlias, foldName, resolveName, type NameMatch } from "../../../src/store/aliases"
import type { Db } from "../../../src/store/database"
import { ACCOUNT, CREATED, ISSUE, timelineDatabase } from "../../store/timelineTables/support"

/** Two people and an issue, as a lookup gives them. */
const MAYA: NameMatch = { kind: "person", principalId: "principal-maya" }
const THEO: NameMatch = { kind: "person", principalId: "principal-theo" }
const ENG_142: NameMatch = { kind: "entity", entityId: "entity-eng-142", type: "issue" }

/** A made-up project, as a lookup gives it. */
const project = (id: string): NameMatch => ({ kind: "entity", entityId: id, type: "project" })

/** A lookup of names as they are folded, which keeps every name it is asked, in order, so that a test can count them. */
function lookupOver(known: ReadonlyMap<string, readonly NameMatch[]>): { lookUp: NameLookup; asked: string[] } {
  const asked: string[] = []
  const lookUp: NameLookup = (name) => {
    asked.push(name)
    return known.get(name) ?? []
  }
  return { lookUp, asked }
}

/** A store that knows Maya as the tracker's account knows her, and the issue by its key, with the store's lookup over it. */
function storeOfMaya(): { db: Db; lookUp: NameLookup; maya: NameMatch } {
  const db = timelineDatabase()
  addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
  const identity = recordPerson(db, {
    accountId: ACCOUNT,
    source: "linear",
    ref: "user:maya",
    displayName: "Maya Okafor",
    handle: "maya",
    email: null,
    bot: false,
    at: CREATED,
    newest: true
  })
  return { db, lookUp: (name) => resolveName(db, name), maya: { kind: "person", principalId: principalIdOf(identity) } }
}

describe("finding the known things a line names", () => {
  test("finds a name of one, two, three and four words, and none of five, each as the only name in a line", () => {
    const { lookUp } = lookupOver(
      new Map([
        ["tallybrook", [project("one")]],
        ["ledger service", [project("two")]],
        ["north star metrics", [project("three")]],
        ["quarterly pricing page refresh", [project("four")]],
        ["customer data retention policy draft", [project("five")]]
      ])
    )
    const found = (name: string): NameMatch[] => namesIn(`Who owns the ${name} now?`, lookUp)

    expect(found("Tallybrook")).toEqual([project("one")])
    expect(found("Ledger Service")).toEqual([project("two")])
    expect(found("North Star metrics")).toEqual([project("three")])
    expect(found("quarterly pricing page refresh")).toEqual([project("four")])
    expect(found("customer data retention policy draft")).toEqual([])
  })

  test("looks up at most 234 runs, of 1 to 4 words, whatever a line of 60 words folds into", () => {
    // Three of the sixty fold into two words each, so that the line holds 63 words as names are folded.
    const words = Array.from({ length: 57 }, (_value, index) => `word${index + 1}`)
    const line = [...words.slice(0, 20), "ENG-142", ...words.slice(20, 40), "it's", ...words.slice(40), "2.5"].join(" ")
    const folded = foldName(line).split(" ")
    const { lookUp, asked } = lookupOver(new Map<string, NameMatch[]>())

    namesIn(line, lookUp)

    const lengths = asked.map((name) => name.split(" ").length)
    expect([line.split(" ").length, folded.length]).toEqual([60, 63])
    expect(asked.filter((name) => !name.includes(" "))).toEqual(folded.slice(3))
    expect([1, 2, 3, 4].map((length) => lengths.filter((each) => each === length).length)).toEqual([60, 59, 58, 57])
    expect([asked.length, Math.max(...lengths)]).toEqual([234, 4])
    expect(asked.filter((name) => name.split(" ").some((word) => ["word1", "word2", "word3"].includes(word)))).toEqual([])
  })

  test("finds an issue's key however the line writes it", () => {
    const { lookUp } = lookupOver(new Map([["eng 142", [ENG_142]]]))
    const keys = ["ENG-142", "ENG 142", "eng-142", "E N G 142"]

    expect(keys.map((key) => namesIn(`What's the status of ${key} now?`, lookUp))).toEqual(keys.map(() => [ENG_142]))
  })

  test("joins only capitals that stand alone: not one that ends a word before them, nor one that begins the word after", () => {
    const eu = project("project-eu")
    const bob: NameMatch = { kind: "person", principalId: "principal-bob" }
    const { lookUp } = lookupOver(
      new Map([
        ["eu", [eu]],
        ["bob", [bob]]
      ])
    )

    expect(namesIn("Did the AWS E U rollout finish?", lookUp)).toEqual([eu])
    expect(namesIn("Is option A Bob's pick?", lookUp)).toEqual([bob])
  })

  test("counts a run that names two things not at all, and a thing found by two runs once", () => {
    const atlas: NameMatch[] = [project("project-atlas"), { kind: "entity", entityId: "repository-atlas", type: "repository" }]
    const { lookUp } = lookupOver(
      new Map([
        ["maya okafor", [MAYA]],
        ["maya", [MAYA]],
        ["atlas", atlas]
      ])
    )

    expect(namesIn("Did Maya Okafor move Atlas, or did Maya keep it?", lookUp)).toEqual([MAYA])
  })

  test("keeps two things of one kind apart: two issues a line names are two things", () => {
    const eng143: NameMatch = { kind: "entity", entityId: "entity-eng-143", type: "issue" }
    const { lookUp } = lookupOver(
      new Map([
        ["eng 142", [ENG_142]],
        ["eng 143", [eng143]]
      ])
    )

    expect(namesIn("Is ENG-142 still blocked on ENG-143?", lookUp)).toEqual([ENG_142, eng143])
  })

  test("gives the things in the order the line first names them", () => {
    const { lookUp } = lookupOver(
      new Map([
        ["maya", [MAYA]],
        ["theo", [THEO]],
        ["eng 142", [ENG_142]]
      ])
    )

    expect(namesIn("Theo said ENG-142 was Maya's, and Maya gave ENG-142 back to Theo", lookUp)).toEqual([THEO, ENG_142, MAYA])
  })
})

describe("finding the known things a line names through the store's one lookup of names", () => {
  test("finds a person by name and an issue by its key", () => {
    const { lookUp, maya } = storeOfMaya()

    expect(namesIn("Did Maya Okafor close ENG-101?", lookUp)).toEqual([maya, { kind: "entity", entityId: ISSUE, type: "issue" }])
  })

  test("finds nothing of an account that is on its way out", () => {
    const { db, lookUp } = storeOfMaya()
    expect(namesIn("Did Maya Okafor close ENG-101?", lookUp)).toHaveLength(2)

    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(namesIn("Did Maya Okafor close ENG-101?", lookUp)).toEqual([])
  })
})
