import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { errorLabel, type Logger } from "../services/logger"
import { FOLDER_SOURCE } from "../sources/folder"
import type { RunAnswers } from "./runAnswers"

export interface SourceOpenerDeps {
  /** The answers of this run, with the address of each source the core said one cites and the source it is from. */
  answers: Pick<RunAnswers, "sourceOf">
  /** Opens an address in the system browser. */
  openExternal(url: string): Promise<void>
  /** Shows a file in Finder, selected in its folder: it opens nothing and runs nothing. */
  revealFile(file: string): void
  /** Whether a regular file is at the path, asked without holding the main process. */
  isFile(file: string): Promise<boolean>
  logger: Pick<Logger, "warn">
}

/** A citation as a window names it: the answer, and the number the answer cites the source by. */
export interface SourceRef {
  answerId: string
  n: number
}

const SCOPE = "answers"

/** Whether a regular file is at the path. The disk is asked asynchronously: a volume that does not answer holds only the look. */
export async function isFileAt(file: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(file)).isFile()
  } catch {
    // Nothing there, or nothing this app may look at: either way there is no file to show.
    return false
  }
}

/** The address as the URL parser reads it, or null for text that is no address. */
function addressOf(url: string): URL | null {
  try {
    return new URL(url)
  } catch {
    // Not an address at all: it is refused like one of another kind.
    return null
  }
}

/** The path of this Mac that a file's address names, or null where it names none. */
function pathOf(address: URL): string | null {
  try {
    return fileURLToPath(address)
  } catch {
    // Another computer's file, or a slash written as an escape: no path here to look at.
    return null
  }
}

/**
 * Makes what opens the source an answer cites, and answers whether it did. A window names an answer and a number, never an
 * address: only one the core sent as a citation's is opened, in the system browser and only over http or https, or, for a
 * file of a folder added as a source, shown in Finder.
 */
export function sourceOpener({
  answers,
  openExternal,
  revealFile,
  isFile,
  logger
}: SourceOpenerDeps): (citation: SourceRef) => Promise<boolean> {
  /** The log gets why, and nothing of the address, which is a source's own. */
  const refused = (reason: string): false => {
    logger.warn(SCOPE, "source not opened", { reason })
    return false
  }
  return async ({ answerId, n }) => {
    const cited = answers.sourceOf(answerId, n)
    if (cited === null) return refused("not_cited")
    const address = addressOf(cited.url)
    // Only a folder added as a source is read, so only its citations lead to a file.
    if (address?.protocol === "file:" && cited.source === FOLDER_SOURCE) {
      const file = pathOf(address)
      if (file === null || !(await isFile(file))) return refused("not_found")
      revealFile(file)
      return true
    }
    if (address === null || (address.protocol !== "http:" && address.protocol !== "https:")) return refused("not_a_web_address")
    try {
      await openExternal(address.href)
    } catch (err) {
      return refused(errorLabel(err))
    }
    return true
  }
}
