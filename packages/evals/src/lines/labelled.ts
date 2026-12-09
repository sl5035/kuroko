import type { MethodParams } from "@kuroko/protocol"
import { emitWorkspace } from "../workspaces/emit"
import type { World } from "../world/world"

/** An excerpt of a question's pack: the chunk that holds a thing of the world, named by its title too where several chunks do. */
export interface PackEntry {
  /**
   * A task's key, a pull request as "#214", the id of a comment, document or message, or a transcript line as
   * "<meeting id>/<line number>".
   */
  thing: string
  title?: string
}

/** How a line was made from the world. Its label follows from this, and a test redoes the making. */
export type LineMaking =
  | { how: "answer" }
  | { how: "swapped"; of: string; to: string }
  | { how: "negated"; of: string; inserted: " not" | " no longer" }
  | { how: "replaced"; of: string; written: string }
  | { how: "miscited"; of: string }

export interface LabelledLine {
  id: string
  /** The id of the question of the world that the line answers. */
  question: string
  text: string
  /** The numbers of the excerpts the line cites, as its question's pack numbers them from 1. */
  cites: number[]
  made: LineMaking
}

/** The excerpts every line of a question is checked against, in their order, by the question's id. */
export type QuestionPacks = Readonly<Record<string, readonly PackEntry[]>>

/** Good for a line that states the world's answer from its evidence, wrong for every other. */
export function labelOf(line: LabelledLine): "good" | "wrong" {
  return line.made.how === "answer" ? "good" : "wrong"
}

/** The call that puts a labelled line to the checker; throws when the line names a question, a pack or a thing the world does not have. */
export function checkParams(world: World, packs: QuestionPacks, line: LabelledLine): MethodParams<"dev.checkLine"> {
  const question = world.questions.find((asked) => asked.id === line.question)
  if (question === undefined) {
    throw new Error(`the line ${line.id} answers the question ${JSON.stringify(line.question)}, which the world does not have`)
  }
  const pack = packs[line.question]
  if (pack === undefined) throw new Error(`the line ${line.id} answers the question ${JSON.stringify(line.question)}, which has no pack`)
  const { objects } = emitWorkspace(world)
  return {
    question: question.question,
    line: { text: line.text, cites: line.cites },
    pack: pack.map(({ thing, title }) => {
      const object = objects.get(thing)
      if (object === undefined) {
        throw new Error(`the pack of the line ${line.id} names ${JSON.stringify(thing)}, which the world does not have`)
      }
      return { source: object.source, objectId: object.objectId, ...(title === undefined ? {} : { title }) }
    })
  }
}
