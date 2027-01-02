import { describe, expect, test } from "vitest"
import { numbersHold } from "../../src/answer/codeNumbers"

describe("the numbers of a line about code", () => {
  test.each([
    ["the number itself", "It retries 3 times.", "const RETRIES = 3"],
    ["a number written with separators", "It holds 24,000 characters.", "const MOST = 24_000"],
    ["seconds kept in milliseconds", "It waits 2.5 seconds.", "waitMs: 2_500"],
    ["milliseconds kept in seconds", "It waits 500 ms.", "wait = 0.5"],
    ["minutes kept in milliseconds", "It asks every 5 minutes.", "EVERY_MS = 300_000"],
    ["hours written as a product", "It is kept for 24 hours.", "const DAY_MS = 24 * 60 * 60 * 1000"],
    ["days written as a product of others", "It is kept for 7 days.", "7 * 24 * 60 * 60"],
    ["megabytes of 1,024", "It reads files of 50 MB at most.", "maxBytes: 52_428_800"],
    ["megabytes of 1,000", "It reads 300 MB at most.", "MOST_BYTES = 300_000_000"],
    ["a share kept as a fraction", "It starts at 70% of the limit.", "threshold: 0.7"],
    ["a number in a word", "It asks three times.", "attempts: 3"],
    ["a word in the code", "It asks 3 times.", "// asked three times"],
    ["a list whose unit stands behind its last", "It waits 1, 2 and 5 seconds.", "[1_000, 2_000, 5_000]"],
    ["a list with a comma before its last", "It waits 1, 2, 5, and 10 seconds.", "[1_000, 2_000, 5_000, 10_000]"],
    ["a range whose unit stands behind its end", "It waits 1-5 seconds.", "min = 1_000, max = 5_000"],
    ["a number inside a name", "It uses sha256.", "createHash('sha256')"],
    ["a second as a unit", "It waits a second.", "WAIT_MS = 1_000"]
  ])("hold where the code has %s", (_label, line, source) => {
    expect(numbersHold(line, [source])).toBe(true)
  })

  test.each([
    ["another number", "It retries 4 times.", "const RETRIES = 3"],
    ["the number in another unit", "It waits 5 minutes.", "waitMs: 5_000"],
    ["one of two numbers", "It retries 3 times in 10 seconds.", "retries: 3"],
    ["another number in a word", "It asks four times.", "attempts: 3"],
    ["nothing at all", "It retries 3 times.", ""]
  ])("do not hold where the code has %s", (_label, line, source) => {
    expect(numbersHold(line, [source])).toBe(false)
  })

  test.each([
    ["one of something in a numeral", "Only 1 core can hold it.", "tryLock(file)"],
    ["a number that is part of a name", "It is cut at 1,600 UTF-16 code units.", "MAX_CHARS = 1600"],
    ["a half that is a part and no number", "It sends the first half first.", "for (const part of halves)"]
  ])("are not looked for in %s", (_label, line, source) => {
    expect(numbersHold(line, [source])).toBe(true)
  })

  test.each([
    ["one of a unit", "It waits 1 minute.", "waitMs = 5_000"],
    ["half of something", "It waits half a second.", "waitMs = 250"],
    ["half of a unit", "It waits half-hour steps.", "everyMs = 60_000"]
  ])("are looked for in %s", (_label, line, source) => {
    expect(numbersHold(line, [source])).toBe(false)
  })

  test("may each stand in another of the places the line cites", () => {
    expect(numbersHold("It retries 3 times, 250 ms apart.", ["RETRIES = 3", "PAUSE_MS = 250"])).toBe(true)
  })

  test("are none in a line that says no number", () => {
    expect(numbersHold("It keeps the newest one.", [""])).toBe(true)
  })
})
