import { errorLabel, type Logger } from "../services/logger"
import type { RunAnswers } from "./runAnswers"

export interface SourceOpenerDeps {
  /** The answers of this run, with the address of each source the core said one cites. */
  answers: Pick<RunAnswers, "sourceOf">
  /** Opens an address in the system browser. */
  openExternal(url: string): Promise<void>
  logger: Pick<Logger, "warn">
}

/** A citation as a window names it: the answer, and the number the answer cites the source by. */
export interface SourceRef {
  answerId: string
  n: number
}

const SCOPE = "answers"

/** The address as the system browser is handed it, or null for one that is not on the web. */
function webAddress(url: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // Not an address at all: it is refused like one of another kind.
    return null
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null
}

/**
 * Makes what opens the source an answer cites in the system browser, and answers whether it did. A window names an
 * answer and a number, never an address: only one the core sent as a citation's is opened, and only over http or https.
 */
export function sourceOpener({ answers, openExternal, logger }: SourceOpenerDeps): (citation: SourceRef) => Promise<boolean> {
  return async ({ answerId, n }) => {
    const url = answers.sourceOf(answerId, n)
    const address = url === null ? null : webAddress(url)
    if (address === null) {
      // The log gets why, and nothing of the address, which is a source's own.
      logger.warn(SCOPE, "source not opened", { reason: url === null ? "not_cited" : "not_a_web_address" })
      return false
    }
    try {
      await openExternal(address)
    } catch (err) {
      logger.warn(SCOPE, "source not opened", { reason: errorLabel(err) })
      return false
    }
    return true
  }
}
