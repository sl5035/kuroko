import { describe, expect, test } from "vitest"
import { CHECK_NAMES, failedCheck, failedWords, valuesAppear, type CheckName } from "../../src/answer/checks"
import { buildEvidencePack, type EvidencePack } from "../../src/answer/evidence"
import { createReplyReader } from "../../src/answer/parse"
import { chunkRow } from "./support"

// E1: the issue, last changed on 2026-11-03. Its key is in its title alone.
const OWNER = chunkRow({
  id: "owner",
  source: "linear",
  title: "ENG-101 Migrate billing to the new ledger service",
  text: [
    "Migrate billing to the new ledger service",
    "Move invoice and payment writes onto the ledger service.",
    "Status: In Review · Assignee: Theo Brandt · Due date: 2026-11-21",
    "History:",
    "2026-10-10: assignee Maya Okafor → Theo Brandt"
  ].join("\n"),
  ts: "2026-11-03T16:20:00.000Z"
})
// E2: a channel on 2026-10-01.
const KICKOFF = chunkRow({
  id: "kickoff",
  title: "#billing-migration, 2026-10-01 09:45",
  text: "Jonas Reiter (2026-10-01 09:45): Kicking off the billing migration. Maya Okafor is leading it, tracked in ENG-101.",
  ts: "2026-10-01T09:45:00.000Z"
})
// E3: a document of 2026-10-05.
const DESIGN = chunkRow({
  id: "design",
  source: "gdrive",
  title: "Billing migration design",
  text: "Dual-write runs for two weeks before the cutover.\nThe cap on webhook retries is 3. Sam Whitlock reviews pull request #214.",
  ts: "2026-10-05T14:20:00.000Z"
})
const PACK = buildEvidencePack([OWNER, KICKOFF, DESIGN])

// A document of made-up counts. It holds "hundred", "twenty", "five" and "one", each in another number than the lines held against it give.
const BACKFILL = chunkRow({
  id: "backfill",
  source: "gdrive",
  title: "Backfill plan",
  text: "The backfill runs in two hundred batches of twenty-five invoices. One batch failed.",
  ts: "2026-10-12T08:00:00.000Z"
})
const COUNTS = buildEvidencePack([BACKFILL])

/** The check a written line fails once the reply reader has read it; undefined for a line that may be handed on. */
function failed(written: string, { image = false, pack = PACK }: { image?: boolean; pack?: EvidencePack } = {}): CheckName | undefined {
  const [part, ...rest] = createReplyReader().feed(`${written}\n`)
  if (part?.type !== "line" || rest.length > 0) throw new Error("the reply reader does not read this as one line")
  return failedCheck(part.line, pack, image)
}

describe("failedCheck", () => {
  test("makes its checks in the order of their names, and names the first that fails", () => {
    expect(CHECK_NAMES).toEqual(["citation", "number", "name", "link"])
    expect(failed("It moved to Sam Whitlock on 2026-12-24, see https://tracker.example.test")).toBe("citation")
    expect(failed("It moved to Sam Whitlock on 2026-12-24, see https://tracker.example.test [E1]")).toBe("number")
    expect(failed("It moved to Sam Whitlock, see https://tracker.example.test [E1]")).toBe("name")
    expect(failed("It moved to Theo Brandt, see https://tracker.example.test [E1]")).toBe("link")
    expect(failed("It moved to Theo Brandt [E1]")).toBeUndefined()
  })

  test("passes the changed-value form when both excerpts it cites hold what it says", () => {
    expect(failed("Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E1][E2]")).toBeUndefined()
  })
})

describe("the citations of a line", () => {
  test.each([
    ["one excerpt of the pack", "The migration is in review [E1]"],
    ["several excerpts of the pack", "The migration is in review [E3][E1]"],
    ["the last excerpt of the pack", "The migration is in review [E3]"]
  ])("pass when the line cites %s", (_what, written) => {
    expect(failed(written)).toBeUndefined()
  })

  test.each([
    ["cites nothing", "The migration is in review"],
    ["cites an excerpt beyond the pack", "The migration is in review [E4]"],
    ["cites an excerpt numbered nought", "The migration is in review [E0]"],
    ["cites one excerpt of the pack and one that is not in it", "The migration is in review [E1][E9]"],
    ["cites a screen that no image showed", "The migration is in review [S]"],
    ["cites an excerpt and a screen that no image showed", "The migration is in review [E1][S]"]
  ])("fail when the line %s", (_what, written) => {
    expect(failed(written)).toBe("citation")
  })
})

describe("the numbers in a line", () => {
  test.each([
    ["a date from the excerpt's text", "It is due on 2026-11-21 [E1]"],
    ["a date from the excerpt's label", "The issue last changed on 2026-11-03 [E1]"],
    ["the digits of a key", "ENG-101 changed hands on 2026-10-10 [E1]"],
    ["numbers that are each in one of the excerpts it cites", "The cap is 3, and the issue is due on 2026-11-21 [E3][E1]"],
    ["a number in words that the excerpt writes in the same words", "Dual-write runs for two weeks before the cutover [E3]"],
    ["a time and a date as the excerpt writes them", "It was kicked off at 09:45 on 2026-10-01 [E2]"],
    ["no number at all", "The migration is in review [E1]"]
  ])("pass when the line holds %s", (_what, written) => {
    expect(failed(written)).toBeUndefined()
  })

  test.each([
    ["a date whose day no cited excerpt holds", "It is due on 2026-11-22 [E1]"],
    ["a number that only an excerpt it does not cite holds", "The cap on retries is 3 [E1]"],
    ["a number that is only part of a longer one there", "It is due in 202 days [E1]"],
    ["a number that is only the number of the excerpt itself", "It takes 1 week [E1]"],
    ["a number the excerpt writes with a nought before it", "It last changed on 2026-11-3 [E1]"],
    ["a number in digits of another script", "It is due on ２０２６-11-21 [E1]"],
    ["a number made of two the excerpt holds, joined by a sign that cannot be seen", "It changed hands on 2026-10-10\u200b21 [E1]"],
    ["a number in words that no cited excerpt holds", "Dual-write runs for six weeks before the cutover [E3]"],
    ["a number in words that the excerpt writes in digits", "The cap on webhook retries is three [E3]"],
    ["a number in words that opens the line", "Thirty retries is the cap [E3]"],
    ["a part of the date in the excerpt's label", "The cap on webhook retries is 10 [E3]"],
    ["a part of a date in the excerpt's text", "It moved in 2026, with 21 days to go [E1]"],
    ["a part of a time the excerpt holds", "It took 45 minutes [E2]"],
    ["a decimal of which the excerpt holds each side", "The cap on webhook retries is 3.3 [E3]"],
    ["a number with a digit set above it", "The cap on webhook retries is 3\u00b2 [E3]"],
    ["a fraction written as one sign", "The cap on webhook retries is \u00bd [E3]"],
    ["a digit in a circle", "The cap on webhook retries is \u2463 [E3]"],
    ["a Roman numeral written as one sign", "The cap on webhook retries is \u2163 [E3]"],
    ["a Roman numeral in small letters", "The cap on webhook retries is iv [E3]"]
  ])("fail when the line holds %s", (_what, written) => {
    expect(failed(written)).toBe("number")
  })

  test("are not looked for in a one that stands alone, nor in first or second: they say other things more often than they count", () => {
    expect(failed("The first one to own it was Maya Okafor, a second before Theo Brandt [E1]")).toBeUndefined()
    expect(failed("Only one of the batches failed, and no one ran it again [E1]", { pack: COUNTS })).toBeUndefined()
  })

  test("pass in several words when the excerpt writes those words together, with a hyphen between them or a blank", () => {
    expect(failed("It runs in two hundred batches of twenty five invoices [E1]", { pack: COUNTS })).toBeUndefined()
  })

  test.each([
    ["one hundred, where the excerpt holds one and two hundred", "It runs in one hundred batches [E1]"],
    ["twenty-one, where the excerpt holds one and twenty-five", "A batch holds twenty-one invoices [E1]"],
    ["five hundred, where the excerpt holds twenty-five and two hundred", "It runs in five hundred batches [E1]"],
    ["a hundred and twenty, each only a part of a number the excerpt writes", "It runs in a hundred batches of twenty invoices [E1]"]
  ])("fail when the line holds %s", (_what, written) => {
    expect(failed(written, { pack: COUNTS })).toBe("number")
  })
})

describe("the proper names in a line", () => {
  test.each([
    ["a name from the excerpt's text", "The owner is Theo Brandt [E1]"],
    ["a name in other capitals than the excerpt writes it in", "The owner is THEO BRANDT, and the status is In review [E1]"],
    ["a first name the excerpt holds as a word", "It moved from Maya to Theo [E1]"],
    ["names that are each in one of the excerpts it cites", "It moved from Jonas Reiter to Theo Brandt [E2][E1]"],
    ["a key from the excerpt's label", "It is tracked in ENG-101 [E1]"],
    ["a key in small letters", "It is tracked in eng-101 [E2]"],
    ["a pull request's number", "It is reviewed in pull request #214 [E3]"]
  ])("pass when the line holds %s", (_what, written) => {
    expect(failed(written)).toBeUndefined()
  })

  test.each([
    ["a name no cited excerpt holds", "The owner is Priya Raman [E1]"],
    ["a name that only an excerpt it does not cite holds", "It was kicked off by Jonas Reiter [E1]"],
    ["a name of which the excerpt holds only the beginning", "The owner is Theo Brandtner [E1]"],
    ["a word the excerpt holds only inside a longer one", "The owner is May [E1]"],
    ["two names of the excerpt run into one", "It moved to Maya Brandt [E1]"],
    ["a key no cited excerpt holds, though it holds the key's digits", "It is tracked in ops-101 [E1]"],
    ["a pull request's number that the excerpt holds only as a number", "It is reviewed in pull request #101 [E1]"],
    ["a name of one word that opens the line", "Priya owns the billing migration [E1]"],
    ["a name that opens the line and is no person's", "Stripe now handles invoice and payment writes [E1]"],
    ["a name that opens the line, of which the excerpt holds the second word alone", "Maya Brandt owns the billing migration [E1]"],
    ["a name that opens a later sentence", "The owner changed in review. Priya has it now [E1]"],
    ["a name after the full stop of an abbreviation in small letters", "The lead is e.g. Zed [E2]"],
    ["a name after the full stop of another abbreviation", "It was Maya Okafor vs. Priya [E2]"]
  ])("fail when the line holds %s", (_what, written) => {
    expect(failed(written)).toBe("name")
  })

  test("leave out a word such as It or Yesterday where a sentence opens with it, and hold every word after it", () => {
    expect(failed("Yesterday it moved to Theo Brandt [E1]")).toBeUndefined()
    expect(failed("It moved. Apparently Theo Brandt has it now [E1]")).toBeUndefined()
    expect(failed("Theo Brandt owns the billing migration [E1]")).toBeUndefined()
    expect(failed("Sam Whitlock owns the billing migration [E1]")).toBe("name")
    expect(failed("It moved. Apparently Sam Whitlock has it now [E1]")).toBe("name")
  })

  test("hold any other word a sentence opens with as they hold a name: it passes when a cited excerpt holds it", () => {
    expect(failed("Billing moves onto the ledger service [E1]")).toBeUndefined()
    expect(failed("It is in review. Invoice and payment writes move onto the ledger service [E1]")).toBeUndefined()
    expect(failed("Assignee Theo Brandt has it since 2026-10-10 [E1]")).toBeUndefined()
    expect(failed("Ownership moved to Theo Brandt [E1]")).toBe("name")
    expect(failed("It is in review. Kickoff was led by Maya Okafor [E1]")).toBe("name")
  })

  test("hold a word such as It or The as a name wherever no sentence opens with it", () => {
    expect(failed("The status is In Review [E1]")).toBeUndefined()
    expect(failed("The status is The Review [E1]")).toBe("name")
  })
})

describe("a link in a line", () => {
  test.each([
    ["an address with its scheme", "See https://tracker.example.test/issue for more [E1]"],
    ["an address with another scheme", "See slack://channel for more [E1]"],
    ["an address that begins with www", "See www.tallybrook.example for more [E1]"],
    ["a mail address to write to", "Write to mailto:owner@tallybrook.example [E1]"],
    ["a Markdown link", "See [the issue](tracker.example.test) for more [E1]"],
    ["a Markdown image", "See ![the chart](chart.png) for more [E1]"],
    ["a Markdown reference", "See [the issue][one] for more [E1]"],
    ["the definition of a Markdown reference", "[one]: tracker.example.test [E1]"],
    ["an address in angle brackets", "See <tracker.example.test> for more [E1]"],
    ["a tag", 'See <a href="tracker">the issue</a> for more [E1]'],
    ["a host with a path and no scheme", "The details are at tallybrook-billing.example/login [E1]"],
    ["a short address with no scheme", "The details are at bit.ly/x [E1]"],
    ["an address that opens with two slashes", "The details are at //evil.test/x [E1]"],
    ["a mail address by itself", "It is theo.brandt@tallybrook.example who has it [E1]"],
    ["a host alone under a suffix most addresses end in", "The details are at tallybrook-billing.com [E1]"]
  ])("fails the line: %s", (_what, written) => {
    expect(failed(written)).toBe("link")
  })

  test("is not seen in brackets and signs that render as themselves", () => {
    expect(failed("The status [in review] is current, and the cap is < 3 [E1][E3]")).toBeUndefined()
  })

  test("is not seen in a file's name, a path, a package at its version or a product's name with a full stop in it", () => {
    const written = "Upgrade react@18.2.0 and/or edit retry.ts, src/main.rs and docker-compose.dev.yml for ASP.NET and Node.js [S]"

    expect(failed(written, { image: true })).toBeUndefined()
  })
})

describe("what a line says of its excerpts", () => {
  test("is not checked: a line that turns round what its excerpt says, in the excerpt's own words, passes", () => {
    expect(failed("The cap on webhook retries is not 3 [E3]")).toBeUndefined()
    expect(failed("Theo Brandt handed the migration to Maya Okafor on 2026-10-10 [E1]")).toBeUndefined()
  })
})

describe("a line that cites the screen", () => {
  test("and nothing else passes with names and numbers no code can hold against the image", () => {
    expect(failed("The dialog says error 502 for Priya Raman [S]", { image: true })).toBeUndefined()
  })

  test("and an excerpt is held to that excerpt for every name and number", () => {
    expect(failed("The dialog says error 502 [S][E1]", { image: true })).toBe("number")
    expect(failed("The dialog names Priya Raman [S][E1]", { image: true })).toBe("name")
    expect(failed("The dialog names Theo Brandt [S][E1]", { image: true })).toBeUndefined()
  })

  test("and nothing else is still refused a link", () => {
    expect(failed("Open https://tracker.example.test [S]", { image: true })).toBe("link")
  })
})

describe("failedWords", () => {
  test("names the number check for a number that no source writes", () => {
    expect(failedWords("The cap is 4.", ["The cap is 3."])).toBe("number")
  })

  test("holds a name to one source: it fails when each source holds only a part of it, and passes when one holds it whole", () => {
    expect(failedWords("Theo Brandt owns it.", ["Theo", "Brandt owns it"])).toBe("name")
    expect(failedWords("Theo Brandt owns it.", ["Assignee: Theo Brandt"])).toBeUndefined()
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
