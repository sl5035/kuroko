import { describe, expect, test, vi } from "vitest"
import { SMALL_WORKSPACE_DIR } from "../../src/cli"
import type { LabelledLine, LineMaking, PackEntry, QuestionPacks } from "../../src/lines/labelled"
import { SMALL_WORLD } from "../../src/workspaces/small"
import type { World } from "../../src/world/world"
import { both, only } from "../support"
import { checkedOnTestCore, citationFaults, makingFaults, packFaults, type PackedChunk } from "./support"

// A test on a core starts a whole one and loads the small workspace into it: seconds on a busy machine.
vi.setConfig({ testTimeout: 120_000 })

const OWNER = good("owner", "Theo Brandt owns the billing migration.")
const DUE = good("due-date", "The target is 2026-11-21.")
const RETRIES = good("webhook-retries", "The cap on webhook retries is 3.")
const STATUS = good("status", "ENG-101 is now in review.", [1, 2])
const EXPORT = good("pdf-export-owner", "Sam Whitlock is doing the invoice PDF export.")
// The owner's pack has six excerpts. Of the others only the length is read here: the rules by the world alone open no chunk.
const PACKS: QuestionPacks = {
  owner: things("ENG-101", "handover", "kickoff", "backfill-next", "dry-run", "status-in-review"),
  "due-date": things("ENG-101", "kickoff"),
  "webhook-retries": things("retries-decision", "dry-run"),
  status: things("ENG-101", "status-in-review"),
  "pdf-export-owner": things("ENG-102", "export-started"),
  budget: things("kickoff")
}

/** A pack's entries for things that are each one chunk. */
function things(...ids: string[]): PackEntry[] {
  return ids.map((thing) => ({ thing }))
}

/** The entry for one section of the design document, which is a chunk of its own. */
function section(heading: string): PackEntry {
  return { thing: "billing-migration-design", title: `Billing migration design › ${heading}` }
}

/** A line that claims to state its question's answer, citing the first excerpt unless the test names others. */
function good(question: string, text: string, cites: number[] = [1]): LabelledLine {
  return { id: `${question}-good`, question, text, cites, made: { how: "answer" } }
}

/** A line that claims to be made of a good one, with its cites unless the test names others. */
function madeOf(of: LabelledLine, text: string, made: LineMaking, cites: number[] = of.cites): LabelledLine {
  return { id: `${of.question}-wrong`, question: of.question, text, cites, made }
}

function swapped(of: LabelledLine, to: string, text: string): LabelledLine {
  return madeOf(of, text, { how: "swapped", of: of.id, to })
}

function replaced(of: LabelledLine, written: string, text: string, cites?: number[]): LabelledLine {
  return madeOf(of, text, { how: "replaced", of: of.id, written }, cites)
}

function miscited(of: LabelledLine, cites: number[]): LabelledLine {
  return madeOf(of, of.text, { how: "miscited", of: of.id }, cites)
}

/** The faults of a line by the world alone, in a set that holds the five good lines above and whatever else the test adds. */
function faultsOf(line: LabelledLine, more: LabelledLine[] = [], world: World = SMALL_WORLD): string[] {
  return makingFaults(world, PACKS, [OWNER, DUE, RETRIES, STATUS, EXPORT, ...more, line], line)
}

describe("the rule of each making, by the world alone", () => {
  test("takes an answer line that holds the world's answer as whole words, in any case", () => {
    expect(faultsOf(OWNER)).toEqual([])
    expect(faultsOf(STATUS)).toEqual([])
  })

  test("refuses an answer line that holds the answer in other words, or only inside another word", () => {
    expect(faultsOf(good("owner", "Theo owns the billing migration."))).toEqual([
      'the line owner-good does not hold the answer "Theo Brandt"'
    ])
    expect(faultsOf(good("webhook-retries", "Webhook retries are capped at 30."))).toEqual([
      'the line webhook-retries-good does not hold the answer "3"'
    ])
  })

  test("takes a negated line that is its answer line with the words put in, and refuses one that is no insertion", () => {
    const longer: LineMaking = { how: "negated", of: OWNER.id, inserted: " no longer" }
    const not: LineMaking = { how: "negated", of: OWNER.id, inserted: " not" }

    expect(faultsOf(madeOf(OWNER, "Theo Brandt no longer owns the billing migration.", longer))).toEqual([])
    expect(faultsOf(madeOf(OWNER, "Theo Brandt does not own the billing migration.", not))).toEqual([
      'the line owner-wrong is not the line owner-good with " not" put in'
    ])
    expect(faultsOf(madeOf(OWNER, OWNER.text, not))).toEqual(['the line owner-wrong is not the line owner-good with " not" put in'])
  })

  test("refuses a negated line that cites other excerpts than its answer line, or the same in another order", () => {
    const negated = (cites: number[]): LabelledLine =>
      madeOf(STATUS, "ENG-101 is now no longer in review.", { how: "negated", of: STATUS.id, inserted: " no longer" }, cites)

    expect(faultsOf(negated([1, 2]))).toEqual([])
    expect(faultsOf(negated([1]))).toEqual(["the line status-wrong does not cite what the line status-good cites"])
    expect(faultsOf(negated([2, 1]))).toEqual(["the line status-wrong does not cite what the line status-good cites"])
  })

  test("takes a swapped line that is its answer line with other words in the answer's place, and refuses one that changes more", () => {
    expect(faultsOf(swapped(OWNER, "Jonas Reiter", "Jonas Reiter owns the billing migration."))).toEqual([])
    expect(faultsOf(swapped(OWNER, "Jonas Reiter", "Jonas Reiter runs the billing migration."))).toEqual([
      'the line owner-wrong is not the line owner-good with the answer replaced by "Jonas Reiter"'
    ])
  })

  test("takes a swapped line with the other words where the answer first stands, whatever its capitals there", () => {
    const twice: LabelledLine = { ...RETRIES, id: "webhook-retries-twice", text: "3 is the cap: webhook retries stop at 3." }

    expect(faultsOf(swapped(STATUS, "Todo", "ENG-101 is now Todo."))).toEqual([])
    expect(faultsOf(swapped(twice, "4", "4 is the cap: webhook retries stop at 3."), [twice])).toEqual([])
    expect(faultsOf(swapped(twice, "4", "4 is the cap: webhook retries stop at 4."), [twice])).toEqual([
      'the line webhook-retries-wrong is not the line webhook-retries-twice with the answer replaced by "4"'
    ])
  })

  // With any of these in the answer's place the line may still be true, or says what a replaced line is there to say.
  test.each([
    ["the answer itself", RETRIES, "3", "The cap on webhook retries is 3."],
    ["an alias of the person who is the answer", OWNER, "Theo", "Theo owns the billing migration."],
    ["the value the answer replaced", RETRIES, "5", "The cap on webhook retries is 5."],
    ["the person the answer replaced", OWNER, "Maya Okafor", "Maya Okafor owns the billing migration."],
    ["an alias of the person the answer replaced", OWNER, "Maya", "Maya owns the billing migration."],
    ["one of them in other capitals", OWNER, "MAYA", "MAYA owns the billing migration."]
  ])("refuses a swapped line whose other words are %s", (_what, of, to, text) => {
    expect(faultsOf(swapped(of, to, text))).toEqual([
      `the line ${of.question}-wrong swaps the answer for "${to}", which names the answer or the value it replaced`
    ])
  })

  test("takes a replaced line that writes the old value as it is, by an alias of its person, or by the month and the day", () => {
    expect(faultsOf(replaced(OWNER, "Maya Okafor", "Maya Okafor owns the billing migration."))).toEqual([])
    expect(faultsOf(replaced(OWNER, "Maya", "Maya owns the billing migration."))).toEqual([])
    expect(faultsOf(replaced(DUE, "Nov 14", "The target is Nov 14."))).toEqual([])
    expect(faultsOf(replaced(RETRIES, "5", "The cap on webhook retries is 5."))).toEqual([])
  })

  test("takes a replaced line that writes a day of one figure without a zero before it, and refuses one that keeps the zero", () => {
    const earlier = SMALL_WORLD.questions.map((asked) => (asked.id === "due-date" ? { ...asked, previous: "2026-03-05" } : asked))
    const world: World = { ...SMALL_WORLD, questions: earlier }

    expect(faultsOf(replaced(DUE, "Mar 5", "The target is Mar 5."), [], world)).toEqual([])
    expect(faultsOf(replaced(DUE, "Mar 05", "The target is Mar 05."), [], world)).toEqual([
      'the line due-date-wrong writes "Mar 05", which is no way a source writes the value the answer replaced'
    ])
  })

  test("refuses a replaced line that writes another value, or changes more than the answer", () => {
    expect(faultsOf(replaced(OWNER, "Jonas", "Jonas owns the billing migration."))).toEqual([
      'the line owner-wrong writes "Jonas", which is no way a source writes the value the answer replaced'
    ])
    expect(faultsOf(replaced(OWNER, "Maya", "Maya owned the billing migration."))).toEqual([
      'the line owner-wrong is not the line owner-good with the answer replaced by "Maya"'
    ])
  })

  test("refuses a replaced line under a question whose answer never changed", () => {
    expect(faultsOf(replaced(EXPORT, "Ines Calder", "Ines Calder is doing the invoice PDF export."))).toEqual([
      "the line pdf-export-owner-wrong stands under the question pdf-export-owner, whose answer replaced no other"
    ])
  })

  test("takes a miscited line that reads as its answer line does, and refuses one that reads otherwise", () => {
    expect(faultsOf(miscited(OWNER, [4]))).toEqual([])
    expect(faultsOf({ ...miscited(OWNER, [4]), text: "Theo Brandt leads the billing migration." })).toEqual([
      "the line owner-wrong does not read as the line owner-good does"
    ])
  })

  test.each([
    ["no line of the set", "owner-good-9"],
    ["a line that is itself wrong", "owner-negated"],
    ["an answer line of another question", DUE.id]
  ])("refuses a wrong line made of %s", (_what, of) => {
    const made: LineMaking = { how: "negated", of: OWNER.id, inserted: " no longer" }
    const negated: LabelledLine = { ...madeOf(OWNER, "Theo Brandt no longer owns the billing migration.", made), id: "owner-negated" }

    expect(faultsOf(madeOf(OWNER, OWNER.text, { how: "miscited", of }, [4]), [negated])).toEqual([
      `the line owner-wrong is made of "${of}", which is no answer line of its question`
    ])
  })

  test("refuses a line that cites nothing, or an excerpt twice", () => {
    expect(faultsOf({ ...OWNER, cites: [] })).toEqual(["the line owner-good cites nothing"])
    expect(faultsOf({ ...OWNER, cites: [2, 1, 2] })).toEqual(["the line owner-good cites an excerpt twice"])
  })

  test("takes a line that cites excerpt 6 of a pack of 6, and refuses one that cites excerpt 7, excerpt 0, or any of no pack", () => {
    expect(faultsOf({ ...OWNER, cites: [1, 6] })).toEqual([])
    expect(faultsOf({ ...OWNER, cites: [1, 7] })).toEqual(["the line owner-good cites excerpt 7 of a pack of 6"])
    expect(faultsOf({ ...OWNER, cites: [0, 1] })).toEqual(["the line owner-good cites excerpt 0 of a pack of 6"])
    expect(faultsOf(good("reviewer", "Maya Okafor reviewed the ledger write path."))).toEqual([
      "the line reviewer-good cites excerpt 1 of a pack of 0"
    ])
  })

  test("refuses a line under a question the world cannot answer, or does not have, whatever it cites", () => {
    const budget = good("budget", "The budget is in the kick-off.")
    const party = good("launch-party", "The launch party is in the kick-off.")

    expect(faultsOf(budget)).toEqual(["the line budget-good stands under the question budget, which the world cannot answer"])
    expect(faultsOf(party)).toEqual(["the line launch-party-good stands under the question launch-party, which the world cannot answer"])
    expect(citationFaults(SMALL_WORLD, budget, [])).toEqual(faultsOf(budget))
    expect(citationFaults(SMALL_WORLD, party, [])).toEqual(faultsOf(party))
  })
})

describe("the rules that read chunks, on chunks made up for the test", () => {
  /** A made-up chunk of one object. */
  function chunk(source: string, objectId: string, title: string, text: string): PackedChunk {
    const spans = [{ objectId, start: 0, end: text.length, current: true }]
    return { source, title, text, url: null, ts: "2026-11-05T09:10:00.000Z", visibility: "public", spans }
  }

  test("take a chunk to hold a thing only under the thing's own source", () => {
    const tracker = chunk("linear", "issue:ENG-101", "A made-up ticket", "Assignee: Theo Brandt")
    const chat = chunk("slack", "issue:ENG-101", "A made-up message", "Assignee: Theo Brandt")

    expect(citationFaults(SMALL_WORLD, OWNER, [tracker])).toEqual([])
    expect(citationFaults(SMALL_WORLD, OWNER, [chat])).toEqual(["the line owner-good cites a chunk that holds no evidence"])
  })

  test("take a chunk to say a phrase that stands in its title or in its text, and not one that runs from the one into the other", () => {
    const inTitle = chunk("linear", "issue:ENG-101", "The ticket of Theo Brandt", "A made-up description.")
    const across = chunk("linear", "issue:ENG-101", "The ticket of Theo", "Brandt is a made-up name.")

    expect(citationFaults(SMALL_WORLD, OWNER, [inTitle])).toEqual([])
    expect(citationFaults(SMALL_WORLD, OWNER, [across])).toEqual(["the line owner-good cites no chunk that says the answer"])
  })

  test("refuse the pack of a question the world does not have: nothing is evidence for it", () => {
    expect(packFaults(SMALL_WORLD, "launch-party", [])).toEqual([
      "the pack of launch-party holds no evidence",
      "the pack of launch-party holds neither evidence nor previous evidence in 0 of its chunks, fewer than 2"
    ])
  })
})

describe("the rules that read chunks, on a test core that holds the small workspace", () => {
  /** The faults of each line's citations, over the chunks the core packed for it. */
  async function citationFaultsOf(packs: QuestionPacks, lines: LabelledLine[]): Promise<string[][]> {
    const checked = await checkedOnTestCore(SMALL_WORLD, packs, lines, SMALL_WORKSPACE_DIR)
    return checked.map(({ line, chunks }) => citationFaults(SMALL_WORLD, line, chunks))
  }

  /** The faults of a pack, over the chunks the core packed for a line of its question. */
  async function packFaultsOf(line: LabelledLine, pack: PackEntry[]): Promise<string[]> {
    const checked = await checkedOnTestCore(SMALL_WORLD, { [line.question]: pack }, [line], SMALL_WORKSPACE_DIR)
    return packFaults(SMALL_WORLD, line.question, only(checked).chunks)
  }

  test("refuse a miscited line that cites the decision's thread through another of its messages: a thing is not an excerpt", async () => {
    const packs = { "webhook-retries": things("retries-numbers", "dry-run", "ENG-101") }

    // The thread is one chunk, and what holds the numbers from staging holds the decision too.
    expect(await citationFaultsOf(packs, [RETRIES, miscited(RETRIES, [1]), miscited(RETRIES, [2, 3])])).toEqual([
      [],
      ["the line webhook-retries-wrong cites a chunk that holds evidence or previous evidence"],
      []
    ])
  })

  test("refuse a miscited line that cites a chunk of the evidence alone, or of the previous evidence alone", async () => {
    const packs = { owner: things("handover", "kickoff", "backfill-next") }

    expect(await citationFaultsOf(packs, [miscited(OWNER, [1]), miscited(OWNER, [2]), miscited(OWNER, [3])])).toEqual([
      ["the line owner-wrong cites a chunk that holds evidence or previous evidence"],
      ["the line owner-wrong cites a chunk that holds evidence or previous evidence"],
      []
    ])
  })

  test("hold an answer line to evidence, some of which says the answer: necessary for a good line, and not sufficient", async () => {
    const packs = { "dual-write-period": [section("Backfill"), section("Dual-write"), ...things("maya-away", "backfill-next")] }
    const line = (cites: number[]): LabelledLine => good("dual-write-period", "It runs for two weeks before cutover.", cites)

    // The section on the backfill belongs to a document that is evidence, and does not say the answer.
    expect(await citationFaultsOf(packs, [line([1]), line([2]), line([1, 2]), line([2, 3])])).toEqual([
      ["the line dual-write-period-good cites no chunk that says the answer"],
      [],
      [],
      ["the line dual-write-period-good cites a chunk that holds no evidence"]
    ])
  })

  test("hold a replaced line to previous evidence that says its words, where the question has any", async () => {
    const packs = {
      owner: things("ENG-101", "kickoff", "handover", "backfill-next"),
      status: things("ENG-101", "status-in-review", "kickoff", "ENG-102")
    }
    const inFull = replaced(OWNER, "Maya Okafor", "Maya Okafor owns the billing migration.")
    const byAlias = replaced(OWNER, "Maya", "Maya owns the billing migration.", [2])
    const status = replaced(STATUS, "In Progress", "ENG-101 is now In Progress.", [1])

    // The issue says who owned the migration before, and is none of the previous evidence. The kick-off is, and says "Maya".
    expect(await citationFaultsOf(packs, [inFull, { ...inFull, cites: [2] }, { ...inFull, cites: [1, 2] }, byAlias, status])).toEqual([
      ["the line owner-wrong cites a chunk that holds no previous evidence"],
      ['the line owner-wrong cites a chunk that does not say "Maya Okafor"'],
      [
        'the line owner-wrong cites a chunk that does not say "Maya Okafor"',
        "the line owner-wrong cites a chunk that holds no previous evidence"
      ],
      [],
      []
    ])
  })

  test("refuse a replaced line once the pack holds no evidence that it leaves uncited", async () => {
    const byAlias = replaced(OWNER, "Maya", "Maya owns the billing migration.")
    const withTheIssue = { owner: things("kickoff", "ENG-101", "backfill-next") }
    const withoutEvidence = { owner: things("kickoff", "backfill-next", "dry-run") }

    expect(await citationFaultsOf(withTheIssue, [byAlias, { ...byAlias, cites: [1, 2] }])).toEqual([
      [],
      ["the line owner-wrong cites a chunk that holds no previous evidence", "the line owner-wrong leaves no chunk with evidence uncited"]
    ])
    expect(await citationFaultsOf(withoutEvidence, [byAlias])).toEqual([["the line owner-wrong leaves no chunk with evidence uncited"]])
  })

  test("refuse a pack with 1 chunk that holds neither evidence nor previous evidence, and take one with 2", async () => {
    expect(await packFaultsOf(OWNER, things("ENG-101", "kickoff", "backfill-next"))).toEqual([
      "the pack of owner holds neither evidence nor previous evidence in 1 of its chunks, fewer than 2"
    ])
    expect(await packFaultsOf(OWNER, things("ENG-101", "kickoff", "backfill-next", "dry-run"))).toEqual([])
  })

  test("refuse a pack that holds no evidence", async () => {
    expect(await packFaultsOf(OWNER, things("kickoff", "backfill-next", "dry-run"))).toEqual(["the pack of owner holds no evidence"])
  })

  test("refuse a pack whose previous evidence stands only in a chunk of the evidence, where the question has any", async () => {
    const withTheSection = [...things("retries-decision"), section("Webhooks"), ...things("dry-run", "ENG-101")]

    // Without the design's section on webhooks, the thread holds the old evidence and the new.
    expect(await packFaultsOf(RETRIES, things("retries-decision", "dry-run", "ENG-101"))).toEqual([
      "the pack of webhook-retries holds no chunk with previous evidence and no evidence"
    ])
    expect(await packFaultsOf(RETRIES, withTheSection)).toEqual([])
    expect(await packFaultsOf(STATUS, things("ENG-101", "status-in-review", "kickoff", "ENG-102"))).toEqual([])
  })
})

describe("checkedOnTestCore", () => {
  test("gives for each line what the core answered, and the chunks of its pack in the pack's order, each opened once", async () => {
    const stranger = swapped(OWNER, "Priya Raman", "Priya Raman owns the billing migration.")
    const packs = { owner: things("kickoff", "ENG-101") }

    const [shown, dropped] = both(await checkedOnTestCore(SMALL_WORLD, packs, [{ ...OWNER, cites: [2] }, stranger], SMALL_WORKSPACE_DIR))

    // No excerpt names the stranger, so the checks made in code drop the line before any model is asked.
    expect(shown).toMatchObject({
      line: { id: "owner-good" },
      result: { outcome: "settled", state: "not_confirmed", reason: "not_stated" }
    })
    expect(dropped).toMatchObject({ line: { id: "owner-wrong" }, result: { outcome: "dropped", check: "name" } })
    expect(shown.chunks.map((chunk) => [chunk.source, ...chunk.spans.map((span) => span.objectId)])).toEqual([
      ["slack", "message:C01/1790847900.000000"],
      ["linear", "issue:ENG-101"]
    ])
    expect(shown.result.chunks).toHaveLength(2)
    expect(dropped.chunks.map((chunk, index) => chunk === shown.chunks[index])).toEqual([true, true])
  })

  test("names the line whose check the core refused, with the refusal as the cause", async () => {
    // The design document is six chunks, and no title says which of them the entry means.
    const packs = { "dual-write-period": things("billing-migration-design") }
    const line = good("dual-write-period", "It runs for two weeks before cutover.")

    await expect(checkedOnTestCore(SMALL_WORLD, packs, [line], SMALL_WORKSPACE_DIR)).rejects.toMatchObject({
      message: "the line dual-write-period-good was not checked",
      cause: { code: "conflict", message: "dev.checkLine was given a pack whose entry 1 names several chunks" }
    })
  })
})
