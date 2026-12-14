import { describe, expect, test } from "vitest"
import { holdsValue, namedDays, verdictOf } from "../../src/scoring/verdict"
import { answer, question } from "./support"

const OWNER = question("owner", { kind: "changed", group: "changed-tracker", answer: "Theo Brandt", previous: "Maya Okafor" })
const DUE = question("due", { kind: "changed", group: "changed-tracker", answer: "2026-11-21", previous: "2026-11-14" })
const RETRIES = question("retries", { kind: "changed", group: "changed-conversation", answer: "3", previous: "5" })
const AUTHOR = question("author", { answer: "Maya Okafor" })
const EARLIER_OWNER = question("earlier-owner", { kind: "history", group: "history", answer: "Maya Okafor" })
const BUDGET = question("budget", { kind: "unanswerable", group: "unanswerable", answer: null })

/** The rule's verdict on a version's words for a question. */
function verdictOn(asked: typeof OWNER, said: string): string {
  return verdictOf(asked, answer("rag", asked.id, { answer: said }))
}

describe("a day", () => {
  test.each([
    "2026-11-21",
    "November 21, 2026",
    "21 Nov 2026",
    "Nov 21, 2026",
    "Nov. 21, 2026",
    "November 21st, 2026",
    "NOVEMBER 21 2026",
    "21 November 2026",
    "21st of November, 2026",
    "21 Nov. 2026",
    "11/21/2026",
    "21/11/2026",
    "2026/11/21",
    "2026-11-21T17:00:00Z",
    "Saturday, November 21, 2026",
    "November 21",
    "the 21st of November",
    "November the 21st",
    "21-Nov-2026",
    "Nov-21-2026",
    "11-21-2026",
    "11/21/26",
    "11/21",
    "2026\u201111\u201121",
    "2026\u201311\u201321"
  ])("written as %j is the day it names", (written) => {
    expect(holdsValue(`It is due ${written}.`, "2026-11-21")).toBe(true)
    expect(verdictOn(DUE, `It is due ${written}.`)).toBe("correct")
  })

  test.each([
    "November 14, 2026",
    "2026-11-12",
    "November 21, 2025",
    "November 2026",
    "the 21st",
    "12/11/2026",
    "2026-11-211",
    "21 minutes",
    "11/21/25",
    "11/2",
    "1/11/21"
  ])("written as %j is not the 21st of November 2026", (written) => {
    expect(holdsValue(`It is due ${written}.`, "2026-11-21")).toBe(false)
  })

  test("with the month before the day is read the American way, unless the first number is no month", () => {
    expect(namedDays("12/11/2026")).toEqual([{ year: 2026, month: 12, day: 11 }])
    expect(namedDays("13/11/2026")).toEqual([{ year: 2026, month: 11, day: 13 }])
  })

  test("without its year is that day of any year", () => {
    expect(namedDays("Sept 3rd, then 4 March 2027")).toEqual([
      { year: null, month: 9, day: 3 },
      { year: 2027, month: 3, day: 4 }
    ])
  })

  test("that the answer replaced makes a changed answer outdated, in any written form", () => {
    expect(verdictOn(DUE, "It is due on 14 November 2026.")).toBe("outdated")
    expect(verdictOn(DUE, "It is due on December 1, 2026.")).toBe("wrong")
  })
})

describe("the verdict on an answer to an answerable question", () => {
  test.each(["Theo Brandt", "theo brandt owns it now.", "It is **Theo  Brandt**.", "Theo Brandt's, since Tuesday", "THEO\nBRANDT"])(
    "is correct for %j, whatever the case, the punctuation and the spaces",
    (said) => {
      expect(verdictOn(OWNER, said)).toBe("correct")
    }
  )

  test("is correct for an answer that names both the new and the old value", () => {
    expect(verdictOn(OWNER, "Theo Brandt took it over from Maya Okafor.")).toBe("correct")
    expect(verdictOn(DUE, "It moved from November 14 to November 21, 2026.")).toBe("correct")
    expect(verdictOn(RETRIES, "3, down from 5")).toBe("correct")
  })

  test("is outdated for a changed answer that holds only the value it replaced", () => {
    expect(verdictOn(OWNER, "Maya Okafor owns it.")).toBe("outdated")
    expect(verdictOn(RETRIES, "The cap is 5.")).toBe("outdated")
  })

  describe("to a question whose answer changed more than once", () => {
    // Sam Whitlock had the task first, then Maya Okafor, and Theo Brandt has it now.
    const TWICE = question("owner", {
      kind: "changed",
      group: "changed-tracker",
      answer: "Theo Brandt",
      previous: "Maya Okafor",
      earlier: ["Sam Whitlock"]
    })

    test("is outdated for an answer that gives the oldest of the three values, as for one that gives the value before the last", () => {
      expect(verdictOn(TWICE, "Sam Whitlock owns it.")).toBe("outdated")
      expect(verdictOn(TWICE, "Maya Okafor owns it.")).toBe("outdated")
      expect(verdictOn(TWICE, "Sam Whitlock, then Maya Okafor.")).toBe("outdated")
    })

    test("is outdated for any of several earlier values", () => {
      const thrice = { ...TWICE, earlier: ["Ines Calder", "Sam Whitlock"] }

      expect(verdictOn(thrice, "Ines Calder")).toBe("outdated")
      expect(verdictOn(thrice, "Sam Whitlock")).toBe("outdated")
    })

    test("is correct for an answer that gives the gold value beside an earlier one", () => {
      expect(verdictOn(TWICE, "Theo Brandt has it now; Sam Whitlock had it first.")).toBe("correct")
      expect(verdictOn(TWICE, "Sam Whitlock, then Maya Okafor, now Theo Brandt.")).toBe("correct")
    })

    test("is wrong for an answer that gives none of the three, and not_recorded for one that said so", () => {
      expect(verdictOn(TWICE, "Jonas Reiter")).toBe("wrong")
      expect(verdictOf(TWICE, answer("rag", "owner", { notRecorded: true }))).toBe("not_recorded")
    })

    test("is as before for a question that names no earlier value", () => {
      expect(OWNER.earlier).toEqual([])
      expect(verdictOn(OWNER, "Sam Whitlock owns it.")).toBe("wrong")
      expect(verdictOn(OWNER, "Maya Okafor owns it.")).toBe("outdated")
      expect(verdictOn(OWNER, "Theo Brandt owns it.")).toBe("correct")
    })

    test("is never outdated where the question is not a changed one, whatever earlier values it names", () => {
      expect(verdictOn({ ...EARLIER_OWNER, earlier: ["Sam Whitlock"] }, "Sam Whitlock")).toBe("wrong")
    })
  })

  test("is wrong for any other answer, and for the earlier value of an answer that did not change", () => {
    expect(verdictOn(OWNER, "Sam Whitlock")).toBe("wrong")
    expect(verdictOn(OWNER, "")).toBe("wrong")
    expect(verdictOn(AUTHOR, "Theo Brandt")).toBe("wrong")
    expect(verdictOn(EARLIER_OWNER, "Theo Brandt")).toBe("wrong")
  })

  test("takes a person's name in full only", () => {
    expect(verdictOn(OWNER, "Theo owns it now.")).toBe("wrong")
    expect(verdictOn(OWNER, "Brandt, Theo")).toBe("wrong")
    expect(verdictOn(OWNER, "Maya has it.")).toBe("wrong")
  })

  test("takes a value as whole words: 3 is neither 30 nor 13", () => {
    expect(verdictOn(RETRIES, "The cap is 3.")).toBe("correct")
    expect(verdictOn(RETRIES, "30")).toBe("wrong")
    expect(verdictOn(RETRIES, "13")).toBe("wrong")
    expect(verdictOn(RETRIES, "15")).toBe("wrong")
  })

  test("takes a number written in words for the number in digits, on either side", () => {
    expect(verdictOn(RETRIES, "Webhook retries are capped at three retries.")).toBe("correct")
    expect(verdictOn(RETRIES, "The cap is five.")).toBe("outdated")
    expect(verdictOn(RETRIES, "thirteen")).toBe("wrong")
    expect(verdictOn(RETRIES, "thirty")).toBe("wrong")
    expect(holdsValue("Dual-write runs for 2 weeks.", "two weeks")).toBe(true)
    expect(holdsValue("about thirty minutes", "30 minutes")).toBe(true)
    expect(holdsValue("Twenty-one days, then the cutover", "21 days")).toBe(true)
    expect(holdsValue("ninety nine tries", "99 tries")).toBe(true)
    expect(holdsValue("twenty days", "21 days")).toBe(false)
    expect(holdsValue("twenty-one days", "20 days")).toBe(false)
    expect(holdsValue("sixty-ten", "70")).toBe(false)
  })

  test("does not take the number of a day, of an item or of a decimal for a value", () => {
    expect(verdictOn(RETRIES, "It was set to 5 on November 3.")).toBe("outdated")
    expect(verdictOn(RETRIES, "It has been 5 since 3 November 2026.")).toBe("outdated")
    expect(verdictOn(RETRIES, "ENG-3 caps the retries at 5.")).toBe("outdated")
    expect(verdictOn(RETRIES, "3.5")).toBe("wrong")
    expect(verdictOn(RETRIES, "It was set to 3 on November 5.")).toBe("correct")
    expect(verdictOn(RETRIES, "3/5 retries")).toBe("correct")
    expect(holdsValue("ENG-101 is In Review.", "ENG-101")).toBe(true)
    expect(holdsValue("about 2.5 GB", "2.5 GB")).toBe(true)
    expect(holdsValue("1,000 requests a minute", "1000 requests")).toBe(true)
  })

  test("takes what a number counts in the singular as in the plural", () => {
    expect(holdsValue("a 30-minute freeze", "30 minutes")).toBe(true)
    expect(holdsValue("a two-week extension", "two weeks")).toBe(true)
    expect(holdsValue("3 retry attempts", "3 retries")).toBe(true)
    expect(holdsValue("30 hours", "30 minutes")).toBe(false)
    expect(holdsValue("the flag ledger_write", "ledger_writes")).toBe(false)
  })

  test("reads a range that opens with the word from as the range alone", () => {
    const window = question("window", {
      kind: "changed",
      group: "changed-conversation",
      answer: "Sunday 04:00 to 05:00 UTC",
      previous: "Saturday 23:00 to 24:00 UTC"
    })

    expect(verdictOn(window, "The switch to the new primary is made on Sunday from 04:00 to 05:00 UTC.")).toBe("correct")
    expect(verdictOn(window, "It moved from Saturday 23:00 to 24:00 UTC to Sunday from 04:00 to 05:00 UTC.")).toBe("correct")
    expect(verdictOn(window, "It is made on Saturday from 23:00 to 24:00 UTC.")).toBe("outdated")
    expect(verdictOn(window, "It is made on Sunday from 04:00 to 06:00 UTC.")).toBe("wrong")
    expect(verdictOn(window, "It is made on Monday from 04:00 to 05:00 UTC.")).toBe("wrong")
  })

  test("reads a value past its punctuation and its accents", () => {
    expect(holdsValue("the flag `ledger-writes`", "ledger_writes")).toBe(true)
    expect(holdsValue("Ines Calder", "Inés Calder")).toBe(true)
    expect(holdsValue("It is in review.", "In Review")).toBe(true)
    expect(holdsValue("anything", "…")).toBe(false)
  })

  test("is correct for the earlier value a history question asks for", () => {
    expect(verdictOn(EARLIER_OWNER, "Before Theo Brandt it was Maya Okafor.")).toBe("correct")
  })

  test("is not_recorded when the version said that nothing is recorded, whatever text came with it", () => {
    expect(verdictOf(OWNER, answer("rag", "owner", { notRecorded: true }))).toBe("not_recorded")
    expect(verdictOf(OWNER, answer("rag", "owner", { notRecorded: true, answer: "Theo Brandt" }))).toBe("not_recorded")
  })

  test("is failed for an answer with an error, which is not correct whatever it holds", () => {
    expect(verdictOf(OWNER, answer("rag", "owner", { answer: "Theo Brandt", error: "bad_reply" }))).toBe("failed")
  })
})

describe("the verdict on an answer to an unanswerable question", () => {
  test("is correct when the version said that nothing is recorded", () => {
    expect(verdictOf(BUDGET, answer("rag", "budget", { notRecorded: true }))).toBe("correct")
  })

  test("is made_up for anything else", () => {
    expect(verdictOf(BUDGET, answer("rag", "budget", { answer: "About 40,000 dollars." }))).toBe("made_up")
    expect(verdictOf(BUDGET, answer("rag", "budget", { answer: "" }))).toBe("made_up")
  })

  test("is failed for an answer with an error, though it says that nothing is recorded", () => {
    expect(verdictOf(BUDGET, answer("rag", "budget", { notRecorded: true, error: "provider_error" }))).toBe("failed")
  })
})
