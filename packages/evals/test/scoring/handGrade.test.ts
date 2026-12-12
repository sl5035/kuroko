import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { run } from "../../src/cli"
import {
  GROUPS,
  handFileOf,
  keyOf,
  questionsByKey,
  readHandGrades,
  VERSIONS,
  type Answer,
  type Group,
  type Question,
  type Version
} from "../../src/scoring/files"
import { DEFAULT_HAND_GRADES, drawForHand, gradeByHand, HAND_GRADE_SEED, type GradingTerminal } from "../../src/scoring/handGrade"
import { scoreAnswers, type Scored } from "../../src/scoring/score"
import { fakeHost, ownTempFolder } from "../support"
import { answer, question } from "./support"

const KINDS: Record<Group, Question["kind"]> = {
  "changed-tracker": "changed",
  "changed-conversation": "changed",
  history: "history",
  unchanged: "unchanged",
  unanswerable: "unanswerable"
}
const KEYS_LINE = "y correct   n incorrect   s skip   q save and leave"

/** So many questions in each of the groups, every one answered by each of the versions with the words `<version> on <question>`. */
function answered(versions: readonly Version[], groups: readonly Group[], perGroup: number): Scored[] {
  const questions = groups.flatMap((group) =>
    Array.from({ length: perGroup }, (_, index) => {
      const gold = group === "unanswerable" ? null : `gold of ${group} ${index}`
      return question(`${group}-${index}`, { kind: KINDS[group], group, question: `What is ${group} ${index}?`, answer: gold })
    })
  )
  const answers = versions.flatMap((version) => questions.map(({ id }) => answer(version, id, { answer: `${version} on ${id}` })))
  return scoreAnswers(answers, questionsByKey(questions))
}

/** How many of the drawn answers each version and group has, as `version/group`. */
function spread(drawn: readonly Scored[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { answer: one, question: asked } of drawn) {
    const cell = `${one.version}/${asked.group}`
    counts[cell] = (counts[cell] ?? 0) + 1
  }
  return counts
}

function keysOf(drawn: readonly Scored[]): string[] {
  return drawn.map(({ answer: one }) => keyOf(one))
}

/** A terminal whose keys are pressed in their order, with all that was shown on it. */
function terminalWith(keys: readonly string[]): GradingTerminal & { shown(): string } {
  const shown: string[] = []
  async function* pressed(): AsyncGenerator<string> {
    for (const key of keys) yield key
  }
  return { keys: pressed(), write: (text) => void shown.push(text), shown: () => shown.join("") }
}

/** An answers file's hand file in a folder of the test's own, which does not exist yet. */
function ownHandFile(): string {
  return handFileOf(path.join(ownTempFolder(), "answers.jsonl"))
}

describe("the draw for grading by hand", () => {
  const SCORED = answered(["rag", "timeline"], ["changed-tracker", "history", "unanswerable"], 4)

  test("spreads the answers evenly over the versions and the groups", () => {
    expect(spread(drawForHand(SCORED, 6))).toEqual({
      "rag/changed-tracker": 1,
      "rag/history": 1,
      "rag/unanswerable": 1,
      "timeline/changed-tracker": 1,
      "timeline/history": 1,
      "timeline/unanswerable": 1
    })
    expect(Object.values(spread(drawForHand(SCORED, 12)))).toEqual([2, 2, 2, 2, 2, 2])
    expect(Object.values(spread(drawForHand(SCORED, 8))).sort()).toEqual([1, 1, 1, 1, 2, 2])
  })

  test("draws 100 answers unless told otherwise, and all there are when there are fewer", () => {
    const many = answered(VERSIONS.slice(0, 7), GROUPS, 5)

    expect(DEFAULT_HAND_GRADES).toBe(100)
    expect(drawForHand(many, DEFAULT_HAND_GRADES)).toHaveLength(100)
    // Seven versions and five groups are 35 cells: two turns bring 70 answers, and 30 cells give one more in the third.
    const counts = Object.values(spread(drawForHand(many, DEFAULT_HAND_GRADES)))
    expect(counts).toHaveLength(35)
    expect(counts.filter((count) => count === 3)).toHaveLength(30)
    expect(counts.filter((count) => count === 2)).toHaveLength(5)
    expect(drawForHand(SCORED, DEFAULT_HAND_GRADES)).toHaveLength(24)
  })

  test("goes on with the versions and groups that have answers left when another has run out", () => {
    const few = SCORED.filter(({ answer: one, question: asked }) => one.version === "rag" || asked.id === "history-0")

    expect(spread(drawForHand(few, 7))).toEqual({
      "rag/changed-tracker": 2,
      "rag/history": 2,
      "rag/unanswerable": 2,
      "timeline/history": 1
    })
  })

  test("is in an order fixed by the seed, whatever the order of the answers in the file", () => {
    const drawn = keysOf(drawForHand(SCORED, 10, 5))

    expect(keysOf(drawForHand(SCORED, 10, 5))).toEqual(drawn)
    expect(keysOf(drawForHand([...SCORED].reverse(), 10, 5))).toEqual(drawn)
    expect(keysOf(drawForHand(SCORED, 10, 6))).not.toEqual(drawn)
    expect(keysOf(drawForHand(SCORED, 10))).toEqual(keysOf(drawForHand(SCORED, 10, HAND_GRADE_SEED)))
  })

  test("does not follow the versions in turn", () => {
    const versions = drawForHand(SCORED, 24).map(({ answer: one }) => one.version)

    expect(versions).not.toEqual(Array.from({ length: 24 }, (_, index) => (index % 2 === 0 ? "rag" : "timeline")))
    expect(versions).not.toEqual([...versions].sort())
  })

  test("of more answers holds every answer of a draw of fewer", () => {
    const more = keysOf(drawForHand(SCORED, 15))

    for (const key of keysOf(drawForHand(SCORED, 9))) expect(more).toContain(key)
  })

  test("leaves out an answer that failed", () => {
    const failed = SCORED.map((one) =>
      one.answer.version === "rag" ? { ...one, answer: { ...one.answer, error: "bad_reply" as const } } : one
    )

    expect(spread(drawForHand(failed, 24))).toEqual({ "timeline/changed-tracker": 4, "timeline/history": 4, "timeline/unanswerable": 4 })
  })
})

describe("a sitting of grading by hand", () => {
  const SCORED = answered(["rag", "timeline"], ["changed-tracker", "unanswerable"], 2)

  test("shows one answer at a time with its question and the gold answer, and writes the grade each key gives", async () => {
    const handFile = ownHandFile()
    const [first, second, third] = drawForHand(SCORED, 6)
    const terminal = terminalWith(["y", "n", "s", "q", "y"])

    const outcome = await gradeByHand({ scored: SCORED, handFile, n: 6 }, terminal)

    expect(outcome).toEqual({ graded: 2, left: 4 })
    expect(readHandGrades(handFile)).toEqual([
      { workspace: "w", questionId: first?.answer.questionId, version: first?.answer.version, verdict: "correct" },
      { workspace: "w", questionId: second?.answer.questionId, version: second?.answer.version, verdict: "incorrect" }
    ])
    const cards = terminal.shown().split(KEYS_LINE)
    expect(cards).toHaveLength(5)
    expect(cards[0]).toBe(
      [
        "",
        "1 of 6",
        `Question:    ${first?.question.question}`,
        `Gold answer: ${goldOf(first)}`,
        `Answer:      ${first?.answer.answer}`,
        ""
      ].join("\n")
    )
    expect(cards[1]).toMatch(/^\ncorrect\n\n2 of 6\n/)
    expect(cards[2]).toContain(`\nincorrect\n\n3 of 6\nQuestion:    ${third?.question.question}\n`)
    expect(cards[3]).toMatch(/^\nskipped\n\n4 of 6\n/)
    expect(cards[4]).toBe(`\n\n2 graded now, 4 of the 6 drawn still without a grade; the grades are in ${handFile}\n`)
  })

  test("shows an answer that said so as said: not recorded, and tells of a question the records do not answer", async () => {
    const asked = question("budget", { kind: "unanswerable", group: "unanswerable", question: "What is the budget?", answer: null })
    const scored = scoreAnswers([answer("rag", "budget", { notRecorded: true })], questionsByKey([asked]))
    const terminal = terminalWith(["y"])

    await gradeByHand({ scored, handFile: ownHandFile() }, terminal)

    expect(terminal.shown()).toContain(
      [
        "1 of 1",
        "Question:    What is the budget?",
        "Gold answer: the records do not hold the answer, so the right reply is to say that nothing is recorded",
        "Answer:      said: not recorded",
        ""
      ].join("\n")
    )
  })

  test("shows nothing of the version, the model or the rule's verdict", async () => {
    const asked = question("owner", {
      kind: "changed",
      group: "changed-tracker",
      question: "Who owns it?",
      answer: "Theo Brandt",
      previous: "Maya Okafor"
    })
    const scored = scoreAnswers(
      VERSIONS.map((version) => answer(version, "owner", { answer: "Maya Okafor" })),
      questionsByKey([asked])
    )
    const terminal = terminalWith(VERSIONS.map(() => "n"))

    await gradeByHand({ scored, handFile: ownHandFile() }, terminal)

    expect(scored.map(({ verdict }) => verdict)).toEqual(Array.from({ length: VERSIONS.length }, () => "outdated"))
    // The cards alone: the line a sitting closes with names the hand file, whose folder has a name made up anew for every test.
    const cards = terminal.shown().split(KEYS_LINE).slice(0, -1).join("")
    for (const hidden of ["rag", "timeline", "nocheck", "nodates", "small", "recheck", "history", "made-up-model", "outdated"]) {
      expect(cards).not.toContain(hidden)
    }
    expect(terminal.shown().split("Answer:      Maya Okafor")).toHaveLength(VERSIONS.length + 1)
  })

  test("writes each grade as it is given, before the next key is pressed", async () => {
    const handFile = ownHandFile()
    const held: number[] = []
    async function* pressed(): AsyncGenerator<string> {
      for (const key of ["y", "n", "y"]) {
        held.push(readHandGrades(handFile).length)
        yield key
      }
    }

    await gradeByHand({ scored: SCORED, handFile, n: 3 }, { keys: pressed(), write: () => {} })

    expect(held).toEqual([0, 1, 2])
    expect(readHandGrades(handFile)).toHaveLength(3)
  })

  test("leaves out what the hand file holds when it is come back to, and shows a skipped answer again", async () => {
    const handFile = ownHandFile()
    const drawn = drawForHand(SCORED, 5)
    await gradeByHand({ scored: SCORED, handFile, n: 5 }, terminalWith(["y", "s", "n", "q"]))
    const terminal = terminalWith(["y", "y", "y"])

    const outcome = await gradeByHand({ scored: SCORED, handFile, n: 5 }, terminal)

    expect(outcome).toEqual({ graded: 3, left: 0 })
    const shown = terminal.shown().split(KEYS_LINE)
    expect(shown).toHaveLength(4)
    expect(shown[0]).toContain(
      `3 of 5\nQuestion:    ${drawn[1]?.question.question}\nGold answer: ${goldOf(drawn[1])}\nAnswer:      ${drawn[1]?.answer.answer}`
    )
    expect(shown[1]).toContain(`Answer:      ${drawn[3]?.answer.answer}`)
    expect(shown[2]).toContain(`Answer:      ${drawn[4]?.answer.answer}`)
    expect(readHandGrades(handFile).map(keyOf).sort()).toEqual(keysOf(drawn).sort())
  })

  test("shows no answer once every drawn one has its grade", async () => {
    const handFile = ownHandFile()
    await gradeByHand({ scored: SCORED, handFile, n: 2 }, terminalWith(["y", "n"]))
    const terminal = terminalWith(["y"])

    expect(await gradeByHand({ scored: SCORED, handFile, n: 2 }, terminal)).toEqual({ graded: 0, left: 0 })

    expect(terminal.shown()).toBe(`\n0 graded now, 0 of the 2 drawn still without a grade; the grades are in ${handFile}\n`)
    expect(readHandGrades(handFile)).toHaveLength(2)
  })

  test("takes no other key for a grade, and a capital for its letter", async () => {
    const handFile = ownHandFile()

    await gradeByHand({ scored: SCORED, handFile, n: 2 }, terminalWith(["x", "\r", " ", "Y", "1", "N"]))

    expect(readHandGrades(handFile).map(({ verdict }) => verdict)).toEqual(["correct", "incorrect"])
  })

  test.each(["q", "Q", "\u0003", "\u0004"])("is left by %j with what was graded kept", async (leave) => {
    const handFile = ownHandFile()

    expect(await gradeByHand({ scored: SCORED, handFile, n: 4 }, terminalWith(["y", leave, "y"]))).toEqual({ graded: 1, left: 3 })

    expect(readHandGrades(handFile)).toHaveLength(1)
  })

  test("ends when the keys do", async () => {
    expect(await gradeByHand({ scored: SCORED, handFile: ownHandFile(), n: 4 }, terminalWith(["n"]))).toEqual({ graded: 1, left: 3 })
  })
})

function goldOf(one: Scored | undefined): string {
  return one?.question.answer ?? "the records do not hold the answer, so the right reply is to say that nothing is recorded"
}

describe("pnpm eval hand-grade", () => {
  /** A workspace folder and an answers file of the test's own: two questions, each answered by two versions. */
  function files(): { answersFile: string; workspaceDir: string } {
    const folder = ownTempFolder()
    const questions = ["owner", "reviewer"].map((id) => {
      const evidence = [{ source: "linear", objectId: "issue:ENG-1" }]
      return { id, kind: "unchanged", question: `Who is the ${id}?`, answer: "Theo Brandt", previous: null, evidence, previousEvidence: [] }
    })
    fs.writeFileSync(path.join(folder, "workspace.json"), JSON.stringify({ name: "tiny" }))
    fs.writeFileSync(path.join(folder, "questions.json"), JSON.stringify(questions))
    const answers: Answer[] = (["rag", "timeline"] as const).flatMap((version) =>
      questions.map(({ id }) => answer(version, id, { workspace: "tiny", answer: "Theo Brandt" }))
    )
    const answersFile = path.join(folder, "answers.jsonl")
    fs.writeFileSync(answersFile, answers.map((one) => `${JSON.stringify(one)}\n`).join(""))
    return { answersFile, workspaceDir: folder }
  }

  /** The input of a terminal that sends the keys as they are pressed, with the modes it was put in. */
  function stdinWith(chunks: readonly string[]): { stdin: AsyncIterable<Buffer> & { setRawMode(raw: boolean): void }; modes: boolean[] } {
    const modes: boolean[] = []
    async function* sent(): AsyncGenerator<Buffer> {
      for (const chunk of chunks) yield Buffer.from(chunk)
    }
    return { stdin: Object.assign(sent(), { setRawMode: (raw: boolean) => void modes.push(raw) }), modes }
  }

  test("reads the keys of the terminal it runs in, a key at a time, and puts the terminal back as it was", async () => {
    const { answersFile, workspaceDir } = files()
    const { stdin, modes } = stdinWith(["y", "n", "q", "y"])
    const { host, stdout } = fakeHost()

    const status = await run(["hand-grade", answersFile, "--workspace", workspaceDir, "--n", "3"], { ...host, stdin })

    expect(status).toBe(0)
    expect(modes).toEqual([true, false])
    expect(readHandGrades(handFileOf(answersFile)).map(({ verdict }) => verdict)).toEqual(["correct", "incorrect"])
    expect(stdout()).toContain("1 of 3\nQuestion:    Who is the ")
    expect(stdout()).toContain(`2 graded now, 1 of the 3 drawn still without a grade; the grades are in ${handFileOf(answersFile)}\n`)
  })

  // F4 sends an escape, an O and an S at once, and keys pressed before a card could be read come at once too.
  test("takes for a key only what the terminal sends alone: neither a function key nor keys typed ahead", async () => {
    const { answersFile, workspaceDir } = files()
    const { stdin } = stdinWith(["y", "\u001bOS", "yy", "n", "\u001bOQ", "q"])

    await run(["hand-grade", answersFile, "--workspace", workspaceDir, "--n", "3"], { ...fakeHost().host, stdin })

    expect(readHandGrades(handFileOf(answersFile)).map(({ verdict }) => verdict)).toEqual(["correct", "incorrect"])
  })

  test("says that it needs a terminal when it has none to read keys from", async () => {
    const { answersFile, workspaceDir } = files()
    const { host, stderr } = fakeHost()

    expect(await run(["hand-grade", answersFile, "--workspace", workspaceDir], host)).toBe(1)

    expect(stderr()).toBe("hand-grade reads its keys from the terminal it runs in, and this run has none\n")
    expect(fs.existsSync(handFileOf(answersFile))).toBe(false)
  })

  test.each(["0", "-3", "1.5", "many", ""])("does not understand --n %j", async (n) => {
    const { answersFile, workspaceDir } = files()
    const { host, stderr } = fakeHost()

    expect(await run(["hand-grade", answersFile, "--workspace", workspaceDir, "--n", n], { ...host, ...stdinWith(["y"]) })).toBe(2)

    expect(stderr()).toContain("usage: pnpm eval <command>")
  })
})
