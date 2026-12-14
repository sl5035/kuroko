import { createHash } from "node:crypto"
import fs from "node:fs"
import { z } from "zod"

/** The chunks picked for each question, as a run holds a picks file. */
export interface Picks {
  /** A hash of the file: answers made from two files are not answers to one ranking. */
  hash: string
  /** The chunks picked for a question, best first, by their ids in the workspace's home; undefined for a question the file does not name. */
  of(workspace: string, questionId: string): readonly string[] | undefined
}

// One line of a picks file: the chunks an index made outside the core ranks for one question, best first.
const LINE_SCHEMA = z.strictObject({
  workspace: z.string().min(1),
  questionId: z.string().min(1),
  chunkIds: z.array(z.string().min(1))
})

/** Reads a picks file, one JSON line a question; throws on a line that is none, and on a question named twice. */
export function readPicks(file: string): Picks {
  const bytes = fs.readFileSync(file)
  const picked = new Map<string, readonly string[]>()
  const lines = bytes.toString("utf8").split("\n")
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue
    const read = LINE_SCHEMA.safeParse(parsed(line))
    if (!read.success) throw new Error(`line ${index + 1} of ${file} names no question's picked chunks`)
    const key = keyOf(read.data.workspace, read.data.questionId)
    if (picked.has(key)) throw new Error(`line ${index + 1} of ${file} names a question the file named before`)
    picked.set(key, read.data.chunkIds)
  }
  return {
    hash: createHash("sha256").update(bytes).digest("hex"),
    of: (workspace, questionId) => picked.get(keyOf(workspace, questionId))
  }
}

/** A line as JSON; undefined for a line that is none. */
function parsed(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    return undefined
  }
}

function keyOf(workspace: string, questionId: string): string {
  return JSON.stringify([workspace, questionId])
}
