import { t } from "@shared/i18n"
import type { AnswerLine, AnswerSource, AnswerView } from "./answerState"

/** Where an answer stands, in a word: what it is doing, or how it ended. */
export function standingInWords(state: AnswerView["state"]): string {
  switch (state) {
    case "retrieving":
      return t("Searching…")
    case "generating":
      return t("Answering…")
    case "cited":
      return t("Cited")
    case "partial":
      return t("Partial")
    case "conflicting":
      return t("Conflicting")
    case "not_recorded":
      return t("Not recorded")
    case "failed":
      return t("Failed")
    case "cancelled":
      return t("Cancelled")
  }
}

function reasonInWords(reason: NonNullable<AnswerView["reason"]>): string {
  switch (reason) {
    case "nothing_found":
      return t("Nothing in your sources matches the question.")
    case "source_stale":
      return t("What was found has changed at its source since Kuroko read it.")
    case "model_said_so":
      return t("The sources that were found do not answer the question.")
    case "needs_deep_search":
      return t("The question needs more than a fast answer can do.")
    case "unsupported":
      return t("No line of the reply was supported by the sources it cited.")
  }
}

function errorInWords(error: NonNullable<AnswerView["error"]>): string {
  switch (error) {
    case "not_configured":
      return t("No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings.")
    case "rate_limited":
      return t("The model's provider is limiting requests. Ask again in a moment.")
    case "provider_error":
      return t("The model's provider failed. Ask again in a moment.")
    case "internal":
      return t("Kuroko's core failed while it worked the answer out. Its log says more.")
    case "interrupted":
      return t("Kuroko's core stopped before the answer had ended. Ask again.")
  }
}

/** What there is to say of how an answer ended beyond the word for it: why nothing is recorded, what failed, or that its lines disagree. */
export function endInWords({ state, reason, error }: Pick<AnswerView, "state" | "reason" | "error">): string | null {
  if (reason !== null) return reasonInWords(reason)
  if (error !== null) return errorInWords(error)
  if (state === "conflicting") return t("The sources disagree, and nothing says which of them holds.")
  return state === "partial" ? t("Only part of the reply passed its checks.") : null
}

/** What a line rests on, after its text: the number of each source it cites, and the screen where it rests on that. */
export function lineMarks({ citations, screenOnly }: Pick<AnswerLine, "citations" | "screenOnly">): string {
  return [...citations.map((n) => `[${n}]`), ...(screenOnly ? [t("[screen]")] : [])].join("")
}

/** A source as it is listed under an answer: its number, then its title where the core told it, and its kind. */
export function sourceInWords({ n, source, title }: AnswerSource): string {
  return title === null ? `[${n}] ${source}` : `[${n}] ${title} · ${source}`
}

/** Said under lines of which one is not confirmed: its words were checked, and it can still say what its source does not. */
export function unconfirmedInWords(lines: readonly Pick<AnswerLine, "confirmed">[]): string | null {
  return lines.some(({ confirmed }) => !confirmed)
    ? t("Unconfirmed: nothing checked what these lines say of their sources. Read each with its source.")
    : null
}
