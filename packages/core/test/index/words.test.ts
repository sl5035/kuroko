import { describe, expect, test } from "vitest"
import { failedWords, numbersOf, valuesAppear } from "../../src/index/words"

describe("failedWords", () => {
  test("names the number check for a number that no source writes", () => {
    expect(failedWords("The cap is 4.", ["The cap is 3."])).toBe("number")
  })

  test("holds a name to one source: it fails when each source holds only a part of it, and passes when one holds it whole", () => {
    expect(failedWords("Theo Brandt owns it.", ["Theo", "Brandt owns it"])).toBe("name")
    expect(failedWords("Theo Brandt owns it.", ["Assignee: Theo Brandt"])).toBeUndefined()
  })

  test.each([
    ["capitals that a plural ends", "The PR is merged.", "Both PRs are merged"],
    ["capitals that a tense ends", "The build passed QA.", "The build was QAed"],
    ["a word after digits", "The cell reports to the ERP.", "Jobs go out over the Sync2ERP bridge"],
    ["a word of camel case", "The SDK ships next week.", "HaloSDK ships next week"]
  ])("finds a name that a source writes only inside a longer word, as %s", (_what, text, source) => {
    expect(failedWords(text, [source])).toBeUndefined()
  })

  test("fails a name that a source holds only as the start of a word, or in parts of words that stand apart", () => {
    expect(failedWords("Brand signed it.", ["Brandt signed it"])).toBe("name")
    expect(failedWords("We got the Halo Plugin Kit.", ["Got the Halo Dev Kit\n[file: PluginKit_r3.zip]"])).toBe("name")
  })

  test("holds a key to a source that writes it as a key: one that holds its letters and its number as two words holds no key", () => {
    expect(failedWords("ENG-101 is late.", ["title: ENG-101 Billing"])).toBeUndefined()
    expect(failedWords("ENG-101 is late.", ["ENG 101 is late"])).toBe("name")
  })

  test("names the number check for a text that fails both: the numbers are held before the names", () => {
    const sources = ["Theo moved it to 3."]

    expect(failedWords("Theo moved it to 9.", sources)).toBe("number")
    expect(failedWords("Priya moved it to 3.", sources)).toBe("name")
    expect(failedWords("Priya moved it to 9.", sources)).toBe("number")
  })

  test("passes a text that holds neither a number nor a name against no source at all", () => {
    expect(failedWords("It is late.", [])).toBeUndefined()
  })
})

describe("numbersOf", () => {
  test("gives a date in digits whole, and a number in words across its hyphen, in lower case with a space between its words", () => {
    expect(numbersOf("2026-10-10 and twenty-five")).toEqual(["2026-10-10", "twenty five"])
  })

  test("gives no number for a one that stands alone, and gives a one beside another number word as part of it", () => {
    expect(numbersOf("we keep one replica")).toEqual([])
    expect(numbersOf("one hundred")).toEqual(["one hundred"])
  })
})

describe("valuesAppear", () => {
  // An issue's line of fields and a line of its history, as its own text writes them.
  const SOURCES = ["Status: In Review · Assignee: Theo Brandt", "2026-12-01: assignee Maya Okafor → Theo Brandt"]

  test.each([
    ["a name in other letters than the sources write it in", ["theo brandt"]],
    ["a state written with a sign between its words", ["In-Review"]],
    ["one word of a longer name", ["Theo"]],
    ["a day as a source writes it", ["2026-12-01"]],
    ["two values, each said by a source of its own", ["In Review", "Maya Okafor"]]
  ])("finds %s", (_what, values) => {
    expect(valuesAppear(values, SOURCES)).toBe(true)
  })

  test.each([
    ["a login no source writes", ["tbrandt"]],
    ["a name of which a source holds only the beginning", ["Theodor"]],
    ["a word that a source holds only inside a longer one", ["Brand"]],
    ["the words of a name in another order", ["Brandt Theo"]],
    ["two words of a source with another between them", ["Maya Brandt"]],
    ["a sign with no letter or digit", ["—"]],
    ["a value no source says, beside one that a source does", ["Theo Brandt", "tbrandt"]]
  ])("does not find %s", (_what, values) => {
    expect(valuesAppear(values, SOURCES)).toBe(false)
  })

  test("finds a value with no letter or digit nowhere, not even in a source that is that very sign", () => {
    expect(valuesAppear(["—"], ["—"])).toBe(false)
  })

  test("holds a value to one source: it is not found when each source holds only a part of it, and is when one holds it whole", () => {
    expect(valuesAppear(["Theo Brandt"], ["Assignee: Theo", "Brandt"])).toBe(false)
    expect(valuesAppear(["Theo Brandt"], ["Assignee: Theo Brandt"])).toBe(true)
  })

  test("holds where there are no values at all, whatever the sources", () => {
    expect(valuesAppear([], SOURCES)).toBe(true)
    expect(valuesAppear([], [])).toBe(true)
  })
})
