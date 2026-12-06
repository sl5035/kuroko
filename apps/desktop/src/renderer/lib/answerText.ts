import { t } from "@shared/i18n"
import type { AnswerLine, AnswerSource, AnswerView } from "./answerState"
import { dayInWords } from "./meetings"

type AnswerError = NonNullable<AnswerView["error"]>
type SearchLegs = NonNullable<AnswerView["legs"]>

// Each switch below has a case for every value the protocol's own type allows and no default: a value the protocol
// gains leaves the function without a return for it, which the compiler refuses.

/** Where an answer stands, in a word or two: what it is doing, or how it ended. */
export function standingInWords({ state, error }: Pick<AnswerView, "state" | "error">): string {
  switch (state) {
    case "retrieving":
      return t("Searching…")
    case "generating":
      return t("Writing…")
    case "checking":
      return t("Checking…")
    case "cited":
      return t("Cited")
    case "partial":
      return t("Partial")
    case "conflicting":
      return t("Sources disagree")
    case "not_recorded":
      return t("Not recorded")
    case "failed":
      // A core that went took the answer with it, which is no failure of the answer's own.
      return error === "interrupted" ? t("Interrupted") : t("Failed")
    case "cancelled":
      return t("Stopped")
  }
}

/**
 * Whose words an answer's question is, as the mark before it: the user's, or what Kuroko heard the other side say,
 * which can be heard wrongly, so the user is shown what was understood.
 */
export function askerInWords({ heard }: Pick<AnswerView, "heard">): string {
  return heard ? t("Heard") : t("You")
}

function reasonInWords(reason: NonNullable<AnswerView["reason"]>): string {
  switch (reason) {
    case "nothing_found":
      return t("Nothing in your sources matches the question.")
    case "source_stale":
      return t("The sources changed while Kuroko was answering, so it did not answer from them. Ask again in a moment.")
    case "model_said_so":
      return t("The model read what was found and said that the answer is not recorded there.")
    case "needs_deep_search":
      return t("The question needs a deeper search, which Kuroko does not have yet.")
    case "unsupported":
      return t("The model's answer did not hold up against its sources, so none of it is shown.")
  }
}

function errorInWords(error: AnswerError): string {
  switch (error) {
    case "not_configured":
      return t("No model is set up to answer, or its provider refused the key. Add a key under Keys in Settings.")
    case "rate_limited":
      return t("The model's provider is limiting requests. Ask again in a moment.")
    case "provider_error":
      return t("The model's provider failed. Ask again in a moment.")
    case "internal":
      return t("Kuroko's core failed while it worked the answer out. Ask again: if it fails again, its log says more.")
    case "interrupted":
      return t("Kuroko's core stopped before the answer had ended. Ask again.")
  }
}

/** Whether an answer failed for want of a key that works: the way to Keys is then offered with asking again. */
export function needsKey(error: AnswerError): boolean {
  switch (error) {
    case "not_configured":
      return true
    case "rate_limited":
    case "provider_error":
    case "internal":
    case "interrupted":
      return false
  }
}

type Ended = Pick<AnswerView, "state" | "reason" | "error" | "lines" | "stored">

/**
 * What there is to say of how an answer ended beyond the words for it: why nothing is recorded, what failed and what
 * to do next, that nothing settles a disagreement, or what became of the lines an answer does not have.
 */
export function endInWords({ state, reason, error, lines, stored }: Ended): string | null {
  if (reason !== null) return reasonInWords(reason)
  if (error !== null) return errorInWords(error)
  if (state !== "cited" && state !== "partial" && state !== "conflicting") return null
  // The core keeps that such an answer was given and how it ended, and no line of it once a source it read is deleted.
  if (stored && lines.length === 0) return t("Its lines are no longer kept: a source it was written from has been deleted.")
  if (state === "conflicting") return t("Nothing says which of them holds.")
  if (state === "cited") return null
  return lines.length > 0 && lines.every(({ screenOnly }) => screenOnly)
    ? t("It rests on your screen alone: no source was checked against it.")
    : t("Only part of the reply passed its checks.")
}

/** Said in the place of an answer the core has no more: an answer asked in a meeting goes when the meeting is erased. */
export function goneInWords(): string {
  return t("An answer that was here is no longer kept: the meeting it was asked in has been erased.")
}

/**
 * That an answer's search went by key and by word alone, and why search by meaning took no part in it. Null when it
 * did take part, when no end said how the search went, and for an answer that came to nothing of its own.
 */
export function searchInWords({ state, legs }: Pick<AnswerView, "state" | "legs">): string | null {
  if (legs === null || state === "failed" || state === "cancelled") return null
  return meaningInWords(legs.vector)
}

function meaningInWords(status: SearchLegs["vector"]): string | null {
  switch (status) {
    case "ok":
    case "partial":
      return null
    case "off":
      return t("Keyword search only: search by meaning is not set up.")
    case "timed_out":
      return t("Keyword search only: search by meaning was too slow this time.")
    case "failed":
      return t("Keyword search only: search by meaning failed this time.")
  }
}

/** Said of a line that rests on the picture of the screen alone, which the core cannot read. */
export function screenOnlyInWords(): string {
  return t("This line rests on your screen alone: no source was checked against it.")
}

/** What a source is called in its row: its title, or its kind where the core's store names that alone. */
export function sourceTitle({ title, source }: Pick<AnswerSource, "title" | "source">): string {
  return title ?? source
}

/** Where a source is from and the day it dates from, by this Mac's clock; its kind alone while the day is not known. */
export function sourceOrigin({ source, ts }: Pick<AnswerSource, "source" | "ts">, now: Date): string {
  return ts === null ? source : t("{source} · {day}", { source, day: dayInWords(new Date(ts), now) })
}

/** Said under lines of which one is not confirmed: its words were checked, and it can still say what its source does not. */
export function unconfirmedInWords(lines: readonly Pick<AnswerLine, "confirmed">[]): string | null {
  return lines.some(({ confirmed }) => !confirmed)
    ? t("Unconfirmed: nothing checked what these lines say of their sources. Read each with its source.")
    : null
}
