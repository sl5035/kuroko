import { t } from "@shared/i18n"
import type { AnswerLine, AnswerSource, AnswerView } from "./answerState"
import { dayInWords } from "./meetings"

type AnswerError = NonNullable<AnswerView["error"]>
type SearchLegs = NonNullable<AnswerView["legs"]>
type TrailStep = AnswerView["trail"][number]

// Each switch below has a case for every value the protocol's own type allows and no default: a value the protocol
// gains leaves the function without a return for it, which the compiler refuses.

/** Where an answer stands, in a word or two: what it is doing, or how it ended. */
export function standingInWords({ state, error }: Pick<AnswerView, "state" | "error">): string {
  switch (state) {
    case "retrieving":
      return t("Searching…")
    case "generating":
      return t("Writing…")
    case "following_up":
      return t("Searching further…")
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
      return t(
        "The question needs a deeper search, which was not started: Kuroko runs one at a time, at most 20 a day, none for a suggestion or a question about your screen, and none while the cap on what it spends by itself holds that work."
      )
    case "unsupported":
      return t("The model's answer did not hold up against its sources, so none of it is shown.")
    case "deep_unavailable":
      return t(
        "The question needs a deeper search, which Kuroko can run only on an OpenAI model for Deep answers, with an OpenAI key, so far."
      )
    case "limit_reached":
      return t("The deeper search reached its limit before it found an answer.")
    case "not_in_code":
      return t("Neither your sources nor the code of your repositories answers the question.")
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
  // A line that was withdrawn keeps its place and says nothing: what the answer rests on is what its other lines rest on.
  const standing = lines.filter((line) => line.state !== "withdrawn")
  if (standing.length === 0 || standing.some(({ citations }) => citations.length > 0)) return t("Only part of the reply passed its checks.")
  if (standing.every(({ screenOnly }) => screenOnly)) return t("It rests on your screen alone: no source was checked against it.")
  if (standing.every(({ general, meeting, screenOnly }) => general && !meeting && !screenOnly)) {
    return t("It comes from general knowledge, not from your sources: nothing checked it.")
  }
  if (standing.every(({ general, meeting, screenOnly }) => meeting && !general && !screenOnly)) {
    return t("It rests on what was said in this meeting, not on your sources.")
  }
  return t("It rests on none of your sources: each line says what it rests on.")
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

/**
 * A step of an answer's deeper search, as a row: the words it searched for, the item it read around, the key of the item whose record it
 * looked up, or the lines of code it read, and what that showed.
 */
export function trailStepInWords({ tool, say, found }: TrailStep): string {
  switch (tool) {
    case "search":
      return t("Searched for {words} · {found} found", { words: say, found })
    case "read":
      return t("Read around {title} · {found} shown", { title: say, found })
    case "timeline":
      return t("Looked up the record of {key} · {found} shown", { key: say, found })
    case "find_files":
      return t("Looked for files named {words} · {found} found", { words: say, found })
    case "search_code":
      return t("Searched the code for {words} · {found} found", { words: say, found })
    case "read_file":
      return t("Read {place} · {found} lines shown", { place: say, found })
  }
}

/** Said of a line that rests on the picture of the screen alone, which the core cannot read. */
export function screenOnlyInWords(): string {
  return t("This line rests on your screen alone: no source was checked against it.")
}

/** Said of a line that cites the model's general knowledge, which no source of the user's holds. */
export function generalInWords(): string {
  return t("This line comes from the model's general knowledge, not from your sources: nothing checked it.")
}

/** Said of a line that cites what was said in the meeting the question was asked in. */
export function heardInWords(): string {
  return t("This line rests on what was said in this meeting, as speech recognition heard it.")
}

/** What a source is called in its row: its title, or its kind where the core's store names that alone. */
export function sourceTitle({ title, source }: Pick<AnswerSource, "title" | "source">): string {
  return title ?? source
}

// A path with no blank in it, then the lines: what the core calls a piece of code by.
const CODE_PLACE = /^(?:(\S+)\/)?([^\s/]+:\d+(?:-\d+)?)$/

/** The file and its lines, and the folder that holds it, where a source's title names a place in the code; null for any other title. */
export function codePlace(title: string): { file: string; folder: string } | null {
  const [, folder = "", file] = CODE_PLACE.exec(title) ?? []
  return file === undefined ? null : { file, folder }
}

/** Where a source is from and the day it dates from, by this Mac's clock; its kind alone while the day is not known. */
export function sourceOrigin({ source, ts }: Pick<AnswerSource, "source" | "ts">, now: Date): string {
  return ts === null ? source : t("{source} · {day}", { source, day: dayInWords(new Date(ts), now) })
}

/** The mark a source's row carries for where it was said, or null for a public one and one not known yet. */
export function visibilityInWords(visibility: AnswerSource["visibility"]): string | null {
  switch (visibility) {
    case "private":
      return t("Private")
    case "dm":
      return t("Direct message")
    case "public":
    case null:
      return null
  }
}

/**
 * Where the check of what a line claims stands, in a word or two that say no more than a second model's opinion; a line
 * Kuroko wrote from a tracker's record, which no model checked, says where it came from instead.
 */
export function checkInWords({ state, reason }: Pick<AnswerLine, "state" | "reason">): string {
  switch (state) {
    case "checking":
      return t("Checking")
    case "confirmed":
      return reason === "record" ? t("From the record") : t("Confirmed")
    case "not_confirmed":
      return t("Not confirmed")
    case "withdrawn":
      return t("Withdrawn")
  }
}

/**
 * Why a line is in the state it is in, in a sentence. Of a line that was withdrawn it speaks of the line that was
 * there: its text is gone, and the sentence stands in its place.
 */
export function checkReasonInWords({ state, reason }: Pick<AnswerLine, "state" | "reason">): string {
  const withdrawn = state === "withdrawn"
  switch (reason) {
    case null:
      return t("A second model is being asked whether this line's sources say it.")
    case "supported":
      return t("A second model found that this line's sources say it. That is its opinion, and no proof.")
    case "record":
      return t("Kuroko wrote this line from the record its source keeps: no model wrote it, and none was asked to check it.")
    case "not_stated":
      return t("A second model did not find that this line's sources say it.")
    case "contradicted":
      return withdrawn
        ? t("A second model found that a source of the line that was here says otherwise, so the line was taken back.")
        : t("A second model found that a source of this line says otherwise.")
    case "superseded":
      return withdrawn
        ? t("A second model found that something later replaced what the line that was here said, so the line was taken back.")
        : t("A second model found that something later in this line's sources replaced what it says.")
    case "unordered":
      return t("A second model said that something later replaced what this line says, and the dates of its sources do not bear that out.")
    case "bad_pointer":
      return t("A second model's answer on this line does not fit what it pointed at in the sources, so it does not count.")
    case "pointer_mismatch":
      return t("What a second model pointed at does not hold every name and number of this line, so its answer does not count.")
    case "unavailable":
      return t("No check of this line was made, or the check failed or came too late.")
    case "other_withdrawn":
      return t("The line that was here was taken back with another line of this answer, which a second model's check found against.")
  }
}

// Up to five words with no sentence's end among them, then a colon with more behind it.
const LABELLED = /^((?:[^\s:.!?]+ ){0,4}[^\s:.!?]+): (.+)$/s

/** A line apart from the short name it opens with, as "Timing: it waits 5 seconds" does; `label` is null where it opens with none. */
export function labelledLine(text: string): { label: string | null; rest: string } {
  const [, label = null, rest = text] = LABELLED.exec(text) ?? []
  return { label, rest }
}

/**
 * Said under the lines of an answer that has ended, when one that cites a source is not confirmed: the most its check found.
 * Nothing while the answer runs: the row under the lines changes at its end anyway, so what is being read moves once.
 */
export function notConfirmedInWords({ state, lines }: Pick<AnswerView, "state" | "lines">): string | null {
  if (state === "retrieving" || state === "generating" || state === "following_up" || state === "checking") return null
  // A line that rests on the screen alone has no source to be read with: its own mark and the answer's end say so.
  const open = lines.filter((line) => line.state === "not_confirmed" && line.citations.length > 0)
  if (open.length === 0) return null
  return open.some(({ reason }) => reason === "contradicted" || reason === "superseded")
    ? t(
        "Not confirmed: the check found that a source of a line says otherwise, or that something later replaced what it says. Read each such line with its source."
      )
    : t("Not confirmed: the check did not find that a line's sources say it, or could not be made. Read each such line with its source.")
}
