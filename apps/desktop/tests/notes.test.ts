import { SETTINGS } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { NOTES_LIMIT, notesLengthInWords, notesTooLongInWords } from "../src/renderer/lib/notes"

const notesOf = (length: number): string => "n".repeat(length)

describe("the most characters the notes may have", () => {
  // A window takes no schema from the protocol, so it has the number written out: this holds the two together.
  it("is the limit of the protocol's setting: notes that long are taken, and one character more is refused", () => {
    const { schema } = SETTINGS["answer.notes"]

    expect(schema.safeParse(notesOf(NOTES_LIMIT)).success).toBe(true)
    expect(schema.safeParse(notesOf(NOTES_LIMIT + 1)).success).toBe(false)
  })
})

describe("how long the notes are, in words", () => {
  it("is their characters against the most they may have, with thousands set apart", () => {
    expect(notesLengthInWords("")).toBe("0 of 4,000 characters")
    expect(notesLengthInWords("I lead QA")).toBe("9 of 4,000 characters")
    expect(notesLengthInWords(notesOf(1_234))).toBe("1,234 of 4,000 characters")
    expect(notesLengthInWords(notesOf(4_321))).toBe("4,321 of 4,000 characters")
  })
})

describe("notes that are too long to save", () => {
  it("are none while they fit, the limit itself included", () => {
    expect(notesTooLongInWords("")).toBeNull()
    expect(notesTooLongInWords(notesOf(NOTES_LIMIT - 1))).toBeNull()
    expect(notesTooLongInWords(notesOf(NOTES_LIMIT))).toBeNull()
  })

  it("say by how many characters, and what to do", () => {
    expect(notesTooLongInWords(notesOf(NOTES_LIMIT + 1))).toBe("These notes are 1 character too long to save. Shorten them.")
    expect(notesTooLongInWords(notesOf(NOTES_LIMIT + 25))).toBe("These notes are 25 characters too long to save. Shorten them.")
    expect(notesTooLongInWords(notesOf(NOTES_LIMIT + 1_500))).toBe("These notes are 1,500 characters too long to save. Shorten them.")
  })
})
