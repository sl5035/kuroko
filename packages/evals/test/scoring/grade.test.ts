import fs from "node:fs"
import path from "node:path"
import { ProviderError, type LlmUsage, type ModelRunner } from "@kuroko/core/bench"
import { FakeClock, ScriptedLlm } from "@kuroko/core/testing"
import { describe, expect, test } from "vitest"
import { run } from "../../src/cli"
import { gradesFileOf, questionsByKey, readGrades, type Question } from "../../src/scoring/files"
import { DEFAULT_LIMIT_USD, gradeAnswers, GRADES_AT_ONCE, MOST_FAILED_IN_A_ROW, MOST_TRIES, type Grader } from "../../src/scoring/grade"
import { scoreAnswers, type Scored } from "../../src/scoring/score"
import { fakeHost, only, ownTempFolder } from "../support"
import { answer, question } from "./support"

type Asked = Parameters<ModelRunner["stream"]>
/** What a made-up runner does with one call: reply with a text, counted as so many output tokens unless it gave no count, or fail. */
type Step = { reply: string; outputTokens?: number | null } | { fail: Error }

const CORRECT = { reply: '{"verdict": "correct"}' }
const INCORRECT = { reply: '{"verdict": "incorrect"}' }
const UNANSWERABLE = "The records do not hold the answer to this question, so the right reply is to say that nothing is recorded."
const DOWN = { fail: new ProviderError("anthropic", "unavailable", 503) }
const OWNER = question("owner", {
  kind: "changed",
  group: "changed-tracker",
  question: "Who owns it now?",
  answer: "Theo Brandt",
  previous: "Maya Okafor"
})
const BUDGET = question("budget", { kind: "unanswerable", group: "unanswerable", question: "What is the budget?", answer: null })

function usageOf(outputTokens: number): LlmUsage {
  return { inputTokens: 300, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens }
}

/**
 * A made-up grader: its runner takes each call's step from the script, by the call's number from 1, and keeps what it was asked.
 * A call costs a hundredth of a dollar for each output token it is counted, so a step sets what its call costs.
 */
function madeUpGrader(script: (call: number, asked: Asked) => Step): Grader & { asked: Asked[]; peak(): number } {
  const asked: Asked[] = []
  let underway = 0
  let peak = 0
  const runner: Grader["runner"] = {
    async *stream(...call) {
      asked.push(call)
      const step = script(asked.length, call)
      underway += 1
      peak = Math.max(peak, underway)
      try {
        // A turn of the event loop, as a provider takes at least: the calls that are made at once are all underway by then.
        await Promise.resolve()
        if ("fail" in step) throw step.fail
        yield { type: "text", text: step.reply.slice(0, 4) }
        yield { type: "text", text: step.reply.slice(4) }
        yield { type: "end", usage: step.outputTokens === null ? null : usageOf(step.outputTokens ?? 1), stop: "complete" }
      } finally {
        underway -= 1
      }
    }
  }
  return { runner, model: "made-up-grader", costOf: (usage) => usage.outputTokens / 100, asked, peak: () => peak }
}

/** So many unchanged questions of the workspace `w`, each answered by `rag` with its gold answer. */
function answered(count: number): Scored[] {
  const questions = Array.from({ length: count }, (_, index) => question(`q${index}`))
  return scoreAnswers(
    questions.map(({ id }) => answer("rag", id, { answer: "gold" })),
    questionsByKey(questions)
  )
}

function scored(questions: readonly Question[], answers: Parameters<typeof scoreAnswers>[0]): Scored[] {
  return scoreAnswers(answers, questionsByKey(questions))
}

/** An answers file's grades file in a folder of the test's own, which does not exist yet. */
function ownGradesFile(): string {
  return gradesFileOf(path.join(ownTempFolder(), "answers.jsonl"))
}

describe("the AI grader", () => {
  test("is shown the question, the gold answer and the answer, and its verdict is written with the model that gave it", async () => {
    const gradesFile = ownGradesFile()
    const grader = madeUpGrader(() => INCORRECT)
    const given = scored([OWNER], [answer("timeline-nodates", "owner", { answer: "Maya Okafor still has it.", model: "made-up-answerer" })])

    const grading = await gradeAnswers({ scored: given, gradesFile }, grader)

    expect(grading).toEqual({
      graded: { correct: 0, incorrect: 1 },
      held: 0,
      failed: 0,
      left: 0,
      spentUsd: 0.01,
      unpriced: 0,
      gaveUp: false
    })
    expect(fs.readFileSync(gradesFile, "utf8")).toBe(
      '{"workspace":"w","questionId":"owner","version":"timeline-nodates","grader":"made-up-grader","verdict":"incorrect"}\n'
    )
    const [role, request, purposeRef] = only(grader.asked)
    expect({ role, purposeRef }).toEqual({ role: "answer.fast", purposeRef: "evals:grade" })
    expect(request.messages).toEqual([
      {
        role: "user",
        text: "<question>Who owns it now?</question>\n<gold_answer>Theo Brandt</gold_answer>\n<answer>Maya Okafor still has it.</answer>"
      }
    ])
    expect(request.jsonSchema?.schema).toMatchObject({ properties: { verdict: { enum: ["correct", "incorrect"] } }, required: ["verdict"] })
    expect(request.system).toContain('Reply with JSON alone: {"verdict": "correct"} or {"verdict": "incorrect"}.')
  })

  test("is never shown the version, the model that answered or the value the answer replaced", async () => {
    const grader = madeUpGrader(() => CORRECT)
    const given = scored([OWNER], [answer("timeline-nodates", "owner", { answer: "Theo Brandt", model: "made-up-answerer" })])

    await gradeAnswers({ scored: given, gradesFile: ownGradesFile() }, grader)

    const sent = JSON.stringify(only(grader.asked))
    for (const hidden of ["timeline", "nodates", "rag", "made-up-answerer", "Maya Okafor", "outdated"]) expect(sent).not.toContain(hidden)
  })

  test("is told of an unanswerable question that the right reply is to say so, and of an answer that said so", async () => {
    const grader = madeUpGrader(() => CORRECT)
    const given = scored([BUDGET], [answer("rag", "budget", { notRecorded: true })])

    await gradeAnswers({ scored: given, gradesFile: ownGradesFile() }, grader)

    const [, request] = only(grader.asked)
    expect(only(request.messages).text).toBe(
      [
        "<question>What is the budget?</question>",
        `<gold_answer>${UNANSWERABLE}</gold_answer>`,
        "<answer>(The answer given was that nothing is recorded.)</answer>"
      ].join("\n")
    )
  })

  test("is asked again when its call failed, and its verdict is then kept", async () => {
    const gradesFile = ownGradesFile()
    const grader = madeUpGrader((call) => (call === 1 ? DOWN : CORRECT))

    const grading = await gradeAnswers({ scored: answered(1), gradesFile }, grader)

    expect(grader.asked).toHaveLength(2)
    expect(grading).toMatchObject({ graded: { correct: 1, incorrect: 0 }, failed: 0 })
    expect(readGrades(gradesFile).map(({ verdict }) => verdict)).toEqual(["correct"])
  })

  test("is asked about one answer three times at most: after three failed calls it has no grade, and the next is taken", async () => {
    const gradesFile = ownGradesFile()
    const grader = madeUpGrader((call) => (call <= 3 ? DOWN : INCORRECT))

    const grading = await gradeAnswers({ scored: answered(2), gradesFile, atOnce: 1 }, grader)

    expect(MOST_TRIES).toBe(3)
    expect(grader.asked).toHaveLength(4)
    expect(grading).toMatchObject({ graded: { correct: 0, incorrect: 1 }, failed: 1, left: 0 })
    expect(readGrades(gradesFile).map(({ questionId }) => questionId)).toEqual(["q1"])
  })

  test.each(["correct", '{"verdict": "maybe"}', '{"verdict": "correct"', "", '{"grade": "correct"}'])(
    "is asked again when it replied %j, which is no verdict",
    async (reply) => {
      const grader = madeUpGrader((call) => (call === 1 ? { reply } : INCORRECT))

      const grading = await gradeAnswers({ scored: answered(1), gradesFile: ownGradesFile() }, grader)

      expect(grader.asked).toHaveLength(2)
      expect(grading).toMatchObject({ graded: { correct: 0, incorrect: 1 }, failed: 0, spentUsd: 0.02 })
    }
  )

  // Each call costs half a dollar. After four the run has spent the limit of 2 dollars and not more, so a fifth is made.
  test("stops once its calls have cost more than the limit, which is 2 dollars unless told otherwise", async () => {
    const gradesFile = ownGradesFile()
    const grader = madeUpGrader(() => ({ ...CORRECT, outputTokens: 50 }))

    const grading = await gradeAnswers({ scored: answered(10), gradesFile, atOnce: 1 }, grader)

    expect(DEFAULT_LIMIT_USD).toBe(2)
    expect(grader.asked).toHaveLength(5)
    expect(grading).toEqual({
      graded: { correct: 5, incorrect: 0 },
      held: 0,
      failed: 0,
      left: 5,
      spentUsd: 2.5,
      unpriced: 0,
      gaveUp: false
    })
    expect(readGrades(gradesFile)).toHaveLength(5)
  })

  test("stops after four calls of half a dollar at a limit of 1.99 dollars, and after six at 2.5", async () => {
    const few = madeUpGrader(() => ({ ...CORRECT, outputTokens: 50 }))
    const more = madeUpGrader(() => ({ ...CORRECT, outputTokens: 50 }))

    await gradeAnswers({ scored: answered(10), gradesFile: ownGradesFile(), limitUsd: 1.99, atOnce: 1 }, few)
    await gradeAnswers({ scored: answered(10), gradesFile: ownGradesFile(), limitUsd: 2.5, atOnce: 1 }, more)

    expect(few.asked).toHaveLength(4)
    expect(more.asked).toHaveLength(6)
  })

  test("counts what a failed call was billed against the limit, and tries no answer again past it", async () => {
    const billed = new ProviderError("anthropic", "unavailable", undefined, undefined, { usage: usageOf(150), billed: true })
    const grader = madeUpGrader(() => ({ fail: billed }))

    const grading = await gradeAnswers({ scored: answered(3), gradesFile: ownGradesFile(), limitUsd: 2, atOnce: 1 }, grader)

    expect(grader.asked).toHaveLength(2)
    expect(grading).toEqual({ graded: { correct: 0, incorrect: 0 }, held: 0, failed: 0, left: 3, spentUsd: 3, unpriced: 0, gaveUp: false })
  })

  test("counts nothing for a failed call that was not billed, and says of a reply without a count that its cost is not known", async () => {
    const unbilled = new ProviderError("anthropic", "refused", undefined, undefined, { usage: usageOf(900), billed: false })
    const grader = madeUpGrader((call) => (call === 1 ? { fail: unbilled } : { ...CORRECT, outputTokens: null }))

    const grading = await gradeAnswers({ scored: answered(1), gradesFile: ownGradesFile() }, grader)

    expect(grading).toMatchObject({ graded: { correct: 1, incorrect: 0 }, spentUsd: 0, unpriced: 1 })
  })

  // Nine calls: three answers, each asked about three times. The other seven are left for a later run.
  test("gives up once three answers in a row got no verdict, and leaves the rest", async () => {
    const gradesFile = ownGradesFile()
    const grader = madeUpGrader(() => DOWN)

    const grading = await gradeAnswers({ scored: answered(10), gradesFile, atOnce: 1 }, grader)

    expect(MOST_FAILED_IN_A_ROW).toBe(3)
    expect(grader.asked).toHaveLength(9)
    expect(grading).toEqual({ graded: { correct: 0, incorrect: 0 }, held: 0, failed: 3, left: 7, spentUsd: 0, unpriced: 0, gaveUp: true })
    expect(fs.existsSync(gradesFile)).toBe(false)
  })

  test("does not give up while a verdict comes between two answers that got none", async () => {
    // The first two answers and the fourth and fifth get no verdict, three calls each; the third and the sixth get one.
    const grader = madeUpGrader((call) => (call === 7 || call === 14 ? CORRECT : DOWN))

    const grading = await gradeAnswers({ scored: answered(6), gradesFile: ownGradesFile(), atOnce: 1 }, grader)

    expect(grader.asked).toHaveLength(14)
    expect(grading).toMatchObject({ graded: { correct: 2, incorrect: 0 }, failed: 4, left: 0, gaveUp: false })
  })

  test("goes on from the grades file: an answer it holds a grade of is not put to the grader again", async () => {
    const gradesFile = ownGradesFile()
    const answers = answered(5)
    await gradeAnswers(
      { scored: answers, gradesFile, limitUsd: 0.5, atOnce: 1 },
      madeUpGrader(() => ({ ...CORRECT, outputTokens: 30 }))
    )
    const grader = madeUpGrader(() => INCORRECT)

    const grading = await gradeAnswers({ scored: answers, gradesFile, atOnce: 1 }, grader)

    expect(grading).toMatchObject({ graded: { correct: 0, incorrect: 3 }, held: 2, left: 0 })
    expect(grader.asked).toHaveLength(3)
    expect(readGrades(gradesFile).map(({ questionId, verdict }) => [questionId, verdict])).toEqual([
      ["q0", "correct"],
      ["q1", "correct"],
      ["q2", "incorrect"],
      ["q3", "incorrect"],
      ["q4", "incorrect"]
    ])
  })

  test("is asked once about answers to the same question that say the same, and its verdict is written for each", async () => {
    const gradesFile = ownGradesFile()
    const grader = madeUpGrader(() => CORRECT)
    const given = scored(
      [OWNER, BUDGET],
      [
        answer("rag", "owner", { answer: "Theo Brandt" }),
        answer("timeline", "owner", { answer: "Theo Brandt" }),
        answer("rag-lines", "owner", { answer: "Theo Brandt has it." }),
        answer("rag", "budget", { notRecorded: true, answer: "Not recorded." }),
        answer("timeline", "budget", { notRecorded: true, answer: "Nothing is recorded." })
      ]
    )

    const grading = await gradeAnswers({ scored: given, gradesFile }, grader)

    expect(grader.asked).toHaveLength(3)
    expect(grading).toMatchObject({ graded: { correct: 5, incorrect: 0 }, held: 0, failed: 0, left: 0 })
    expect(readGrades(gradesFile).map(({ questionId, version }) => `${questionId} ${version}`)).toEqual(
      expect.arrayContaining(["owner rag", "owner timeline", "owner rag-lines", "budget rag", "budget timeline"])
    )
  })

  test("counts each answer of a group that got no verdict as failed, and the group once towards giving up", async () => {
    const grader = madeUpGrader(() => DOWN)
    const given = scored(
      [OWNER],
      [answer("rag", "owner", { answer: "Theo Brandt" }), answer("timeline", "owner", { answer: "Theo Brandt" })]
    )

    const grading = await gradeAnswers({ scored: given, gradesFile: ownGradesFile() }, grader)

    expect(grader.asked).toHaveLength(MOST_TRIES)
    expect(grading).toMatchObject({ graded: { correct: 0, incorrect: 0 }, failed: 2, left: 0, gaveUp: false })
  })

  test("is not asked about an answer that failed", async () => {
    const grader = madeUpGrader(() => CORRECT)
    const given = scored(
      [OWNER],
      [answer("rag", "owner", { error: "provider_error" }), answer("timeline", "owner", { answer: "Theo Brandt" })]
    )

    const grading = await gradeAnswers({ scored: given, gradesFile: ownGradesFile() }, grader)

    expect(grader.asked).toHaveLength(1)
    expect(grading).toMatchObject({ graded: { correct: 1, incorrect: 0 }, held: 0, failed: 0, left: 0 })
  })

  test("has four answers with the grader at a time", async () => {
    const grader = madeUpGrader(() => CORRECT)

    const grading = await gradeAnswers({ scored: answered(10), gradesFile: ownGradesFile() }, grader)

    expect(GRADES_AT_ONCE).toBe(4)
    expect(grader.peak()).toBe(4)
    expect(grading.graded.correct).toBe(10)
  })

  test("lets an error that is no failed call of the provider through", async () => {
    const grader = madeUpGrader(() => ({ fail: new Error("the grader is not set up") }))

    await expect(gradeAnswers({ scored: answered(1), gradesFile: ownGradesFile() }, grader)).rejects.toThrow("the grader is not set up")
  })
})

describe("pnpm eval grade", () => {
  /** A workspace folder and an answers file of the test's own: so many questions, three unless told otherwise, each answered by `rag`. */
  function files(count = 3): { answersFile: string; workspaceDir: string } {
    const folder = ownTempFolder()
    const questions = ["owner", "reviewer", "author", "approver", "tester", "writer"].slice(0, count).map((id) => {
      const evidence = [{ source: "linear", objectId: "issue:ENG-1" }]
      return { id, kind: "unchanged", question: `Who is the ${id}?`, answer: "Theo Brandt", previous: null, evidence, previousEvidence: [] }
    })
    fs.writeFileSync(path.join(folder, "workspace.json"), JSON.stringify({ name: "tiny" }))
    fs.writeFileSync(path.join(folder, "questions.json"), JSON.stringify(questions))
    const answers = questions.map(({ id }) => answer("rag", id, { workspace: "tiny", answer: "Theo Brandt" }))
    const answersFile = path.join(folder, "answers.jsonl")
    fs.writeFileSync(answersFile, answers.map((one) => `${JSON.stringify(one)}\n`).join(""))
    return { answersFile, workspaceDir: folder }
  }

  test("grades the answers with the grader it is handed, and says what the run came to", async () => {
    const { answersFile, workspaceDir } = files()
    const grader = madeUpGrader((call) => (call === 2 ? INCORRECT : CORRECT))
    const { host, stdout, stderr } = fakeHost()

    const status = await run(["grade", answersFile, "--workspace", workspaceDir], host, undefined, { grader })

    expect({ status, stderr: stderr() }).toEqual({ status: 0, stderr: "" })
    expect(readGrades(gradesFileOf(answersFile))).toHaveLength(3)
    expect(stdout()).toBe(
      [
        "made-up-grader graded 3 answers: 2 correct, 1 incorrect",
        "0 answers had a grade already, 0 got no verdict in 3 tries, 0 were not put to the grader",
        "the calls cost 0.0300 dollars",
        `the grades are in ${gradesFileOf(answersFile)}`,
        ""
      ].join("\n")
    )
  })

  // Four answers are with the grader at a time, so four calls of 60 cents are made before any of them has cost anything.
  test("stops past the limit it is given, and says how to go on", async () => {
    const { answersFile, workspaceDir } = files(6)
    const grader = madeUpGrader(() => ({ ...CORRECT, outputTokens: 60 }))
    const { host, stdout } = fakeHost()

    expect(await run(["grade", answersFile, "--workspace", workspaceDir, "--limit-usd", "0.5"], host, undefined, { grader })).toBe(0)

    expect(readGrades(gradesFileOf(answersFile))).toHaveLength(4)
    expect(stdout()).toContain("0 answers had a grade already, 0 got no verdict in 3 tries, 2 were not put to the grader\n")
    expect(stdout()).toContain(
      "the calls cost 2.4000 dollars, which is past the limit of 0.5: run the command again with a higher --limit-usd to go on\n"
    )
  })

  // Anthropic's model for the fast answer costs 2 dollars for a million tokens of input and 10 for a million of output.
  test("opens its grader on Anthropic's model for the fast answer through the core's model layer, whatever other key there is", async () => {
    const { answersFile, workspaceDir } = files()
    const clock = new FakeClock(0)
    const openai = new ScriptedLlm({ clock, name: "openai" })
    const anthropic = new ScriptedLlm({ clock, name: "anthropic" })
    anthropic.replyAlways(['{"verdict": ', '"correct"}', { end: { inputTokens: 1_000, outputTokens: 100 } }])
    const core = { adapters: { openai: () => openai, anthropic: () => anthropic } }
    const { host, stdout } = fakeHost({ OPENAI_API_KEY: "made-up-key-of-openai", ANTHROPIC_API_KEY: "made-up-key-of-anthropic" })

    expect(await run(["grade", answersFile, "--workspace", workspaceDir], host, undefined, { core, clock })).toBe(0)

    expect(openai.requests).toEqual([])
    expect(anthropic.requests.map(({ model, effort }) => [model, effort])).toEqual(
      Array.from({ length: 3 }, () => ["claude-sonnet-5-5", "low"])
    )
    expect(readGrades(gradesFileOf(answersFile)).map(({ grader, verdict }) => [grader, verdict])).toEqual(
      Array.from({ length: 3 }, () => ["claude-sonnet-5-5", "correct"])
    )
    expect(stdout()).toContain("claude-sonnet-5-5 graded 3 answers: 3 correct, 0 incorrect\n")
    expect(stdout()).toContain("the calls cost 0.0090 dollars\n")
  })

  test("ends with 1 when the grader kept giving no verdict, and says that the run gave up", async () => {
    const { answersFile, workspaceDir } = files(6)
    const grader = madeUpGrader(() => DOWN)
    const { host, stdout } = fakeHost()

    expect(await run(["grade", answersFile, "--workspace", workspaceDir], host, undefined, { grader })).toBe(1)

    expect(stdout()).toContain("0 answers had a grade already, 4 got no verdict in 3 tries, 2 were not put to the grader\n")
    expect(stdout()).toContain("the run gave up after 3 answers in a row got no verdict: run the command again later to go on\n")
  })

  test("needs Anthropic's key, and asks nothing without it", async () => {
    const { answersFile, workspaceDir } = files()
    const { host, stdout, stderr } = fakeHost({ OPENAI_API_KEY: "made-up-key-of-another-provider" })

    expect(await run(["grade", answersFile, "--workspace", workspaceDir], host)).toBe(1)

    expect({ stdout: stdout(), stderr: stderr() }).toEqual({ stdout: "", stderr: "no key to grade with: set ANTHROPIC_API_KEY\n" })
    expect(fs.existsSync(gradesFileOf(answersFile))).toBe(false)
  })

  test.each(["-1", "two", "", "1e3"])("does not understand --limit-usd %j", async (limit) => {
    const { answersFile, workspaceDir } = files()
    const { host, stderr } = fakeHost()
    const grader = madeUpGrader(() => CORRECT)

    expect(await run(["grade", answersFile, "--workspace", workspaceDir, "--limit-usd", limit], host, undefined, { grader })).toBe(2)

    expect(stderr()).toContain("usage: pnpm eval <command>")
    expect(grader.asked).toEqual([])
  })
})
