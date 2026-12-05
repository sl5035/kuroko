/** Adds a transcript line by when it was said: a line of yours is released a second late, after any echo check. */
export function insertByTime<L extends { at: number }>(lines: L[], line: L): L[] {
  let i = lines.length
  while (i > 0 && lines[i - 1].at > line.at) i--
  return [...lines.slice(0, i), line, ...lines.slice(i)]
}
