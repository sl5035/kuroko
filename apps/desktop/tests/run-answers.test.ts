import { describe, expect, it } from "vitest"
import { RunAnswers } from "../src/main/answers/runAnswers"

const TICKET = "https://linear.example/issue/ENG-101"
const THREAD = "https://slack.example/archives/C01/p1792492500000000"
/** A ticket and a thread as an answer's citations name them, and as the shell keeps them: the address, and the source it is from. */
const OF_TICKET = { url: TICKET, source: "linear" }
const OF_THREAD = { url: THREAD, source: "slack" }

/** The answers of a run in which the app asked for each of these, and the core said of each that it cites the ticket and the thread. */
function citingBoth(...answerIds: string[]): RunAnswers {
  const answers = new RunAnswers()
  for (const answerId of answerIds) {
    answers.asked(answerId)
    answers.cited(answerId, [
      { n: 1, ...OF_TICKET },
      { n: 2, ...OF_THREAD }
    ])
  }
  return answers
}

/** The addresses kept of an answer's two sources, in the order of their numbers. */
function keptOf(answers: RunAnswers, answerId: string): Array<{ url: string; source: string } | null> {
  return [answers.sourceOf(answerId, 1), answers.sourceOf(answerId, 2)]
}

describe("the answers of this run", () => {
  it("are listed by their ids, in the order the app asked for them, each one once", () => {
    const answers = new RunAnswers()
    expect(answers.ids()).toEqual([])

    answers.asked("a1")
    answers.asked("a2")
    answers.asked("a1")

    expect(answers.ids()).toEqual(["a1", "a2"])
  })

  it("keep the address of each source the core says an answer cites, by the source's number", () => {
    const answers = new RunAnswers()
    answers.asked("a1")

    answers.cited("a1", [{ n: 1, ...OF_TICKET }])
    // Each time the core tells of an answer's sources it tells of all of them so far.
    answers.cited("a1", [
      { n: 1, ...OF_TICKET },
      { n: 2, ...OF_THREAD }
    ])

    expect(answers.sourceOf("a1", 1)).toEqual(OF_TICKET)
    expect(answers.sourceOf("a1", 2)).toEqual(OF_THREAD)
  })

  it("keep the source of each citation with its address, since what an address leads to depends on it", () => {
    const answers = new RunAnswers()
    answers.asked("a1")
    const file = { url: "file:///Users/someone/Notes/Weekly%20plan.md", source: "localfs" }

    answers.cited("a1", [
      { n: 1, ...OF_TICKET },
      { n: 2, ...file }
    ])

    expect(answers.sourceOf("a1", 1)).toEqual({ url: TICKET, source: "linear" })
    expect(answers.sourceOf("a1", 2)).toEqual({ url: "file:///Users/someone/Notes/Weekly%20plan.md", source: "localfs" })
  })

  it("have no address for a source that has none, for a number the answer does not cite, or for another answer", () => {
    const answers = new RunAnswers()
    answers.asked("a1")
    answers.asked("a2")
    answers.cited("a1", [
      { n: 1, ...OF_TICKET },
      { n: 2, url: null, source: "linear" }
    ])

    expect(answers.sourceOf("a1", 2)).toBeNull()
    expect(answers.sourceOf("a1", 3)).toBeNull()
    expect(answers.sourceOf("a2", 1)).toBeNull()
    expect(answers.sourceOf("never-asked", 1)).toBeNull()
  })

  // The core tells every client that listens of every answer, so the shell hears of what the command line asks as well.
  it("let go of an answer the core no longer has: it is listed no more, no source of it is opened, and the others stay", () => {
    const answers = new RunAnswers()
    for (const answerId of ["a1", "a2"]) {
      answers.asked(answerId)
      answers.cited(answerId, [{ n: 1, ...OF_TICKET }])
    }

    answers.forget("a1")
    answers.forget("a9")

    expect(answers.ids()).toEqual(["a2"])
    expect(answers.sourceOf("a1", 1)).toBeNull()
    expect(answers.sourceOf("a2", 1)).toEqual(OF_TICKET)
    // What the core says of it afterwards was overtaken: the app has not asked for an answer of that id.
    answers.cited("a1", [{ n: 1, ...OF_THREAD }])
    expect(answers.sourceOf("a1", 1)).toBeNull()
  })

  // The core keeps an answer whose lines it erased, and goes on naming what it cited: the deleted source can be any of it.
  it.each([
    ["that lost its lines to a source that was deleted", "cited"],
    ["whose core died under it before a line was stored", "failed"]
  ] as const)("keep no address of an answer %s, once it is read back with no line, and list it still", (_which, state) => {
    const answers = citingBoth("a1", "a2")

    answers.readBack({ answerId: "a1", state, lines: [] })

    expect(keptOf(answers, "a1")).toEqual([null, null])
    expect(keptOf(answers, "a2")).toEqual([OF_TICKET, OF_THREAD])
    expect(answers.ids()).toEqual(["a1", "a2"])
  })

  it("keep every address of an answer that is read back with its lines, whichever of them cites which source", () => {
    const answers = citingBoth("a1", "a2")

    answers.readBack({ answerId: "a1", state: "cited", lines: [{ citations: [2] }, { citations: [] }, { citations: [2, 1] }] })
    answers.readBack({ answerId: "a2", state: "cited", lines: [{ citations: [1, 2] }] })

    expect(keptOf(answers, "a1")).toEqual([OF_TICKET, OF_THREAD])
    expect(keptOf(answers, "a2")).toEqual([OF_TICKET, OF_THREAD])
  })

  it("keep the address of the one source an answer still cites when it is read back citing one of two, and not the other's", () => {
    const answers = citingBoth("a1", "a2")

    answers.readBack({ answerId: "a1", state: "cited", lines: [{ citations: [2] }] })
    answers.readBack({ answerId: "a2", state: "cited", lines: [{ citations: [1] }] })

    expect(keptOf(answers, "a1")).toEqual([null, OF_THREAD])
    expect(keptOf(answers, "a2")).toEqual([OF_TICKET, null])
  })

  // An answer's lines are stored when it ends: one that is still worked out is read back with none, and cites what was told.
  it("keep what the core told of an answer that is still worked out, though it is read back with no line", () => {
    const answers = citingBoth("a1")

    answers.readBack({ answerId: "a1", state: "running", lines: [] })

    expect(keptOf(answers, "a1")).toEqual([OF_TICKET, OF_THREAD])
  })

  // The core names an answer as it loses its lines or as it goes, and never one that keeps them.
  it("keep no address of an answer the core says changed, whether the app asked for it or only heard of it, and list it still", () => {
    const answers = citingBoth("a1", "a2")
    answers.cited("a3", [{ n: 1, ...OF_TICKET }])

    answers.changed(["a1", "a3"])
    expect(answers.ids()).toEqual(["a1", "a2"])
    // An answer is heard of before the app is told its id, so one only heard of can turn out to be the app's own.
    answers.asked("a3")

    expect(keptOf(answers, "a1")).toEqual([null, null])
    expect(keptOf(answers, "a2")).toEqual([OF_TICKET, OF_THREAD])
    expect(answers.sourceOf("a3", 1)).toBeNull()
    expect(answers.ids()).toEqual(["a1", "a2", "a3"])
  })

  it.each([
    ["read back", (answers: RunAnswers) => answers.readBack({ answerId: "never-heard-of", state: "cited", lines: [{ citations: [1] }] })],
    ["said to have changed", (answers: RunAnswers) => answers.changed(["never-heard-of"])]
  ])("take up no answer for being %s: one they hold nothing of takes the place of none they heard of", (_how, tell) => {
    const answers = new RunAnswers()
    answers.cited("first", [{ n: 1, ...OF_TICKET }])
    for (let heard = 1; heard <= 19; heard++) answers.cited(`elsewhere-${heard}`, [{ n: 1, ...OF_THREAD }])

    tell(answers)
    // The twentieth answer heard of is told of once more: were the one told of held too, the first would go for it.
    answers.cited("elsewhere-19", [{ n: 1, ...OF_THREAD }])
    answers.asked("first")

    expect(answers.sourceOf("first", 1)).toEqual(OF_TICKET)
    expect(answers.ids()).toEqual(["first"])
  })

  it("say which of some answers the app asked for: not one it only heard of, and not one it has let go of", () => {
    const answers = new RunAnswers()
    for (const answerId of ["a1", "a2", "a3"]) answers.asked(answerId)
    answers.cited("elsewhere", [{ n: 1, ...OF_TICKET }])
    answers.forget("a2")

    expect(answers.askedAmong(["a3", "elsewhere", "a2", "a9", "a1"])).toEqual(["a3", "a1"])
    expect(answers.askedAmong([])).toEqual([])
  })

  it("neither list nor open the sources of an answer the app did not ask for", () => {
    const answers = new RunAnswers()

    answers.cited("asked-elsewhere", [{ n: 1, ...OF_TICKET }])

    expect(answers.ids()).toEqual([])
    expect(answers.sourceOf("asked-elsewhere", 1)).toBeNull()
  })

  // A window may read back any answer by its id, also one the core's other clients asked for.
  it("neither list nor open the sources of an answer the app did not ask for, though a window reads it back", () => {
    const answers = new RunAnswers()
    answers.cited("asked-elsewhere", [{ n: 1, ...OF_TICKET }])

    answers.readBack({ answerId: "asked-elsewhere", state: "cited", lines: [{ citations: [1] }] })

    expect(answers.ids()).toEqual([])
    expect(answers.sourceOf("asked-elsewhere", 1)).toBeNull()
  })

  // An event can be heard before the call that asked the question has been answered with the answer's id.
  it("keep what the core said of an answer before the app was told the answer's id", () => {
    const answers = new RunAnswers()

    answers.cited("a1", [{ n: 1, ...OF_TICKET }])
    answers.asked("a1")

    expect(answers.ids()).toEqual(["a1"])
    expect(answers.sourceOf("a1", 1)).toEqual(OF_TICKET)
  })

  it("are the last hundred: the hundred-and-first takes the place of the first, sources and all", () => {
    const answers = new RunAnswers()
    for (let asked = 1; asked <= 100; asked++) {
      answers.asked(`a${asked}`)
      answers.cited(`a${asked}`, [{ n: 1, ...OF_TICKET }])
    }
    expect(answers.ids()).toHaveLength(100)
    expect(answers.ids()[0]).toBe("a1")
    expect(answers.sourceOf("a1", 1)).toEqual(OF_TICKET)

    answers.asked("a101")

    expect(answers.ids()).toHaveLength(100)
    expect(answers.ids()[0]).toBe("a2")
    expect(answers.ids().at(-1)).toBe("a101")
    expect(answers.sourceOf("a1", 1)).toBeNull()
    expect(answers.sourceOf("a2", 1)).toEqual(OF_TICKET)
  })

  // The command line asks the same core, and the shell hears of each of its answers: they take no place of the app's own.
  it("keep the answers the app asked for, sources and all, however many answers of other clients are heard of since", () => {
    const answers = new RunAnswers()
    answers.asked("mine")
    answers.cited("mine", [{ n: 1, ...OF_TICKET }])

    for (let heard = 1; heard <= 100; heard++) answers.cited(`elsewhere-${heard}`, [{ n: 1, ...OF_THREAD }])

    expect(answers.ids()).toEqual(["mine"])
    expect(answers.sourceOf("mine", 1)).toEqual(OF_TICKET)
  })

  // An answer is heard of before it is known as the app's own for a moment only, so few of those are kept.
  it("keep twenty answers the app has not asked for: the twenty-first takes the place of the one heard of first", () => {
    /** The address kept of an answer that was told of before `others` more were, once the app turns out to have asked for it. */
    const keptOfTheFirst = (others: number): { url: string; source: string } | null => {
      const answers = new RunAnswers()
      answers.cited("first", [{ n: 1, ...OF_TICKET }])
      for (let heard = 1; heard <= others; heard++) answers.cited(`elsewhere-${heard}`, [{ n: 1, ...OF_THREAD }])
      answers.asked("first")
      return answers.sourceOf("first", 1)
    }

    expect(keptOfTheFirst(19)).toEqual(OF_TICKET)
    expect(keptOfTheFirst(20)).toBeNull()
  })
})
