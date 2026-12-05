import type { MethodParams } from "@kuroko/protocol"

/**
 * What the question box asks the core: the question, in the meeting that is live while one is. The core then sends
 * its model the meeting's last lines as what the question is about, and lets the answer go with the meeting.
 */
export function boxQuestion(question: string, meetingId: string | null): MethodParams<"answer.ask"> {
  return meetingId === null ? { question } : { question, meetingId }
}

/**
 * What Ask again asks the core: an answer's question once more, in words, in the meeting the answer was asked in. What
 * the core took from a meeting is a line of it, and is put nowhere else. With no meeting known, the box's rule holds.
 */
export function questionAgain(
  asked: { question: string; meetingId: string | null },
  liveMeetingId: string | null
): MethodParams<"answer.ask"> {
  return boxQuestion(asked.question, asked.meetingId ?? liveMeetingId)
}

/**
 * What the question box holds once the core has answered for the question sent from it: nothing when the core took the
 * question, and the question still when it did not. What was typed since the question was sent stays either way.
 */
export function boxAfterAsk(holds: string, sent: string, taken: boolean): string {
  return taken && holds === sent ? "" : holds
}

/** Adds a transcript line by when it was said: a line of yours is released a second late, after any echo check. */
export function insertByTime<L extends { at: number }>(lines: L[], line: L): L[] {
  let i = lines.length
  while (i > 0 && lines[i - 1].at > line.at) i--
  return [...lines.slice(0, i), line, ...lines.slice(i)]
}
