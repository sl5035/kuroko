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
