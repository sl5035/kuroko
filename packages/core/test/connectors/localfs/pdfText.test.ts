import { describe, expect, test } from "vitest"
import { PDF_TEXT_CAP, textWithinCap, TooMuchTextError } from "../../../src/connectors/localfs/pdfText"

describe("textWithinCap", () => {
  test("keeps pages of 4,000,000 characters together and refuses 4,000,001 with TooMuchTextError", () => {
    const pages = ["a".repeat(2_000_000), "b".repeat(2_000_000)]

    expect(textWithinCap(pages)).toBe(pages)
    expect(() => textWithinCap(["a".repeat(2_000_000), "b".repeat(2_000_001)])).toThrow(TooMuchTextError)
    expect(PDF_TEXT_CAP).toBe(4_000_000)
  })

  test("counts a character outside the basic plane as the two units it takes", () => {
    const pages = ["a".repeat(3_999_998), "\u{1F4C4}"]

    expect(textWithinCap(pages)).toBe(pages)
    expect(() => textWithinCap(["a".repeat(3_999_999), "\u{1F4C4}"])).toThrow(TooMuchTextError)
  })
})
