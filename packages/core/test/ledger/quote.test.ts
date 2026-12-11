import { describe, expect, test } from "vitest"
import { UNSEEN } from "../../src/index/words"
import { locateQuote, quoteFinder, type QuoteSpan } from "../../src/ledger/quote"

// A line as its source writes it: an em dash, a curly apostrophe, and two spaces after its first sentence.
const LINE =
  "Kicking off the billing migration.  Maya is leading it, tracked in ENG-101. The target is Nov 14 \u2014 ahead of the November invoice run. Let\u2019s cap retries at 3, not 5."

const NONE: QuoteSpan = { found: "none" }
const TWICE: QuoteSpan = { found: "twice" }

/** The text's own words where a quote stands once in it, and what was found where it does not. */
function readBack(text: string, quote: string): string | QuoteSpan {
  const span = locateQuote(text, quote)
  return span.found === "once" ? text.slice(span.start, span.end) : span
}

describe("locateQuote", () => {
  test("finds a quote copied exactly", () => {
    expect(locateQuote(LINE, "Maya is leading it, tracked in ENG-101")).toEqual({ found: "once", start: 36, end: 74 })
    expect(readBack(LINE, "Maya is leading it, tracked in ENG-101")).toBe("Maya is leading it, tracked in ENG-101")
  })

  test("finds a quote with its case and spacing changed", () => {
    expect(readBack(LINE, "maya is  leading it,   tracked in eng-101")).toBe("Maya is leading it, tracked in ENG-101")
    expect(readBack(LINE, "billing migration. maya")).toBe("billing migration.  Maya")
  })

  test("finds a quote with a straight apostrophe for a curly one", () => {
    expect(readBack(LINE, "Let's cap retries at 3, not 5")).toBe("Let\u2019s cap retries at 3, not 5")
  })

  test("finds a quote with a hyphen for a dash", () => {
    expect(readBack(LINE, "The target is Nov 14 - ahead of the November invoice run")).toBe(
      "The target is Nov 14 \u2014 ahead of the November invoice run"
    )
  })

  test("finds a quote inside quote marks and with a final stop", () => {
    expect(readBack(LINE, '"The target is Nov 14."')).toBe("The target is Nov 14")
    expect(readBack(LINE, "\u2018Maya is leading it.\u2019")).toBe("Maya is leading it")
    expect(readBack(LINE, '" Kicking off the billing migration. "')).toBe("Kicking off the billing migration")
    // A model may mark where it cut a quote's start with stops or an ellipsis.
    expect(locateQuote(LINE, "...tracked in ENG-101")).toEqual({ found: "once", start: 56, end: 74 })
    expect(locateQuote(LINE, "\u2026tracked in ENG-101")).toEqual({ found: "once", start: 56, end: 74 })
  })

  test("folds primes as quote marks", () => {
    expect(locateQuote("a 12\u2033 pipe", 'a 12" pipe')).toEqual({ found: "once", start: 0, end: 10 })
    expect(locateQuote("a 12\u2032 pipe", "a 12' pipe")).toEqual({ found: "once", start: 0, end: 10 })
  })

  test("folds each quote mark, apostrophe, dash and ellipsis a model writes for another", () => {
    for (const mark of ["\u2018", "\u2019", "\u201A", "\u2032"]) {
      expect(locateQuote(`Maya${mark}s plan`, "Maya's plan"), mark).toEqual({ found: "once", start: 0, end: 11 })
    }
    for (const mark of ["\u201C", "\u201D", "\u201E", "\u2033"]) {
      expect(locateQuote(`a 12${mark} pipe`, 'a 12" pipe'), mark).toEqual({ found: "once", start: 0, end: 10 })
    }
    for (const mark of ["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212"]) {
      expect(locateQuote(`Nov 14 ${mark} ahead`, "Nov 14 - ahead"), mark).toEqual({ found: "once", start: 0, end: 14 })
    }
    expect(locateQuote("wait\u2026 what", "wait... what")).toEqual({ found: "once", start: 0, end: 10 })
  })

  test("finds no paraphrase, no changed number and no quote stitched from two places", () => {
    expect(locateQuote(LINE, "Maya leads the billing migration")).toEqual(NONE)
    expect(locateQuote(LINE, "Let's cap retries at 5, not 3")).toEqual(NONE)
    expect(locateQuote(LINE, "Maya is leading it. The target is Nov 14")).toEqual(NONE)
  })

  test("finds no quote cut short inside a word or a number", () => {
    expect(locateQuote("Let\u2019s cap retries at 30, not 50.", "cap retries at 3")).toEqual(NONE)
    expect(locateQuote("The target is Nov 14, ahead", "The target is Nov 1")).toEqual(NONE)
    expect(locateQuote("Tracked in ENG-1012", "tracked in ENG-101")).toEqual(NONE)
    expect(locateQuote("Maya is reassigning it", "Maya is re")).toEqual(NONE)
    expect(locateQuote("retries at 3.5 now", "retries at 3")).toEqual(NONE)
    expect(locateQuote("costs 1,500 a month", "costs 1")).toEqual(NONE)
    expect(locateQuote("Maya is reassigning it", "assigning it")).toEqual(NONE)
    expect(locateQuote("costs 1,500 a month", "500 a month")).toEqual(NONE)
    expect(locateQuote("cafe\u0301 at noon", "cafe")).toEqual(NONE)
    // Past the same letters cut short inside a number or a word, the quote that stands on its edges.
    expect(locateQuote("retries at 30 for now, then at 3", "at 3")).toEqual({ found: "once", start: 28, end: 32 })
    expect(locateQuote("the planning doc, then the plan", "the plan")).toEqual({ found: "once", start: 23, end: 31 })
  })

  test("finds no quote cut inside a time, a date or a range written in digits, and finds one that ends where the number does", () => {
    expect(locateQuote("move standup to 10:30 from Monday", "move standup to 10")).toEqual(NONE)
    expect(locateQuote("move standup to 10:30 from Monday", "30 from Monday")).toEqual(NONE)
    expect(locateQuote("ship it by 11/13/2026, not later", "ship it by 11/13")).toEqual(NONE)
    expect(locateQuote("ship it by 11/13/2026, not later", "13/2026, not later")).toEqual(NONE)
    expect(locateQuote("ENG-101 is due 2026-11-13", "ENG-101 is due 2026-11")).toEqual(NONE)
    expect(locateQuote("ENG-101 is due 2026-11-13", "11-13")).toEqual(NONE)
    expect(locateQuote("the fix takes 3-5 days", "the fix takes 3")).toEqual(NONE)
    expect(locateQuote("the fix takes 3\u20135 days", "5 days")).toEqual(NONE)
    expect(locateQuote("move standup to 10:30 from Monday", "move standup to 10:30")).toEqual({ found: "once", start: 0, end: 21 })
    expect(locateQuote("ENG-101 is due 2026-11-13", "is due 2026-11-13")).toEqual({ found: "once", start: 8, end: 25 })
    expect(locateQuote("the fix takes 3\u20135 days", "takes 3-5")).toEqual({ found: "once", start: 8, end: 17 })
    // A mark with no digit on one side stays an edge.
    expect(locateQuote("ENG-101 is due 2026-11-13", "ENG")).toEqual({ found: "once", start: 0, end: 3 })
    expect(locateQuote("standup at 10: ask Maya", "standup at 10")).toEqual({ found: "once", start: 0, end: 13 })
  })

  test("finds no quote that begins or ends inside one character of the text, such as the 1 of a half", () => {
    expect(locateQuote("costs \u00BD a day", "costs 1")).toEqual(NONE)
    expect(locateQuote("ship \u00BD the features by Friday", "2 the features by Friday")).toEqual(NONE)
    expect(locateQuote("cut it to \u2153 of the team", "cut it to 1")).toEqual(NONE)
    expect(locateQuote("\u2474 Maya owns ENG-101", "1) Maya owns ENG-101")).toEqual(NONE)
    // One character for four letters of a script written without spaces.
    expect(locateQuote("the \u337F is new", "\u4F1A\u793E is new")).toEqual(NONE)
    // A quote that holds the whole character, as the text writes it or written out.
    expect(locateQuote("costs \u00BD a day", "costs \u00BD a day")).toEqual({ found: "once", start: 0, end: 13 })
    expect(locateQuote("costs \u00BD a day", "costs 1\u20442 a day")).toEqual({ found: "once", start: 0, end: 13 })
    expect(locateQuote("the \u337F is new", "\u682A\u5F0F\u4F1A\u793E is new")).toEqual({ found: "once", start: 4, end: 12 })
  })

  test("finds a quote that ends at a hyphen, an apostrophe or a stop", () => {
    expect(locateQuote("Maya\u2019s plan", "Maya")).toEqual({ found: "once", start: 0, end: 4 })
    expect(locateQuote("re-billing run", "billing run")).toEqual({ found: "once", start: 3, end: 14 })
    expect(locateQuote("retries at 3. Then more", "retries at 3")).toEqual({ found: "once", start: 0, end: 12 })
  })

  test("finds a quote in a script written without spaces", () => {
    const text = "\u4F1A\u8B70\u306F\u91D1\u66DC\u65E5\u3067\u3059"

    expect(locateQuote(text, "\u91D1\u66DC\u65E5")).toEqual({ found: "once", start: 3, end: 6 })
    expect(locateQuote("\u4F1A\u8B70\u306FENG-101\u3067\u3059", "ENG-101")).toEqual({ found: "once", start: 3, end: 10 })
    // Each quote begins between two letters of its own script.
    for (const [script, line, quote, start, end] of [
      ["Han", "\u91D1\u66DC\u65E5\u4F1A\u8B70", "\u4F1A\u8B70", 3, 5],
      ["Katakana", "\u30DF\u30FC\u30C6\u30A3\u30F3\u30B0\u30EA\u30EA\u30FC\u30B9", "\u30EA\u30EA\u30FC\u30B9", 6, 10],
      [
        "Thai",
        "\u0E1B\u0E23\u0E30\u0E0A\u0E38\u0E21\u0E27\u0E31\u0E19\u0E28\u0E38\u0E01\u0E23\u0E4C",
        "\u0E27\u0E31\u0E19\u0E28\u0E38\u0E01\u0E23\u0E4C",
        6,
        14
      ],
      [
        "Lao",
        "\u0E81\u0EAD\u0E87\u0E9B\u0EB0\u0E8A\u0EB8\u0EA1\u0EA7\u0EB1\u0E99\u0EAA\u0EB8\u0E81",
        "\u0EA7\u0EB1\u0E99\u0EAA\u0EB8\u0E81",
        8,
        14
      ],
      [
        "Khmer",
        "\u1780\u17B6\u179A\u1794\u17D2\u179A\u1787\u17BB\u17C6\u1790\u17D2\u1784\u17C3\u179F\u17BB\u1780\u17D2\u179A",
        "\u1790\u17D2\u1784\u17C3\u179F\u17BB\u1780\u17D2\u179A",
        9,
        18
      ],
      [
        "Myanmar",
        "\u1021\u1005\u100A\u103A\u1038\u1021\u101D\u1031\u1038\u101E\u1031\u102C\u1000\u103C\u102C\u1014\u1031\u1037",
        "\u101E\u1031\u102C\u1000\u103C\u102C\u1014\u1031\u1037",
        9,
        18
      ]
    ] as const) {
      expect(locateQuote(line, quote), script).toEqual({ found: "once", start, end })
    }
  })

  test("tells a quote that stands twice", () => {
    expect(locateQuote("the cap is three. later: the cap is three.", "the cap is three")).toEqual(TWICE)
    expect(locateQuote("ha ha ha", "ha ha")).toEqual(TWICE)
    expect(locateQuote("ship it, ship it, ship it", "ship it")).toEqual(TWICE)
    expect(locateQuote("aaa", "aa")).toEqual(NONE)
    // The same letters again inside a longer number or word make no second quote.
    expect(locateQuote("cap retries at 3 now, at 30 later", "at 3")).toEqual({ found: "once", start: 12, end: 16 })
    expect(locateQuote("the plan, then the planning doc", "the plan")).toEqual({ found: "once", start: 0, end: 8 })
  })

  test("finds a quote across the marks that take no room", () => {
    const text = "Ines \u{1F469}\u200D\u{1F4BB} takes ENG-101, due Friday"
    const quote = "Ines \u{1F469}\u{1F4BB} takes ENG-101, due Friday"

    expect(locateQuote(text, quote)).toEqual({ found: "once", start: 0, end: 36 })
    expect(readBack(text, quote)).toBe("Ines \u{1F469}\u200D\u{1F4BB} takes ENG-101, due Friday")
    expect(locateQuote("due on Fri\u00ADday", "due on Friday")).toEqual({ found: "once", start: 0, end: 14 })
    expect(locateQuote("due\u200B on Friday", "due on Friday")).toEqual({ found: "once", start: 0, end: 14 })
    expect(locateQuote("due\u0007 on Friday", "due on Friday")).toEqual({ found: "once", start: 0, end: 14 })
  })

  // The locator holds its own copy of the set, which its folder may not import: a quote copied from a line shown to a model is found
  // only where both drop the same code points.
  test("drops a code point exactly where a line shown to a model loses it", () => {
    // Every control, format character, mark, separator and blank: the sets are drawn from these.
    const near = /^[\p{Cc}\p{Cf}\p{M}\p{Z}\s]$/u
    const apart: string[] = []
    for (let code = 0; code <= 0x10ffff; code += 1) {
      if (code >= 0xd800 && code <= 0xdfff) continue
      const point = String.fromCodePoint(code)
      if (!near.test(point)) continue
      if ((locateQuote(`a${point}b`, "ab").found === "once") !== (point.replace(UNSEEN, "") === "")) apart.push(`U+${code.toString(16)}`)
    }

    expect(apart).toEqual([])
  })

  test("gives offsets of the text itself after a character outside the basic plane", () => {
    const text = "Ship it \u{1F680} by Friday, says Ines Calder"

    expect(locateQuote(text, "by friday, says ines calder")).toEqual({ found: "once", start: 11, end: 38 })
    expect(readBack(text, "by friday, says ines calder")).toBe("by Friday, says Ines Calder")
    expect(locateQuote(text, "ship it \u{1F680}")).toEqual({ found: "once", start: 0, end: 10 })
  })

  test("folds a compatibility form", () => {
    expect(locateQuote("the \uFB01nal call", "final call")).toEqual({ found: "once", start: 4, end: 13 })
    expect(locateQuote("a \uFE58 b c", "a - b c")).toEqual({ found: "once", start: 0, end: 7 })
  })

  test("folds a no-break space, a tab and a line break as a space", () => {
    expect(locateQuote("Due\u00A0on\tFriday,\nsays Theo", "due on friday, says theo")).toEqual({ found: "once", start: 0, end: 24 })
  })

  test("finds nothing for a quote that folds to nothing", () => {
    expect(locateQuote(LINE, "")).toEqual(NONE)
    expect(locateQuote(LINE, " . ")).toEqual(NONE)
    expect(locateQuote(LINE, '""')).toEqual(NONE)
    expect(locateQuote(LINE, "\u200B\u00AD")).toEqual(NONE)
    expect(locateQuote("at noon", "due Friday at noon")).toEqual(NONE)
  })

  // A model writes the quote: a pattern tried at each mark of a run took seconds on this, and nothing limits a quote's length.
  test("answers at once for a quote that holds a run of 100,000 marks", { timeout: 1000 }, () => {
    expect(locateQuote("x", `x${".".repeat(100_000)}x`)).toEqual(NONE)
  })

  test("does not join a letter to an accent written apart", () => {
    const text = "cafe\u0301 at noon"
    const quote = "caf\u00E9 at noon"

    expect(text).not.toBe(quote)
    expect(text.normalize("NFC")).toBe(quote)
    expect(locateQuote(text, quote)).toEqual(NONE)
  })

  test("leaves the minimum length to its caller", () => {
    expect(locateQuote(LINE, "at 3")).toEqual({ found: "once", start: 152, end: 156 })
  })
})

// Every text and quote the tests above hand the locator, the code points it drops and the scripts written without spaces among them.
const CASES: readonly (readonly [string, string])[] = [
  [LINE, "Maya is leading it, tracked in ENG-101"],
  [LINE, "maya is  leading it,   tracked in eng-101"],
  [LINE, "billing migration. maya"],
  [LINE, "Let's cap retries at 3, not 5"],
  [LINE, "The target is Nov 14 - ahead of the November invoice run"],
  [LINE, '"The target is Nov 14."'],
  [LINE, "\u2018Maya is leading it.\u2019"],
  [LINE, '" Kicking off the billing migration. "'],
  [LINE, "...tracked in ENG-101"],
  [LINE, "\u2026tracked in ENG-101"],
  ["a 12\u2033 pipe", 'a 12" pipe'],
  ["a 12\u2032 pipe", "a 12' pipe"],
  ...["\u2018", "\u2019", "\u201A", "\u2032"].map((mark) => [`Maya${mark}s plan`, "Maya's plan"] as const),
  ...["\u201C", "\u201D", "\u201E", "\u2033"].map((mark) => [`a 12${mark} pipe`, 'a 12" pipe'] as const),
  ...["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212"].map(
    (mark) => [`Nov 14 ${mark} ahead`, "Nov 14 - ahead"] as const
  ),
  ["wait\u2026 what", "wait... what"],
  [LINE, "Maya leads the billing migration"],
  [LINE, "Let's cap retries at 5, not 3"],
  [LINE, "Maya is leading it. The target is Nov 14"],
  ["Let\u2019s cap retries at 30, not 50.", "cap retries at 3"],
  ["The target is Nov 14, ahead", "The target is Nov 1"],
  ["Tracked in ENG-1012", "tracked in ENG-101"],
  ["Maya is reassigning it", "Maya is re"],
  ["retries at 3.5 now", "retries at 3"],
  ["costs 1,500 a month", "costs 1"],
  ["Maya is reassigning it", "assigning it"],
  ["costs 1,500 a month", "500 a month"],
  ["cafe\u0301 at noon", "cafe"],
  ["retries at 30 for now, then at 3", "at 3"],
  ["the planning doc, then the plan", "the plan"],
  ["move standup to 10:30 from Monday", "move standup to 10"],
  ["move standup to 10:30 from Monday", "30 from Monday"],
  ["ship it by 11/13/2026, not later", "ship it by 11/13"],
  ["ship it by 11/13/2026, not later", "13/2026, not later"],
  ["ENG-101 is due 2026-11-13", "ENG-101 is due 2026-11"],
  ["ENG-101 is due 2026-11-13", "11-13"],
  ["the fix takes 3-5 days", "the fix takes 3"],
  ["the fix takes 3\u20135 days", "5 days"],
  ["move standup to 10:30 from Monday", "move standup to 10:30"],
  ["ENG-101 is due 2026-11-13", "is due 2026-11-13"],
  ["the fix takes 3\u20135 days", "takes 3-5"],
  ["ENG-101 is due 2026-11-13", "ENG"],
  ["standup at 10: ask Maya", "standup at 10"],
  ["costs \u00BD a day", "costs 1"],
  ["ship \u00BD the features by Friday", "2 the features by Friday"],
  ["cut it to \u2153 of the team", "cut it to 1"],
  ["\u2474 Maya owns ENG-101", "1) Maya owns ENG-101"],
  ["the \u337F is new", "\u4F1A\u793E is new"],
  ["costs \u00BD a day", "costs \u00BD a day"],
  ["costs \u00BD a day", "costs 1\u20442 a day"],
  ["the \u337F is new", "\u682A\u5F0F\u4F1A\u793E is new"],
  ["Maya\u2019s plan", "Maya"],
  ["re-billing run", "billing run"],
  ["retries at 3. Then more", "retries at 3"],
  ["\u4F1A\u8B70\u306F\u91D1\u66DC\u65E5\u3067\u3059", "\u91D1\u66DC\u65E5"],
  ["\u4F1A\u8B70\u306FENG-101\u3067\u3059", "ENG-101"],
  ["\u91D1\u66DC\u65E5\u4F1A\u8B70", "\u4F1A\u8B70"],
  ["\u30DF\u30FC\u30C6\u30A3\u30F3\u30B0\u30EA\u30EA\u30FC\u30B9", "\u30EA\u30EA\u30FC\u30B9"],
  [
    "\u0E1B\u0E23\u0E30\u0E0A\u0E38\u0E21\u0E27\u0E31\u0E19\u0E28\u0E38\u0E01\u0E23\u0E4C",
    "\u0E27\u0E31\u0E19\u0E28\u0E38\u0E01\u0E23\u0E4C"
  ],
  ["\u0E81\u0EAD\u0E87\u0E9B\u0EB0\u0E8A\u0EB8\u0EA1\u0EA7\u0EB1\u0E99\u0EAA\u0EB8\u0E81", "\u0EA7\u0EB1\u0E99\u0EAA\u0EB8\u0E81"],
  [
    "\u1780\u17B6\u179A\u1794\u17D2\u179A\u1787\u17BB\u17C6\u1790\u17D2\u1784\u17C3\u179F\u17BB\u1780\u17D2\u179A",
    "\u1790\u17D2\u1784\u17C3\u179F\u17BB\u1780\u17D2\u179A"
  ],
  [
    "\u1021\u1005\u100A\u103A\u1038\u1021\u101D\u1031\u1038\u101E\u1031\u102C\u1000\u103C\u102C\u1014\u1031\u1037",
    "\u101E\u1031\u102C\u1000\u103C\u102C\u1014\u1031\u1037"
  ],
  ["the cap is three. later: the cap is three.", "the cap is three"],
  ["ha ha ha", "ha ha"],
  ["ship it, ship it, ship it", "ship it"],
  ["aaa", "aa"],
  ["cap retries at 3 now, at 30 later", "at 3"],
  ["the plan, then the planning doc", "the plan"],
  ["Ines \u{1F469}\u200D\u{1F4BB} takes ENG-101, due Friday", "Ines \u{1F469}\u{1F4BB} takes ENG-101, due Friday"],
  ["due on Fri\u00ADday", "due on Friday"],
  ["due\u200B on Friday", "due on Friday"],
  ["due\u0007 on Friday", "due on Friday"],
  ...nearPoints().map((point) => [`a${point}b`, "ab"] as const),
  ["Ship it \u{1F680} by Friday, says Ines Calder", "by friday, says ines calder"],
  ["Ship it \u{1F680} by Friday, says Ines Calder", "ship it \u{1F680}"],
  ["the \uFB01nal call", "final call"],
  ["a \uFE58 b c", "a - b c"],
  ["Due\u00A0on\tFriday,\nsays Theo", "due on friday, says theo"],
  [LINE, ""],
  [LINE, " . "],
  [LINE, '""'],
  [LINE, "\u200B\u00AD"],
  ["at noon", "due Friday at noon"],
  ["x", `x${".".repeat(100_000)}x`],
  ["cafe\u0301 at noon", "caf\u00E9 at noon"],
  [LINE, "at 3"]
]

/** Every control, format character, mark, separator and blank: the code points the locator's test of what it drops is drawn from. */
function nearPoints(): string[] {
  const near = /^[\p{Cc}\p{Cf}\p{M}\p{Z}\s]$/u
  const points: string[] = []
  for (let code = 0; code <= 0x10ffff; code += 1) {
    if (code >= 0xd800 && code <= 0xdfff) continue
    const point = String.fromCodePoint(code)
    if (near.test(point)) points.push(point)
  }
  return points
}

describe("quoteFinder", () => {
  test("gives for each quote what locateQuote gives, with one finder for every quote of a text", () => {
    const finders = new Map<string, (quote: string) => QuoteSpan>()
    const found = CASES.map(([text, quote]) => {
      const find = finders.get(text) ?? quoteFinder(text)
      finders.set(text, find)
      return find(quote)
    })

    expect(found).toEqual(CASES.map(([text, quote]) => locateQuote(text, quote)))
    expect(finders.size).toBeLessThan(CASES.length)
  })

  test("answers three quotes of one text from one fold: one that stands once, one that stands twice and one that stands nowhere", () => {
    const find = quoteFinder("We cap retries at 3. Later, the cap is three. Later still, the cap is three.")

    expect(find("cap retries at 3")).toEqual({ found: "once", start: 3, end: 19 })
    expect(find("the cap is three")).toEqual(TWICE)
    expect(find("cap retries at 5")).toEqual(NONE)
    expect(find("cap retries at 3")).toEqual({ found: "once", start: 3, end: 19 })
  })
})
