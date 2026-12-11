import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ERROR_CODES, METHODS, type MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { changeFailureInWords, identityInWords, personInWords } from "../src/renderer/lib/people"
import { failureInWords } from "../src/renderer/lib/unread"

type Person = MethodResult<"people.list">["suggestions"][number]["person"]
type Identity = Person["identities"][number]

const PERSON_SHAPE = METHODS["people.list"].result.shape.suggestions.element.shape.person
const IDENTITY_SHAPE = PERSON_SHAPE.shape.identities.element

/** The sentence for a merge or an undo the core refused because the list was out of date. */
const OUT_OF_DATE = "These people changed since the list was read. It has been read again."

// Each is taken through the protocol's schema, so that no case is one the core could not send.
function identity(source: string, name: string | null, handle: string | null): Identity {
  return IDENTITY_SHAPE.parse({ identityId: `${source}:${handle ?? name ?? "nobody"}`, source, name, handle })
}

function person(name: string | null, identities: Identity[]): Person {
  return PERSON_SHAPE.parse({ personId: `person:${name ?? "nobody"}`, name, identities })
}

describe("an identity, in words", () => {
  it("is what its source calls them, on that source by the name the window has for it", () => {
    expect(identityInWords(identity("linear", "Maya Okafor", "maya"))).toBe("Maya Okafor on Linear")
  })

  it("is their login where the source gives no name, and says so where it gives neither", () => {
    expect(identityInWords(identity("github", null, "mokafor"))).toBe("mokafor on GitHub")
    expect(identityInWords(identity("github", null, null))).toBe("someone with no name on GitHub")
  })

  it("names a source the window has no word for as the core does", () => {
    expect(identityInWords(identity("gdrive", "Inez Calder", "inez"))).toBe("Inez Calder on gdrive")
  })
})

describe("a person, in words", () => {
  it("is what they are called, then each source that knows them once, in the order of their identities", () => {
    const ines = person("Ines Calder", [
      identity("linear", "Ines Calder", "ines"),
      identity("gdrive", "Ines Calder", null),
      identity("linear", "Ines C.", "icalder")
    ])

    expect(personInWords(ines)).toBe("Ines Calder (Linear, gdrive)")
    // The other way round, so that no order of the names, by the window's words or by the core's, gives both.
    const inez = person("Inez Calder", [identity("gdrive", "Inez Calder", "inez"), identity("linear", "Inez Calder", "inez")])
    expect(personInWords(inez)).toBe("Inez Calder (gdrive, Linear)")
  })

  it("says that no source has named a person who is called nothing", () => {
    expect(personInWords(person(null, [identity("github", null, null)]))).toBe("Someone no source has named (GitHub)")
  })
})

describe("what the section says of a merge or an undo the core refused", () => {
  // The core answers so for a person or a merge the list showed and is no longer there as it was.
  it.each(["not_found", "conflict"] as const)("is that the list was out of date and has been read again, for %s", (code) => {
    expect(changeFailureInWords({ code })).toBe(OUT_OF_DATE)
  })

  it.each(ERROR_CODES.filter((code) => code !== "not_found" && code !== "conflict"))("is what any section says of %s", (code) => {
    expect(changeFailureInWords({ code })).toBe(failureInWords({ code }))
    expect(changeFailureInWords({ code })).not.toBe(OUT_OF_DATE)
  })

  it("is what any section says of the core away", () => {
    expect(changeFailureInWords({ code: "unavailable" })).toBe("Kuroko's core is not running right now. Try again in a moment.")
  })
})

// scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
describe("every one of the section's texts", () => {
  it("is in the list the interface keeps for translation", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]
    const told = [
      "People",
      "Suggested",
      "No suggestions.",
      "Same person",
      "Joined by you",
      "You have joined nobody.",
      "Undo",
      "{identity} is {person}",
      "someone no source has named",
      "{name} on {source}",
      "someone with no name",
      "{name} ({sources})",
      "Someone no source has named",
      OUT_OF_DATE
    ]

    expect(listed).toEqual(expect.arrayContaining(told))
  })
})
