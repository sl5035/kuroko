import { describe, expect, test } from "vitest"
import { CHECK_NAMES, failedCheck, restsOnSuperseded, type CheckName } from "../../src/answer/checks"
import { buildEvidencePack, type EvidencePack, type PackedRecord, type SupersededValue } from "../../src/answer/evidence"
import { createReplyReader, type ReplyLine } from "../../src/answer/parse"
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

// The last lines of a made-up meeting, as the model is sent them.
const CONVERSATION = [
  "The conversation so far:",
  "<conversation>",
  "Them: Ravi Menon jogged the arm through 4 points on Tuesday.",
  "You: What is n-point jogging?",
  "</conversation>"
].join("\n")

interface Sent {
  image?: boolean
  pack?: EvidencePack
  conversation?: string
}

/** The check a written line fails once the reply reader has read it; undefined for a line that may be handed on. */
function failed(written: string, { image = false, pack = PACK, conversation }: Sent = {}): CheckName | undefined {
  const [part, ...rest] = createReplyReader().feed(`${written}\n`)
  if (part?.type !== "line" || rest.length > 0) throw new Error("the reply reader does not read this as one line")
  return failedCheck(part.line, pack, image, conversation)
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
    ["cites an excerpt and a screen that no image showed", "The migration is in review [E1][S]"],
    ["cites a meeting that no conversation came from", "The migration is in review [M]"],
    ["cites general knowledge and a meeting that no conversation came from", "The migration is in review [G][M]"]
  ])("fail when the line %s", (_what, written) => {
    expect(failed(written)).toBe("citation")
  })

  test("pass when the line cites general knowledge, which goes with every question, or the meeting a conversation came from", () => {
    expect(failed("A migration moves data to a new home [G]")).toBeUndefined()
    expect(failed("Ravi Menon jogged the arm [M]", { conversation: CONVERSATION })).toBeUndefined()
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

describe("a line that cites general knowledge", () => {
  test("and nothing else passes with names and numbers no source holds", () => {
    expect(failed("Universal Robots arms are jogged through four points from different angles [G]")).toBeUndefined()
  })

  test("and an excerpt is held to that excerpt for every name and number", () => {
    expect(failed("The migration takes four points [G][E1]")).toBe("number")
    expect(failed("Universal Robots review the migration [G][E1]")).toBe("name")
    expect(failed("Theo Brandt owns a migration, which moves data to a new home [G][E1]")).toBeUndefined()
  })

  test("and the meeting is held to what was said for every name and number", () => {
    expect(failed("Jogging through 4 points finds the tool's tip [G][M]", { conversation: CONVERSATION })).toBeUndefined()
    expect(failed("Jogging through 6 points finds the tool's tip [G][M]", { conversation: CONVERSATION })).toBe("number")
  })

  test("and nothing else is still refused a link", () => {
    expect(failed("See https://robots.example.test for more [G]")).toBe("link")
  })
})

describe("a line that cites the meeting", () => {
  test("is held to what was said there for every name and number", () => {
    expect(failed("Ravi Menon jogged the arm through 4 points [M]", { conversation: CONVERSATION })).toBeUndefined()
    expect(failed("Ravi Menon jogged the arm through 5 points [M]", { conversation: CONVERSATION })).toBe("number")
    expect(failed("Priya Raman jogged the arm [M]", { conversation: CONVERSATION })).toBe("name")
  })

  test("and an excerpt is held to the two together", () => {
    expect(failed("Ravi Menon jogged the arm while Theo Brandt owns the migration [M][E1]", { conversation: CONVERSATION })).toBeUndefined()
    expect(failed("Ravi Menon jogged the arm while Priya Raman owns the migration [M][E1]", { conversation: CONVERSATION })).toBe("name")
  })

  test("is still refused a link", () => {
    expect(failed("Ravi Menon posted https://robots.example.test [M]", { conversation: CONVERSATION })).toBe("link")
  })
})

describe("an excerpt marked as stating a value a later change replaced", () => {
  // A made-up stretch of a channel, marked for the owner of a ticket that changed after it: its text holds neither the day nor the key.
  const MARK: SupersededValue = {
    field: "owner",
    item: "ENG-142",
    object: { accountId: "acct-work", source: "linear", objectId: "issue:ENG-142" },
    changedOn: "2026-12-01"
  }
  const markedPack = (text: string): EvidencePack =>
    buildEvidencePack(
      [chunkRow({ id: "keys", title: "#keys, 2026-11-25 09:00", text, ts: "2026-11-25T09:00:00.000Z" })],
      undefined,
      undefined,
      () => [MARK]
    )

  test("is no source of the day or the key its mark names: a line that holds the day fails on its number, and one that holds the key on its digits", () => {
    const pack = markedPack("Maya Okafor is rotating the signing keys.")

    expect(pack.text).toContain(" · superseded: owner of ENG-142 on 2026-12-01\n")
    expect(failed("Maya Okafor is rotating the signing keys since 2026-12-01. [E1]", { pack })).toBe("number")
    expect(failed("Maya Okafor is rotating the signing keys for ENG-142. [E1]", { pack })).toBe("number")
    expect(failed("Maya Okafor is rotating the signing keys. [E1]", { pack })).toBeUndefined()
  })

  test("is no source of the key its mark names where the key's digits stand in its text for something else: the line fails on the name", () => {
    const pack = markedPack("Maya Okafor is rotating 142 signing keys.")

    expect(failed("Maya Okafor is rotating 142 signing keys for ENG-142. [E1]", { pack })).toBe("name")
    expect(failed("Maya Okafor is rotating 142 signing keys. [E1]", { pack })).toBeUndefined()
  })
})

describe("restsOnSuperseded", () => {
  const OWNER_REPLACED: SupersededValue = {
    field: "owner",
    item: "ENG-142",
    object: { accountId: "acct-work", source: "linear", objectId: "issue:ENG-142" },
    changedOn: "2026-12-01"
  }
  // E1 and E2: two made-up stretches of a channel, each marked for the owner of a ticket that changed hands after them. E1 also
  // states a status that still holds, which its mark does not name.
  const ROTATING = chunkRow({
    id: "rotating",
    title: "#keys, 2026-11-25 09:00",
    text: "Maya Okafor is rotating the signing keys, tracked in ENG-142. The rotation is In Progress.",
    ts: "2026-11-25T09:00:00.000Z"
  })
  const FINISHING = chunkRow({
    id: "finishing",
    title: "#keys, 2026-11-26 09:00",
    text: "Maya Okafor will finish the rotation this week.",
    ts: "2026-11-26T09:00:00.000Z"
  })
  // E3: an unmarked chunk that says what E1 says of the owner. E4: one that names no one. E5: the ticket's record.
  const AUDIT = chunkRow({
    id: "audit",
    title: "#audit, 2026-11-28 09:00",
    text: "Maya Okafor is rotating the signing keys before the audit.",
    ts: "2026-11-28T09:00:00.000Z"
  })
  const EXPIRY = chunkRow({
    id: "expiry",
    title: "#audit, 2026-11-28 10:00",
    text: "The signing keys expire at the end of the quarter.",
    ts: "2026-11-28T10:00:00.000Z"
  })
  const RECORD: PackedRecord = {
    chunk: chunkRow({ id: "ticket", source: "linear", title: "ENG-142 Rotate the signing keys" }),
    lines: [
      { text: "owner: Maya Okafor, from when it was made until 2026-12-01", at: "2026-11-20", ownTime: true },
      { text: "owner: Theo Brandt, from 2026-12-01, holds today", at: "2026-12-01", ownTime: true }
    ]
  }
  const MARKED = buildEvidencePack(
    [ROTATING, FINISHING, AUDIT, EXPIRY],
    (key) => (key === "ENG-142" ? RECORD : undefined),
    undefined,
    (chunk) => (chunk.id === ROTATING.id || chunk.id === FINISHING.id ? [OWNER_REPLACED] : [])
  )

  /** A written line as the reply reader reads it. */
  function lineOf(written: string): ReplyLine {
    const [part, ...rest] = createReplyReader().feed(`${written}\n`)
    if (part?.type !== "line" || rest.length > 0) throw new Error("the reply reader does not read this as one line")
    return part.line
  }

  test("reads a mark where the pack's reader gave one: on the first two excerpts, and on no other nor on the record", () => {
    expect(MARKED.excerpts.map(({ n, chunk, superseded }) => [n, chunk.id, superseded !== undefined])).toEqual([
      [1, ROTATING.id, true],
      [2, FINISHING.id, true],
      [3, AUDIT.id, false],
      [4, EXPIRY.id, false],
      [5, RECORD.chunk.id, false]
    ])
  })

  test.each([
    ["cites one marked excerpt alone", "Maya Okafor is rotating the signing keys [E1]"],
    ["holds no name or number and cites one marked excerpt alone", "The signing keys are being rotated [E1]"],
    ["cites two marked excerpts and nothing else", "Maya Okafor is rotating the signing keys this week [E1][E2]"],
    [
      "cites a marked excerpt beside an unmarked one that lacks a name only the marked one holds",
      "Maya Okafor is rotating the signing keys [E1][E4]"
    ],
    [
      "holds a number only the marked excerpt's label holds, its date, beside an unmarked one",
      "Maya Okafor is rotating the signing keys since 2026-11-25 [E1][E3]"
    ],
    [
      "says only a status the marked excerpt states that still holds, citing it alone: it is marked, whatever its mark names",
      "The rotation is In Progress [E1]"
    ],
    ["cites a marked excerpt and the screen, which holds nothing code can read", "Maya Okafor is rotating the signing keys [E1][S]"],
    ["cites a marked excerpt and general knowledge, which is no source of the team's", "Maya Okafor is rotating the signing keys [E1][G]"]
  ])("is true for a line that %s", (_what, written) => {
    // Each passes the checks before it, which read every excerpt it cites: only this one sets the marked excerpts apart.
    expect(failedCheck(lineOf(written), MARKED, true)).toBeUndefined()
    expect(restsOnSuperseded(lineOf(written), MARKED)).toBe(true)
  })

  test.each([
    [
      "cites a marked excerpt beside an unmarked one that holds every name and number it holds",
      "Maya Okafor is rotating the signing keys [E1][E3]"
    ],
    [
      "cites a marked excerpt beside the record, which holds its names and numbers",
      "Theo Brandt is rotating the signing keys (since 2026-12-01; was Maya Okafor) [E1][E5]"
    ],
    ["holds no name or number and cites a marked and an unmarked excerpt", "The signing keys are being rotated [E1][E4]"],
    ["cites the screen alone", "The dialog says the keys are being rotated [S]"],
    ["cites no marked excerpt", "Maya Okafor is rotating the signing keys before the audit [E3]"]
  ])("is false for a line that %s", (_what, written) => {
    expect(restsOnSuperseded(lineOf(written), MARKED)).toBe(false)
  })

  test("is false for a line that cites a marked excerpt beside the meeting, where what was said holds its names and numbers", () => {
    const said = "<conversation>\nThem: Maya Okafor is rotating the signing keys.\n</conversation>"
    const line = lineOf("Maya Okafor is rotating the signing keys [E1][M]")

    expect(restsOnSuperseded(line, MARKED, said)).toBe(false)
    expect(restsOnSuperseded(line, MARKED)).toBe(true)
  })

  test.each<[string, string, number, string]>([
    [
      "the item's key, which only the record's label line names",
      "Theo Brandt owns ENG-142 (since 2026-12-01; was Maya Okafor) [E1][E5]",
      5,
      "ENG-142"
    ],
    [
      "a date only an unmarked chunk's label line holds",
      "Maya Okafor is rotating the signing keys before the audit on 2026-11-28 [E1][E3]",
      3,
      "2026-11-28"
    ]
  ])("is false for a line beside a marked excerpt that takes %s", (_what, written, n, word) => {
    const unmarked = MARKED.excerpts[n - 1]
    expect([unmarked?.superseded, unmarked?.label.includes(word), unmarked?.text.includes(word)]).toEqual([undefined, true, false])
    expect(restsOnSuperseded(lineOf(written), MARKED)).toBe(false)
  })
})
