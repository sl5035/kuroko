import fs from "node:fs"
import { seededRandom, type Random } from "@kuroko/core/bench"
import { GROUPS, keyOf, readHandGrades, VERSIONS, type HandGrade } from "./files"
import type { Scored } from "./score"

/** The terminal a grading by hand runs in: what its keys send, a key that is pressed alone at a time, and what is shown. */
export interface GradingTerminal {
  keys: AsyncIterable<string>
  write(text: string): void
}

/** A terminal's input, as Node's `process.stdin` is one: what was typed, in pieces, and key by key once it is put in raw mode. */
export interface KeyInput extends AsyncIterable<{ toString(): string }> {
  setRawMode?(raw: boolean): unknown
}

/** What a sitting came to: the grades given in it, and the answers of the draw that still have none. */
export interface HandGrading {
  graded: number
  left: number
}

/** How many answers are drawn for grading by hand unless told otherwise. */
export const DEFAULT_HAND_GRADES = 100
/** The seed the draw and its order are fixed by. */
export const HAND_GRADE_SEED = 20_261_207

const KEYS = "y correct   n incorrect   s skip   q save and leave"
const UNANSWERABLE = "the records do not hold the answer, so the right reply is to say that nothing is recorded"
const SAID_NOT_RECORDED = "said: not recorded"
const VERDICT_OF_KEY: Readonly<Record<string, HandGrade["verdict"]>> = { y: "correct", n: "incorrect" }
const SKIP = "s"
const SKIPPED = "skipped"
// Leaving is `q`, and what a terminal that hands every key on sends for Ctrl-C and Ctrl-D.
const LEAVE: ReadonlySet<string> = new Set(["q", "\u0003", "\u0004"])

/**
 * Draws `n` of the answers that did not fail, spread evenly over the versions and the groups, in an order fixed by the seed. Each turn
 * takes one more answer of every version and group that still has one, so a draw of more holds every answer of a draw of fewer.
 */
export function drawForHand(scored: readonly Scored[], n: number, seed: number = HAND_GRADE_SEED): Scored[] {
  const random = seededRandom(seed)
  // Sorted first, so that the draw rests on what the file holds and not on the order of its lines.
  const sorted = scored.filter(({ answer }) => answer.error === null).sort((a, b) => inOrder(keyOf(a.answer), keyOf(b.answer)))
  const cells = VERSIONS.flatMap((version) => GROUPS.map((group) => ({ version, group })))
    .map(({ version, group }) =>
      shuffled(
        sorted.filter(({ answer, question }) => answer.version === version && question.group === group),
        random
      )
    )
    .filter((cell) => cell.length > 0)
  const drawn: Scored[] = []
  for (let turn = 0; cells.some((cell) => cell.length > turn); turn += 1) {
    // In another order every turn, so that the turn the draw ends in favours no version and no group.
    drawn.push(...shuffled(cells, random).flatMap((cell) => cell.slice(turn, turn + 1)))
  }
  return shuffled(drawn.slice(0, n), random)
}

/**
 * Shows the drawn answers that have no grade in the hand file yet, one at a time, and appends each grade to the file as it is given.
 * An answer is shown with its question and the gold answer, and with nothing of its version or of what any other grader made of it.
 * The answers are those of `listed`, in its order, where it is given, and otherwise the draw of `n` spread evenly.
 */
export async function gradeByHand(
  {
    scored,
    handFile,
    n = DEFAULT_HAND_GRADES,
    seed = HAND_GRADE_SEED,
    listed
  }: { scored: readonly Scored[]; handFile: string; n?: number; seed?: number; listed?: readonly Scored[] },
  terminal: GradingTerminal
): Promise<HandGrading> {
  const held = new Set(readHandGrades(handFile).map(keyOf))
  const drawn = listed ?? drawForHand(scored, n, seed)
  const open = drawn.filter(({ answer }) => !held.has(keyOf(answer)))
  const keys = terminal.keys[Symbol.asyncIterator]()
  let graded = 0
  try {
    for (const [index, one] of open.entries()) {
      terminal.write(cardOf(one, drawn.length - open.length + index + 1, drawn.length))
      const key = await pressed(keys)
      if (key === undefined) break
      const verdict = VERDICT_OF_KEY[key]
      // A terminal that hands every key on shows none of them, so what the key was taken for is said.
      terminal.write(`${verdict ?? SKIPPED}\n`)
      if (verdict === undefined) continue
      const { workspace, questionId, version } = one.answer
      const grade: HandGrade = { workspace, questionId, version, verdict }
      fs.appendFileSync(handFile, `${JSON.stringify(grade)}\n`)
      graded += 1
    }
  } finally {
    await keys.return?.()
  }
  const left = open.length - graded
  terminal.write(`\n${graded} graded now, ${left} of the ${drawn.length} drawn still without a grade; the grades are in ${handFile}\n`)
  return { graded, left }
}

/**
 * What a terminal's input sends, a piece at a time and without waiting for the return key: a key that is pressed comes alone.
 * The terminal is put back once the pieces are let go.
 */
export async function* keysOf(input: KeyInput): AsyncGenerator<string> {
  input.setRawMode?.(true)
  try {
    for await (const piece of input) yield piece.toString()
  } finally {
    input.setRawMode?.(false)
  }
}

/** The next key that means something, in lower case; undefined for the key that leaves, and when the keys have ended. */
async function pressed(keys: AsyncIterator<string>): Promise<string | undefined> {
  for (;;) {
    const next = await keys.next()
    if (next.done === true) return undefined
    // Several characters at once are a function key, or keys pressed before the answer could be read: neither is a grade.
    const key = next.value.toLowerCase()
    if (LEAVE.has(key)) return undefined
    if (key === SKIP || Object.hasOwn(VERDICT_OF_KEY, key)) return key
  }
}

/** What is shown of one answer: where the sitting stands, the question, the gold answer and the answer as it was given. */
function cardOf({ question, answer }: Scored, position: number, of: number): string {
  return [
    "",
    `${position} of ${of}`,
    `Question:    ${question.question}`,
    `Gold answer: ${question.answer ?? UNANSWERABLE}`,
    `Answer:      ${answer.notRecorded ? SAID_NOT_RECORDED : answer.answer}`,
    KEYS,
    ""
  ].join("\n")
}

/** Orders two texts by their characters' codes, which no machine's language settings change. */
export function inOrder(first: string, second: string): number {
  if (first === second) return 0
  return first < second ? -1 : 1
}

/** The items in an order drawn from the random source, each order as likely as any other. */
export function shuffled<T>(items: readonly T[], random: Random): T[] {
  const mixed = [...items]
  for (let last = mixed.length - 1; last > 0; last -= 1) {
    const pick = random.int(last + 1)
    const [held, picked] = [mixed[last], mixed[pick]]
    if (held === undefined || picked === undefined) continue
    mixed[last] = picked
    mixed[pick] = held
  }
  return mixed
}
