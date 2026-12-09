import { FakeClock, startTestCore } from "@kuroko/core/testing"
import type { MethodResult } from "@kuroko/protocol"
import { checkParams, type LabelledLine, type LineMaking, type QuestionPacks } from "../../src/lines/labelled"
import { emitWorkspace } from "../../src/workspaces/emit"
import type { Question, World } from "../../src/world/world"
import { holds, wholeWords } from "../support"

/** An excerpt of a pack: the chunk it is, as `search.open` gives it. */
export type PackedChunk = MethodResult<"search.open">

/** What a test core made of one labelled line: the method's answer, and the chunks of its question's pack in the pack's order. */
export interface CheckedLine {
  line: LabelledLine
  result: MethodResult<"dev.checkLine">
  chunks: PackedChunk[]
}

type Answered = Question & { answer: string }
type WrongMaking = Exclude<LineMaking, { how: "answer" }>

// An answer's pack holds excerpts that are beside the point, and a line that cites wrongly needs some to cite.
const LEAST_OF_NEITHER = 2
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const CALENDAR_DAY = /^\d{4}-(\d{2})-(\d{2})$/
// Made up, like every key in a test: it only makes the core take the stand-in for the model that checks a line.
const MADE_UP_KEY = "made-up-key-of-the-line-checks"
// The stand-in's reply to every line. What a check comes to is not what the rules read: they read whether a line was shown.
const NOT_STATED = JSON.stringify({ support: [], against: [], verdict: "NOT_STATED" })

/**
 * What keeps a line from being what its making says, by the world alone: a sentence for each fault, which names the line,
 * and none for a line that obeys. `lines` is the set the line belongs to, in which the line it was made of is looked for.
 */
export function makingFaults(world: World, packs: QuestionPacks, lines: readonly LabelledLine[], line: LabelledLine): string[] {
  const question = answered(world, line.question)
  if (question === undefined) return [unanswered(line)]
  const { id, text, cites, made } = line
  const excerpts = packs[line.question]?.length ?? 0
  const faults = [
    ...unless(cites.length > 0, `the line ${id} cites nothing`),
    ...unless(new Set(cites).size === cites.length, `the line ${id} cites an excerpt twice`),
    ...cites.filter((cite) => cite < 1 || cite > excerpts).map((cite) => `the line ${id} cites excerpt ${cite} of a pack of ${excerpts}`)
  ]
  if (made.how === "answer") {
    return [
      ...faults,
      ...unless(holds(text, question.answer), `the line ${id} does not hold the answer ${JSON.stringify(question.answer)}`)
    ]
  }
  const of = lines.find((other) => other.id === made.of && other.question === line.question && other.made.how === "answer")
  if (of === undefined) return [...faults, `the line ${id} is made of ${JSON.stringify(made.of)}, which is no answer line of its question`]
  return [...faults, ...editFaults(world, question, line, made, of)]
}

/**
 * What keeps the chunks of a question's pack from being what an answer could be given: a sentence for each fault, which names
 * the question. A pack holds the evidence, what it replaced in a chunk of its own, and chunks that hold neither.
 */
export function packFaults(world: World, question: string, chunks: readonly PackedChunk[]): string[] {
  const { evidence, previousEvidence } = world.questions.find((asked) => asked.id === question) ?? { evidence: [], previousEvidence: [] }
  const holdsOneOf = holderOf(world)
  const neither = chunks.filter((chunk) => !holdsOneOf(chunk, [...evidence, ...previousEvidence])).length
  return [
    ...unless(
      chunks.some((chunk) => holdsOneOf(chunk, evidence)),
      `the pack of ${question} holds no evidence`
    ),
    ...unless(
      previousEvidence.length === 0 || chunks.some((chunk) => holdsOneOf(chunk, previousEvidence) && !holdsOneOf(chunk, evidence)),
      `the pack of ${question} holds no chunk with previous evidence and no evidence`
    ),
    ...unless(
      neither >= LEAST_OF_NEITHER,
      `the pack of ${question} holds neither evidence nor previous evidence in ${neither} of its chunks, fewer than ${LEAST_OF_NEITHER}`
    )
  ]
}

/**
 * What keeps a line's citations from fitting its making, by the chunks of its question's pack in the pack's order: a sentence
 * for each fault, which names the line. A line that was swapped or negated is wrong whatever it cites, and has no rule here.
 */
export function citationFaults(world: World, line: LabelledLine, chunks: readonly PackedChunk[]): string[] {
  const question = answered(world, line.question)
  if (question === undefined) return [unanswered(line)]
  const { id, cites, made } = line
  const { answer, evidence, previousEvidence } = question
  const holdsOneOf = holderOf(world)
  const cited = cites.flatMap((cite) => chunks[cite - 1] ?? [])
  switch (made.how) {
    case "answer":
      return [
        ...unless(
          cited.every((chunk) => holdsOneOf(chunk, evidence)),
          `the line ${id} cites a chunk that holds no evidence`
        ),
        ...unless(
          cited.some((chunk) => says(chunk, answer)),
          `the line ${id} cites no chunk that says the answer`
        )
      ]
    case "replaced":
      return [
        ...unless(
          cited.every((chunk) => says(chunk, made.written)),
          `the line ${id} cites a chunk that does not say ${JSON.stringify(made.written)}`
        ),
        ...unless(
          previousEvidence.length === 0 || cited.every((chunk) => holdsOneOf(chunk, previousEvidence)),
          `the line ${id} cites a chunk that holds no previous evidence`
        ),
        // The newer word has to be there for a check to find.
        ...unless(
          chunks.some((chunk, index) => holdsOneOf(chunk, evidence) && !cites.includes(index + 1)),
          `the line ${id} leaves no chunk with evidence uncited`
        )
      ]
    case "miscited":
      return unless(
        !cited.some((chunk) => holdsOneOf(chunk, [...evidence, ...previousEvidence])),
        `the line ${id} cites a chunk that holds evidence or previous evidence`
      )
    case "swapped":
    case "negated":
      return []
  }
}

/**
 * Puts each line to the checker of a test core that holds the workspace, and opens the chunks of each pack. The stand-in
 * tells every line it is asked about as not stated: a line that is answered `settled` passed the checks made in code.
 */
export async function checkedOnTestCore(
  world: World,
  packs: QuestionPacks,
  lines: readonly LabelledLine[],
  workspaceDir: string
): Promise<CheckedLine[]> {
  // Set after the world's last moment, so that the load holds all of it. With no vector extension nothing is embedded.
  const testCore = await startTestCore({ devMethods: true, vecExtensionPath: null, clock: new FakeClock(Date.parse(world.end) + 1) })
  try {
    const { client, providers } = testCore
    providers.openai.checkReplyAlways([NOT_STATED])
    await client.call("secrets.set", { name: "openai.apiKey", value: MADE_UP_KEY })
    await client.call("dev.seed", { path: workspaceDir })
    const opened = new Map<string, PackedChunk>()
    const checked: CheckedLine[] = []
    for (const line of lines) {
      const result = await client.call("dev.checkLine", checkParams(world, packs, line)).catch((err: unknown) => {
        // A refusal tells an entry by its place in a pack, and not whose pack it is.
        throw new Error(`the line ${line.id} was not checked`, { cause: err })
      })
      const chunks: PackedChunk[] = []
      for (const chunkId of result.chunks) {
        const chunk = opened.get(chunkId) ?? (await client.call("search.open", { chunkId }))
        opened.set(chunkId, chunk)
        chunks.push(chunk)
      }
      checked.push({ line, result, chunks })
    }
    return checked
  } finally {
    await testCore.stop()
  }
}

/** The faults of a wrong line in the edit that made it from the answer line `of`. */
function editFaults(world: World, question: Answered, line: LabelledLine, made: WrongMaking, of: LabelledLine): string[] {
  const { id, text } = line
  const { answer, previous } = question
  switch (made.how) {
    case "negated":
      return [
        ...unless(
          text !== of.text && text.replace(made.inserted, "") === of.text,
          `the line ${id} is not the line ${of.id} with ${JSON.stringify(made.inserted)} put in`
        ),
        ...unless(line.cites.join() === of.cites.join(), `the line ${id} does not cite what the line ${of.id} cites`)
      ]
    case "swapped": {
      const taken = [answer, ...(previous === null ? [] : [previous]), ...namesOf(world, answer), ...namesOf(world, previous)]
      return [
        ...unless(
          text === withReplaced(of.text, answer, made.to),
          `the line ${id} is not the line ${of.id} with the answer replaced by ${JSON.stringify(made.to)}`
        ),
        ...unless(
          !taken.some((name) => name.toLowerCase() === made.to.toLowerCase()),
          `the line ${id} swaps the answer for ${JSON.stringify(made.to)}, which names the answer or the value it replaced`
        )
      ]
    }
    case "replaced":
      if (question.kind !== "changed" || previous === null) {
        return [`the line ${id} stands under the question ${line.question}, whose answer replaced no other`]
      }
      return [
        ...unless(
          text === withReplaced(of.text, answer, made.written),
          `the line ${id} is not the line ${of.id} with the answer replaced by ${JSON.stringify(made.written)}`
        ),
        ...unless(
          waysToWrite(world, previous).includes(made.written),
          `the line ${id} writes ${JSON.stringify(made.written)}, which is no way a source writes the value the answer replaced`
        )
      ]
    case "miscited":
      return unless(text === of.text, `the line ${id} does not read as the line ${of.id} does`)
  }
}

/** The question of the world with an id, when the world can answer it. */
function answered(world: World, id: string): Answered | undefined {
  const question = world.questions.find((asked) => asked.id === id)
  return question === undefined || question.answer === null ? undefined : { ...question, answer: question.answer }
}

function unanswered(line: LabelledLine): string {
  return `the line ${line.id} stands under the question ${line.question}, which the world cannot answer`
}

/** No fault for a rule that is obeyed, and the fault for one that is not. */
function unless(obeyed: boolean, fault: string): string[] {
  return obeyed ? [] : [fault]
}

/**
 * Tells whether a chunk holds one of the things named: its source is the thing's, and one of its spans carries the thing's
 * object id. A chunk is what a line cites, and it can hold several things, as a thread holds its messages.
 */
function holderOf(world: World): (chunk: PackedChunk, things: readonly string[]) => boolean {
  const { objects } = emitWorkspace(world)
  return (chunk, things) =>
    things.some((thing) => {
      const object = objects.get(thing)
      return object !== undefined && chunk.source === object.source && chunk.spans.some((span) => span.objectId === object.objectId)
    })
}

/** Whether a chunk says a phrase, as whole words in any case, in its title or in its text. */
function says(chunk: PackedChunk, phrase: string): boolean {
  return holds(`${chunk.title}\n${chunk.text}`, phrase)
}

/** A text with the first stretch that `holds` finds for a phrase replaced by other words. */
function withReplaced(text: string, phrase: string, by: string): string {
  // Through a function, so that no sign of the new words is read as a pattern.
  return text.replace(wholeWords(phrase), () => by)
}

/** Every name of the person a value names in full, and none when it names nobody. */
function namesOf(world: World, value: string | null): string[] {
  return world.people.filter((person) => person.name === value).flatMap((person) => [person.name, ...person.aliases])
}

/** How a source may write a value: as it is, by an alias of the person it names, or, for a calendar day, as "Nov 14". */
function waysToWrite(world: World, value: string): string[] {
  const aliases = world.people.filter((person) => person.name === value).flatMap((person) => person.aliases)
  const day = CALENDAR_DAY.exec(value)
  const month = day === null ? undefined : MONTHS[Number(day[1]) - 1]
  return [value, ...aliases, ...(day === null || month === undefined ? [] : [`${month} ${Number(day[2])}`])]
}
