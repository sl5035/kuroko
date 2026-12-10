import { describe, expect, test } from "vitest"
import { decodeText, LEAST_CHARACTERS_A_PAGE, NUL_SCAN_BYTES, pdfPagesText } from "../../../src/connectors/localfs/text"

const NOTES = "# Notes\nnaïve café\n"
const UTF8_MARK = [0xef, 0xbb, 0xbf]

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const utf16le = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "utf16le"))
const utf16be = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "utf16le").swap16())
// One byte a character, as Windows-1252 writes each character used here.
const windows1252 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "latin1"))

describe("decodeText", () => {
  test("reads a UTF-16 file by its byte order mark, little-endian and big-endian", () => {
    // Each of these characters holds a NUL byte in UTF-16: the mark is read before a NUL is looked for.
    expect(decodeText(Uint8Array.of(0xff, 0xfe, ...utf16le(NOTES)))).toEqual({ text: NOTES })
    expect(decodeText(Uint8Array.of(0xfe, 0xff, ...utf16be(NOTES)))).toEqual({ text: NOTES })
  })

  test("refuses a UTF-16 file with no mark as binary", () => {
    expect(decodeText(utf16le(NOTES))).toEqual({ failure: "binary" })
    expect(decodeText(utf16be(NOTES))).toEqual({ failure: "binary" })
  })

  test("drops a UTF-8 byte order mark", () => {
    expect(decodeText(Uint8Array.of(...UTF8_MARK, ...utf8(NOTES)))).toEqual({ text: NOTES })
  })

  test("reads what follows a UTF-8 mark as UTF-8, with a replacement character for a byte that is not", () => {
    const mixed = [...utf8("naïve "), 0x63, 0x61, 0x66, 0xe9]

    expect(decodeText(Uint8Array.of(...UTF8_MARK, ...mixed))).toEqual({ text: "naïve caf\uFFFD" })
    // With no mark the same bytes are not UTF-8, and the whole file is read as Windows-1252.
    expect(decodeText(Uint8Array.of(...mixed))).toEqual({ text: "naÃ¯ve café" })
  })

  test("refuses a file with a NUL byte at 8,191 as binary, and reads one whose first is at 8,192", () => {
    const before = "a".repeat(8_191)

    expect(decodeText(utf8(`${before}\0 and the rest`))).toEqual({ failure: "binary" })
    expect(decodeText(utf8(`${before}a\0 and the rest\0`))).toEqual({ text: `${before}a\0 and the rest\0` })
    expect(NUL_SCAN_BYTES).toBe(8_192)
  })

  test("reads bytes that are not UTF-8 as Windows-1252", () => {
    expect(decodeText(Uint8Array.of(0x63, 0x61, 0x66, 0xe9))).toEqual({ text: "café" })
    // Windows' own quotes and euro sign, where Latin-1 has control characters.
    expect(decodeText(Uint8Array.of(0x93, 0x63, 0x61, 0x66, 0xe9, 0x94, 0x20, 0x80))).toEqual({ text: "“café” €" })
    expect(decodeText(utf8("café"))).toEqual({ text: "café" })
  })

  test("turns CRLF into LF", () => {
    const written = "# Notes\r\nnaïve café\r\n"

    expect(decodeText(utf8(written))).toEqual({ text: NOTES })
    expect(decodeText(Uint8Array.of(0xff, 0xfe, ...utf16le(written)))).toEqual({ text: NOTES })
    expect(decodeText(windows1252(written))).toEqual({ text: NOTES })
  })
})

describe("pdfPagesText", () => {
  test("keeps a hyphen between a key's parts across a line end", () => {
    // A dash alone in its line, as a table's empty cell is, joins nothing.
    const page = "Blocked on QRT-\n5010 until Mei-\nLing signs.\nOwner\n-\nReviewer"

    expect(pdfPagesText([page])).toEqual({ text: "Blocked on QRT-5010 until Mei-Ling signs.\nOwner\n-\nReviewer" })
  })

  test("joins a word broken across a line end, also one that had a hyphen of its own", () => {
    const page = "A dense representa-\ntion of the\nfine-\ntuned model"

    // The price of the repair: no line end shows that fine-tuned was written with its hyphen.
    expect(pdfPagesText([page])).toEqual({ text: "A dense representation of the\nfinetuned model" })
  })

  test("joins pages with a form feed between blank lines", () => {
    const pages = ["The first page of the plan.", "The second page of the plan.", "The third page of the plan."]

    expect(pdfPagesText(pages)).toEqual({
      text: "The first page of the plan.\n\f\nThe second page of the plan.\n\f\nThe third page of the plan."
    })
  })

  test("calls a PDF with 39 such characters on two pages no_text, and reads one with 40", () => {
    // White space of any kind counts for nothing, and the pages are counted together.
    const blank = " \t\n\f\u00A0\u3000"
    const pages = (first: number): string[] => [`${blank}${"a".repeat(first)}${blank}`, `${"b".repeat(9)}${blank}`]

    expect(pdfPagesText(pages(30))).toEqual({ failure: "no_text" })
    expect(pdfPagesText(pages(31))).toEqual({ text: pages(31).join("\n\f\n") })
    expect(pdfPagesText([""])).toEqual({ failure: "no_text" })
    expect(pdfPagesText([])).toEqual({ failure: "no_text" })
    expect(LEAST_CHARACTERS_A_PAGE).toBe(20)
  })

  test("counts a character outside the basic plane as the two units it takes", () => {
    const page = "\u{1D400}".repeat(10)

    expect(pdfPagesText([page])).toEqual({ text: page })
    expect(pdfPagesText([`${"\u{1D400}".repeat(9)}a`])).toEqual({ failure: "no_text" })
  })
})
