import { describe, expect, test } from "vitest"
import { chooseKeyterms, KEYTERM_LIMITS } from "../../src/live/keyterms"

/** So many made-up terms, each of two words: the word given and its number. */
const numbered = (count: number, word = "term"): string[] => Array.from({ length: count }, (_value, index) => `${word} ${index}`)

/** Chooses from groups that are lists already, up to `limit` and without what is blocked. */
const choose = (groups: string[][], limit = 50, blocked: string[] = []): string[] =>
  chooseKeyterms(
    groups.map((group) => () => group),
    { limit, blocked }
  )

describe("the most key terms a stream is sent", () => {
  test("is 50 at Deepgram and 100 at AssemblyAI", () => {
    expect(KEYTERM_LIMITS).toEqual({ assemblyai: 100, deepgram: 50 })
  })
})

describe("choosing key terms", () => {
  test("takes the groups in their order, and each group's terms in theirs", () => {
    expect(choose([["Tallybrook"], ["Maya Okafor", "Theo Brandt"], [], ["ENG"]])).toEqual([
      "Tallybrook",
      "Maya Okafor",
      "Theo Brandt",
      "ENG"
    ])
  })

  test("stops at the limit: the fiftieth term is taken and the fifty-first is not", () => {
    const chosen = choose([numbered(30, "own"), numbered(30, "person")])

    expect(chosen).toHaveLength(50)
    expect([chosen[49], chosen.includes("person 20")]).toEqual(["person 19", false])
    expect(choose([numbered(101)], 100)).toEqual(numbered(100))
    expect(choose([numbered(3)], 0)).toEqual([])
  })

  test("does not ask a group for its terms once the list is full", () => {
    const asked: string[] = []
    const group = (name: string, terms: string[]) => () => {
      asked.push(name)
      return terms
    }
    chooseKeyterms([group("own", numbered(2)), group("people", numbered(2, "person")), group("projects", ["Billing migration"])], {
      limit: 3,
      blocked: []
    })

    expect(asked).toEqual(["own", "people"])
  })

  test("leaves out a term of 1 character or of 51, and takes one of 2 and one of 50", () => {
    expect(choose([["Q", "QA", "q".repeat(50), "q".repeat(51)]])).toEqual(["QA", "q".repeat(50)])
  })

  test("leaves out a term of seven words, and takes one of six", () => {
    expect(choose([["a b c d e f g", "a b c d e f"]])).toEqual(["a b c d e f"])
  })

  test("trims a term and makes one space of each run of white space in it before it measures it", () => {
    const candidates = ["  Maya\t Okafor \n", ` ${"q".repeat(50)} `, "   ", "Tallybrook  ledger  cutover  review  notes  draft"]

    expect(choose([candidates])).toEqual(["Maya Okafor", "q".repeat(50), "Tallybrook ledger cutover review notes draft"])
  })

  test("takes a name once, in the spelling that came first: case, accents and punctuation do not make another name", () => {
    expect(
      choose([
        ["ledger-service", "Inès Calder"],
        ["Ledger Service", "ines calder", "LEDGER_SERVICE", "Theo Brandt"]
      ])
    ).toEqual(["ledger-service", "Inès Calder", "Theo Brandt"])
  })

  test("leaves out a term of which folding leaves nothing", () => {
    expect(choose([["--", "!!!", "#214"]])).toEqual(["#214"])
  })

  test("never takes a blocked term, however it is written, nor a longer term that holds it", () => {
    const groups = [["Maya Okafor", "okafor", "Okafor-Brandt review", "Okafors", "Theo Brandt", "ENG"]]

    expect(choose(groups, 50, ["OKAFOR"])).toEqual(["Theo Brandt", "ENG"])
    expect(choose(groups, 50, ["maya okafor"])).toEqual(["okafor", "Okafor-Brandt review", "Okafors", "Theo Brandt", "ENG"])
  })

  test("never takes a term that holds a blocked one written together, apart or inside a longer word", () => {
    const blockedBy = (blocked: string, candidates: string[]): string[] => choose([[...candidates, "Theo Brandt"]], 50, [blocked])

    expect(blockedBy("Ledger Service", ["LedgerService", "ledger-service", "ledgerservice-api"])).toEqual(["Theo Brandt"])
    expect(blockedBy("LedgerService", ["ledger-service", "Ledger Service API"])).toEqual(["Theo Brandt"])
    expect(blockedBy("Acme", ["Acme's renewal", "acme-portal", "AcmePortal", "acme2", "Acmes", "acmecorp-api", "ACME"])).toEqual([
      "Theo Brandt"
    ])
    expect(blockedBy("O'Brien", ["OBrien", "O Brien", "obrien-holm"])).toEqual(["Theo Brandt"])
    // Every space is taken out, not the first alone: one in a term before the blocked name, and both of a name of three words.
    expect(blockedBy("Ledger Service", ["Old Ledger Service", "new ledger-service api"])).toEqual(["Theo Brandt"])
    expect(blockedBy("Mary Ann Holm", ["MaryAnnHolm"])).toEqual(["Theo Brandt"])
  })

  test("takes no term that holds the letters of a blocked one of four or more in a row, also where that is another name", () => {
    // The last holds the letters across its two words.
    const candidates = ["Anna Holm", "Annabel Reyes", "Hannah", "Joanna", "Dean Nash", "Theo Brandt"]

    expect(choose([candidates], 50, ["Anna"])).toEqual(["Theo Brandt"])
  })

  test("is blocked by a blocked term of three letters or fewer only where that is a word of its own", () => {
    expect(choose([["Ann Holm", "ann-holm", "Annika Holm", "Joann", "Jordan Nash"]], 50, ["Ann"])).toEqual([
      "Annika Holm",
      "Joann",
      "Jordan Nash"
    ])
    expect(choose([["Project X", "X-ray", "Alex Reyes", "Xavier"]], 50, ["X."])).toEqual(["Alex Reyes", "Xavier"])
    // Folded, R&D is two words of one letter each.
    expect(choose([["R&D budget", "r d", "Richard Hale", "RD-12"]], 50, ["R&D"])).toEqual(["Richard Hale", "RD-12"])
  })

  test("still takes a blocked name whose words stand in another order or apart, and one spelled with a letter folding leaves whole", () => {
    const candidates = ["Okafor, Maya", "Maya J. Okafor", "Søren Holm", "Strauß"]

    expect(choose([candidates], 50, ["Maya Okafor", "Soren", "Strauss"])).toEqual(candidates)
  })

  test("is blocked nothing by a blocked term of which folding leaves nothing", () => {
    expect(choose([["Maya Okafor"]], 50, ["--"])).toEqual(["Maya Okafor"])
  })

  test("does not count a term it left out toward the limit", () => {
    // Too short, blocked, nothing once folded, the same name again and too long, each before the list is full.
    const candidates = ["Q", "Sam Whitlock", "Maya Okafor", "--", "maya okafor", "q".repeat(51), "Okafor", "Theo Brandt"]

    expect(choose([candidates], 2, ["Whitlock"])).toEqual(["Maya Okafor", "Okafor"])
  })
})
