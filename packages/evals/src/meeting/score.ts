import type { CandidateRecord, ChipRecord } from "@kuroko/core/bench"
import type { MeetingLabel } from "./labels"

/** What a way of choosing which turns get a chip comes to against the labels. */
export interface ChipScore {
  chips: number
  /** Chips on a turn that asks what the records answer. */
  right: number
  /** Chips that should not have been: on any other turn. */
  wrong: number
  /** Turns that ask what the records answer and got no chip. */
  missed: number
}

/** How the classifier did: times over the records it was asked for, judged or late, on the monotonic clock. */
export interface ClassifierTimes {
  asked: number
  judged: number
  late: number
  failed: number
  /** The middle time, the lower of the two middle ones for an even count; null when none was asked. */
  medianMs: number | null
  slowestMs: number | null
}

/** What came of one labelled turn: its candidate, if the rules made one, and its chip. */
export interface TurnOutcome {
  turnEndMs: number
  label: MeetingLabel["label"]
  question: string | null
  verdict: CandidateRecord["verdict"]
  /** Null when the rules made no candidate of the turn. */
  outcome: CandidateRecord["outcome"] | null
  classifyMs: number | null
  chip: ChipRecord["chip"]
  chipMs: number | null
}

/** Scores a chip on each turn whose end, in milliseconds into the meeting, is `chipped`. */
export function scoreChips(labels: readonly MeetingLabel[], chipped: ReadonlySet<number>): ChipScore {
  const answerable = labels.filter(({ label }) => label === "answerable")
  const right = answerable.filter(({ turnEndMs }) => chipped.has(turnEndMs)).length
  return { chips: chipped.size, right, wrong: chipped.size - right, missed: answerable.length - right }
}

export function classifierTimes(records: readonly CandidateRecord[]): ClassifierTimes {
  const asked = records.filter(({ promptVersion }) => promptVersion !== null)
  const times = asked
    .flatMap(({ outcome, classifyMs }) => ((outcome === "judged" || outcome === "late") && classifyMs !== null ? [classifyMs] : []))
    .sort((a, b) => a - b)
  const countOf = (outcome: CandidateRecord["outcome"]): number => asked.filter((record) => record.outcome === outcome).length
  return {
    asked: asked.length,
    judged: countOf("judged"),
    late: countOf("late"),
    failed: countOf("failed"),
    medianMs: times[Math.floor((times.length - 1) / 2)] ?? null,
    slowestMs: times.at(-1) ?? null
  }
}

export function turnOutcomes(
  labels: readonly MeetingLabel[],
  records: readonly CandidateRecord[],
  chips: readonly ChipRecord[]
): TurnOutcome[] {
  return labels.map(({ turnEndMs, label, question }) => {
    const record = records.find((candidate) => candidate.turnEndMs === turnEndMs)
    const chip = record === undefined ? undefined : chips.find(({ candidateId }) => candidateId === record.id)
    return {
      turnEndMs,
      label,
      question: question ?? null,
      verdict: record?.verdict ?? null,
      outcome: record?.outcome ?? null,
      classifyMs: record?.classifyMs ?? null,
      chip: chip?.chip ?? null,
      chipMs: chip?.chipMs ?? null
    }
  })
}
