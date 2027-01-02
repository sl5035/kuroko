import { describe, expect, test } from "vitest"
import { createReplyReader, REPLY_WORDS, saysNoAnswer, type LineKind, type ReplyPart, type ReplyWord } from "../../src/answer/parse"

const REPLY = "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor) [E1][E3]\n- ENG-101 is in review [E1]\n"

/** Everything a reader completes of a reply that arrives cut into these pieces and then ends. */
function read(...pieces: string[]): ReplyPart[] {
  const reader = createReplyReader()
  return [...pieces.flatMap((piece) => reader.feed(piece)), ...reader.end()]
}

function line(kind: LineKind, text: string, excerpts: number[], screen = false, general = false, meeting = false): ReplyPart {
  return { type: "line", line: { kind, text, excerpts, screen, general, meeting } }
}

function word(replyWord: ReplyWord): ReplyPart {
  return { type: "word", word: replyWord }
}

describe("a reply reader", () => {
  test("reads a headline and the lines under it, each without its dash and its citation marks, with the excerpts it cites", () => {
    expect(read(REPLY)).toEqual([
      line("headline", "Theo Brandt owns the billing migration (since 2026-10-10; was Maya Okafor)", [1, 3]),
      line("bullet", "ENG-101 is in review", [1])
    ])
  })

  test("completes a line at its line break and not before, and the last line at the end of the reply", () => {
    const reader = createReplyReader()

    const beforeTheBreak = reader.feed("Theo Brandt owns the billing migration [E1]")
    const atTheBreak = reader.feed("\n")
    const unfinished = reader.feed("- ENG-101 is in review [E1]")
    const atTheEnd = reader.end()

    expect(beforeTheBreak).toEqual([])
    expect(atTheBreak).toEqual([line("headline", "Theo Brandt owns the billing migration", [1])])
    expect(unfinished).toEqual([])
    expect(atTheEnd).toEqual([line("bullet", "ENG-101 is in review", [1])])
  })

  test("completes nothing at the end of a reply that ended on a line break", () => {
    const reader = createReplyReader()
    reader.feed(REPLY)

    expect(reader.end()).toEqual([])
  })

  test("reads the same lines wherever the reply is cut in two, and when it arrives a character at a time", () => {
    const whole = read(REPLY)

    for (let cut = 0; cut <= REPLY.length; cut++) {
      expect(read(REPLY.slice(0, cut), REPLY.slice(cut)), `cut after ${cut} characters`).toEqual(whole)
    }
    expect(read(...REPLY)).toEqual(whole)
  })

  test("reads a citation mark that the pieces cut in two as one citation", () => {
    expect(read("Theo Brandt owns it [", "E", "1", "][E", "3]", "\n- It is in review [E1", "]")).toEqual([
      line("headline", "Theo Brandt owns it", [1, 3]),
      line("bullet", "It is in review", [1])
    ])
  })

  test("reads Windows line endings as line breaks, also when the pieces cut one in two", () => {
    const windows = "Theo Brandt owns it [E1]\r\n- It is in review [E2]\r\n"
    const lines = [line("headline", "Theo Brandt owns it", [1]), line("bullet", "It is in review", [2])]

    expect(read(windows)).toEqual(lines)
    expect(read("Theo Brandt owns it [E1]\r", "\n- It is in review [E2]\r", "\n")).toEqual(lines)
  })

  test("puts a line on one line: every run of blanks in it is one space, a line break of another kind among them", () => {
    expect(read("Theo  Brandt\towns the migration \r [E1]  \n")).toEqual([line("headline", "Theo Brandt owns the migration", [1])])
  })

  test("drops what cannot be seen in a line, so that what is checked is what will be read", () => {
    expect(read("Theo\u200b Brandt ow\ufeffns it since 20\u200d26-10\u2060-10\u00ad \u0007[E\u200b1]\u001b\n")).toEqual([
      line("headline", "Theo Brandt owns it since 2026-10-10", [1])
    ])
  })

  test("skips blank lines, and lines that say nothing once their dash and their marks are gone", () => {
    expect(read("\n  \nTheo Brandt owns it [E1]\n\n[E2]\n- \n- [E1]\n-\n- It is in review [E1]\n")).toEqual([
      line("headline", "Theo Brandt owns it", [1]),
      line("bullet", "It is in review", [1])
    ])
  })

  test("reads no more than a headline and two lines, whatever the reply goes on to say", () => {
    expect(read("One [E1]\n- Two [E1]\n- Three [E2]\n- Four [E3]\nFive [E1]\n")).toEqual([
      line("headline", "One", [1]),
      line("bullet", "Two", [1]),
      line("bullet", "Three", [2])
    ])
  })

  test("takes the first line for the headline and the next two for lines under it, with or without their dash", () => {
    expect(read("- One [E1]\nTwo [E2]\n- Three [E3]")).toEqual([
      line("headline", "One", [1]),
      line("bullet", "Two", [2]),
      line("bullet", "Three", [3])
    ])
  })

  test("takes every dash a line opens with, so that what a line says never opens with one", () => {
    expect(read("- - One [E1]\n- - - Two [E2]\n- -3 is the low [E3]\n")).toEqual([
      line("headline", "One", [1]),
      line("bullet", "Two", [2]),
      line("bullet", "-3 is the low", [3])
    ])
  })
})

describe("the citation marks of a line", () => {
  test("are read wherever they stand in it, each excerpt once and in the order it is first cited", () => {
    expect(read("Theo Brandt [E3] owns it [E1], since October [E3][E2].")).toEqual([
      line("headline", "Theo Brandt owns it, since October.", [3, 1, 2])
    ])
  })

  test("may name the screen, alone or beside excerpts", () => {
    expect(read("The dialog shows an error [S]\n- It matches the outage [S][E2]\n")).toEqual([
      line("headline", "The dialog shows an error", [], true),
      line("bullet", "It matches the outage", [2], true)
    ])
  })

  test("may name general knowledge and what was said in the meeting, alone or beside excerpts", () => {
    expect(
      read("Jogging moves a robot by hand, a step at a time [G]\n- Ravi tried it on the arm today [M][E2]\n- It needs four points [G][M]\n")
    ).toEqual([
      line("headline", "Jogging moves a robot by hand, a step at a time", [], false, true),
      line("bullet", "Ravi tried it on the arm today", [2], false, false, true),
      line("bullet", "It needs four points", [], false, true, true)
    ])
  })

  test("are only those written exactly as [E1], [S], [G] or [M]: anything else stays in the text and cites nothing", () => {
    expect(read("One [E1, E3]\n- Two [e1] (E2) [E] [s] [g] [m] [GM]\n- Three E1\n")).toEqual([
      line("headline", "One [E1, E3]", []),
      line("bullet", "Two [e1] (E2) [E] [s] [g] [m] [GM]", []),
      line("bullet", "Three E1", [])
    ])
  })

  test("name an excerpt by its number, however it is written", () => {
    expect(read("One [E01][E0][E12]")).toEqual([line("headline", "One", [1, 0, 12])])
  })

  test("are read until the text holds none: a mark that is written around another is a citation as well", () => {
    expect(read("One [[E1]E3]\n- Two [[S]E1]\n- Three [E1 [E[S]2]]\n")).toEqual([
      line("headline", "One", [1, 3]),
      line("bullet", "Two", [1], true),
      line("bullet", "Three", [2, 1], true)
    ])
  })
})

describe("the words a reply may open with", () => {
  test("say that a reply holds no answer, all but the one that is followed by the sides of a conflict", () => {
    expect(REPLY_WORDS.map((replyWord) => [replyWord, saysNoAnswer(replyWord)])).toEqual([
      ["NOT_RECORDED", true],
      ["CONFLICT", false],
      ["NEEDS_DEEP", true],
      ["NEEDS_CODE", true]
    ])
    expect(saysNoAnswer(undefined)).toBe(false)
  })

  test.each(["NOT_RECORDED", "NEEDS_DEEP", "NEEDS_CODE"] as const)(
    "%s alone on the first line is read as that word, and nothing after it is read",
    (replyWord) => {
      expect(read(`${replyWord}\n`)).toEqual([word(replyWord)])
      expect(read(replyWord)).toEqual([word(replyWord)])
      expect(read(`\n  ${replyWord}  \r\nTheo Brandt owns it [E1]\n- It is in review [E1]\n`)).toEqual([word(replyWord)])
    }
  )

  test("CONFLICT alone on the first line is read as that word, and up to three lines after it as the sides", () => {
    expect(read("CONFLICT\n- The cap is 5 [E1]\n- The cap is 3 [E2]\n- Nobody says which holds [E3]\n- A fourth [E1]\n")).toEqual([
      word("CONFLICT"),
      line("side", "The cap is 5", [1]),
      line("side", "The cap is 3", [2]),
      line("side", "Nobody says which holds", [3])
    ])
  })

  test.each([
    ["with a full stop", "NOT_RECORDED.", "NOT_RECORDED"],
    ["with more on its line", "NOT_RECORDED: the excerpts do not say", "NOT_RECORDED"],
    ["in quotes", '"NEEDS_DEEP"', "NEEDS_DEEP"],
    ["after a dash", "- CONFLICT", "CONFLICT"],
    ["beside a citation", "NEEDS_DEEP [E1]", "NEEDS_DEEP"],
    ["with the reason on its line", "NEEDS_CODE: it asks what the app does", "NEEDS_CODE"],
    ["inside a sentence", "The answer is NOT_RECORDED in these excerpts [E1]", "NOT_RECORDED"],
    ["beside CONFLICT, which is read only alone", "CONFLICT between the plans, so NEEDS_DEEP [E1]", "NEEDS_DEEP"]
  ] as const)("a first line that holds a word %s is read as that word, and never as a line of an answer", (_how, written, replyWord) => {
    expect(read(written)).toEqual([word(replyWord)])
  })

  test.each([
    ["with a full stop", "CONFLICT."],
    ["with a colon", "CONFLICT:"],
    ["in quotes", '"CONFLICT"'],
    ["between marks of emphasis", "**CONFLICT**"],
    ["beside citation marks", "CONFLICT [E1][E2]"]
  ])("CONFLICT %s is still that word: it is all its line says", (_how, written) => {
    expect(read(`${written}\n- The cap is 5 [E1]\n- The cap is 3 [E2]\n`)).toEqual([
      word("CONFLICT"),
      line("side", "The cap is 5", [1]),
      line("side", "The cap is 3", [2])
    ])
  })

  test("a first line that says more than CONFLICT is the headline: the word is plain English too, and git writes it in capitals", () => {
    expect(read("Git stopped the rebase with CONFLICT (content) in billing.ts [E1]\n- Theo Brandt resolved it [E1]\n")).toEqual([
      line("headline", "Git stopped the rebase with CONFLICT (content) in billing.ts", [1]),
      line("bullet", "Theo Brandt resolved it", [1])
    ])
  })

  test("a line that says more than CONFLICT is a line under the headline, and what follows it is no side", () => {
    const reply = "The rebase hit a problem [E1]\n- CONFLICT (content): Merge conflict in billing.ts [E1]\n- Theo Brandt resolved it [E1]\n"

    expect(read(reply)).toEqual([
      line("headline", "The rebase hit a problem", [1]),
      line("bullet", "CONFLICT (content): Merge conflict in billing.ts", [1]),
      line("bullet", "Theo Brandt resolved it", [1])
    ])
  })

  test("a line that says more than CONFLICT is a side below the word itself, and not the word once more", () => {
    expect(read("CONFLICT\n- The rebase stopped with CONFLICT (content) [E1]\n- The rebase went through with no CONFLICT [E2]\n")).toEqual([
      word("CONFLICT"),
      line("side", "The rebase stopped with CONFLICT (content)", [1]),
      line("side", "The rebase went through with no CONFLICT", [2])
    ])
  })

  test.each([
    ["a rule", "---"],
    ["a code fence", "```"],
    ["a lone citation mark", "[E1]"],
    ["a lone dash", "-"]
  ])("a word below %s is still the word the reply opens with: a line that says nothing opens no reply", (_what, written) => {
    expect(read(`${written}\nCONFLICT\n- The cap is 5 [E1]\n- The cap is 3 [E2]\n`)).toEqual([
      word("CONFLICT"),
      line("side", "The cap is 5", [1]),
      line("side", "The cap is 3", [2])
    ])
    expect(read(`${written}\nNOT_RECORDED\nTheo Brandt owns it [E1]\n`)).toEqual([word("NOT_RECORDED")])
  })

  test("a line below one that says something is no line of an answer when it holds a word: the word is told, and reading goes on", () => {
    expect(read("Theo Brandt owns it [E1]\nNOT_RECORDED\n- CONFLICT\n- It is in review [E1]\n")).toEqual([
      line("headline", "Theo Brandt owns it", [1]),
      word("NOT_RECORDED"),
      word("CONFLICT"),
      line("bullet", "It is in review", [1])
    ])
  })

  test("a word below the lines a reply is read for is not told: what a reply holds beyond them is not read", () => {
    expect(read("One [E1]\n- Two [E1]\n- Three [E2]\nNOT_RECORDED\n")).toEqual([
      line("headline", "One", [1]),
      line("bullet", "Two", [1]),
      line("bullet", "Three", [2])
    ])
  })

  test("a word is one only in capitals and by itself: in small letters, or inside a longer run of capitals, it is text", () => {
    expect(read("not_recorded [E1]\n- A conflict between two plans [E2]\n- MERGE_CONFLICT and CONFLICTS remain [E3]\n")).toEqual([
      line("headline", "not_recorded", [1]),
      line("bullet", "A conflict between two plans", [2]),
      line("bullet", "MERGE_CONFLICT and CONFLICTS remain", [3])
    ])
  })
})
