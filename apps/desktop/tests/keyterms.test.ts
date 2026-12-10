import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { SETTINGS, WINDOW_SETTING_CHANGES_SCHEMA } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import {
  LONGEST_TERM,
  MOST_TERMS,
  MOST_WORDS,
  SHORTEST_TERM,
  switchChanges,
  termsAsText,
  termsProblemInWords,
  termsTyped
} from "../src/renderer/lib/keyterms"

const listOf = (count: number): string[] => Array.from({ length: count }, (_value, index) => `made-up term ${index}`)
const words = (count: number): string => Array.from({ length: count }, () => "wombat").join(" ")

describe("the limits of a list of terms", () => {
  // A window takes no schema from the protocol, so it has the numbers written out: this holds the two together.
  it.each(["stt.ownTerms", "stt.blockedTerms"] as const)("are those of the protocol's %s", (key) => {
    const takes = (terms: string[]): boolean => SETTINGS[key].schema.safeParse(terms).success

    expect([takes(listOf(MOST_TERMS)), takes(listOf(MOST_TERMS + 1))]).toEqual([true, false])
    expect([takes(["q".repeat(SHORTEST_TERM)]), takes(["q".repeat(SHORTEST_TERM - 1)])]).toEqual([true, false])
    expect([takes(["q".repeat(LONGEST_TERM)]), takes(["q".repeat(LONGEST_TERM + 1)])]).toEqual([true, false])
    expect([takes([words(MOST_WORDS)]), takes([words(MOST_WORDS + 1)])]).toEqual([true, false])
  })

  it("are met by whatever is typed and has no problem: the protocol takes it", () => {
    const typed = termsTyped("  Maya   Okafor \n\n\tledger-service\nENG\n")

    expect(typed).toEqual(["Maya Okafor", "ledger-service", "ENG"])
    expect(termsProblemInWords(typed)).toBeNull()
    expect(SETTINGS["stt.ownTerms"].schema.safeParse(typed).success).toBe(true)
  })
})

describe("why a list of terms cannot be saved", () => {
  it("is nothing for an empty list, a list of 100, a term of 2 or of 50 characters, and a term of six words", () => {
    for (const terms of [[], listOf(100), ["QA"], ["q".repeat(50)], [words(6)]]) expect(termsProblemInWords(terms)).toBeNull()
  })

  it("says how many terms too many there are, with thousands set apart", () => {
    expect(termsProblemInWords(listOf(101))).toBe("This list is 1 term too long to save: it holds 100 at the most. Take one out.")
    expect(termsProblemInWords(listOf(102))).toBe("This list is 2 terms too long to save: it holds 100 at the most. Shorten it.")
    expect(termsProblemInWords(listOf(125))).toBe("This list is 25 terms too long to save: it holds 100 at the most. Shorten it.")
    expect(termsProblemInWords(listOf(1_100))).toBe("This list is 1,000 terms too long to save: it holds 100 at the most. Shorten it.")
  })

  it("names the term that is too short, too long or of too many words, and not one before it that fits", () => {
    expect(termsProblemInWords(["Maya Okafor", "Q"])).toBe(
      "“Q” is too short to save: a term has at least 2 characters. Lengthen it or take it out."
    )
    expect(termsProblemInWords(["Maya Okafor", `Tallybrook${"k".repeat(41)}`])).toBe(
      "“Tallybrookkkkkkkkkkk…” is too long to save: a term has at most 50 characters. Shorten it."
    )
    expect(termsProblemInWords(["Maya Okafor", words(7)])).toBe(
      `“${words(7)}” has too many words to save: a term has at most six. Shorten it.`
    )
  })
})

describe("a list of terms as its field shows it", () => {
  it("is a term to a line, and reads back as the same list", () => {
    expect(termsAsText(["Maya Okafor", "ENG"])).toBe("Maya Okafor\nENG")
    expect(termsTyped(termsAsText(["Maya Okafor", "ENG"]))).toEqual(["Maya Okafor", "ENG"])
    expect(termsAsText([])).toBe("")
    expect(termsTyped(termsAsText([]))).toEqual([])
  })
})

describe("the terms typed into a field", () => {
  // A list is pasted as often as it is typed: from a page with a no-break space in a name, or from a table with a tab.
  it("leave out a line of spaces, and make one space of each run of white space in a term, a tab or a no-break space among it", () => {
    const typed = termsTyped("Maya\tOkafor\n   \nledger\u00a0 service \t api\n")

    expect(typed).toEqual(["Maya Okafor", "ledger service api"])
    expect(SETTINGS["stt.ownTerms"].schema.safeParse(typed).success).toBe(true)
  })

  it("keep a term typed on two lines twice, as the list is saved", () => {
    expect(termsTyped("Tallybrook\nTallybrook")).toEqual(["Tallybrook", "Tallybrook"])
  })
})

describe("what flipping the switch sends", () => {
  const unsaved = { own: ["Tallybrook"], blocked: ["Project Quoll"] }

  it("is the two lists with the switch when it goes on over lists that were typed and not saved, in one call", () => {
    const changes = switchChanges(true, unsaved)

    expect(changes).toEqual({ "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"], "stt.blockedTerms": ["Project Quoll"] })
    expect(WINDOW_SETTING_CHANGES_SCHEMA.safeParse(changes).success).toBe(true)
  })

  it("is the switch alone when nothing waits to be saved, and whenever it goes off", () => {
    expect(switchChanges(true, null)).toEqual({ "stt.keyterms": true })
    expect(switchChanges(false, null)).toEqual({ "stt.keyterms": false })
    expect(switchChanges(false, unsaved)).toEqual({ "stt.keyterms": false })
  })
})

describe("the words of the Key terms section", () => {
  // A deletion does not move back when a person was last named, so the people of an item deleted or hidden since are still sent.
  it("say that the people named in the last 30 days include those named in items deleted or hidden since", () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const listed = JSON.parse(fs.readFileSync(path.resolve(here, "../src/shared/i18n/locales/en.json"), "utf8")) as string[]

    expect(listed.filter((text) => text.includes("named in the last 30 days"))).toEqual([
      expect.stringContaining("the people your sources named in the last 30 days (also in items deleted or hidden since), ")
    ])
  })

  // The core sends the people invited to a matched meeting after the user's own terms and before anyone else, and only with its brief.
  it("say that the people invited to the meeting come after your own terms, while its brief is on", () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const listed = JSON.parse(fs.readFileSync(path.resolve(here, "../src/shared/i18n/locales/en.json"), "utf8")) as string[]

    expect(listed.filter((text) => text.includes("named in the last 30 days"))).toEqual([
      expect.stringContaining(
        "your own terms first, then the people invited to the meeting while its brief is on, then the people your sources named in the last 30 days"
      )
    ])
  })
})

describe("the page of the check of key terms", () => {
  // The page sends its reader to a section and a control by its name: each has to be a text the window writes.
  it("names the section and its controls as the window writes them", () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const page = fs.readFileSync(path.resolve(here, "../../../docs/checks/key-terms.md"), "utf8")
    const listed = JSON.parse(fs.readFileSync(path.resolve(here, "../src/shared/i18n/locales/en.json"), "utf8")) as string[]

    for (const section of ["Key terms", "Meetings", "Calendar"]) expect(page).toContain(`under ${section}`)
    for (const control of ["Send key terms", "Your own terms", "Brief"]) expect(page).toContain(control)
    expect(listed).toEqual(expect.arrayContaining(["Key terms", "Meetings", "Calendar", "Send key terms", "Your own terms", "Brief"]))
  })
})
