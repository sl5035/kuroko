import { SETTINGS } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { NOTES_LIMIT, NotesDraft, notesLengthInWords, notesTooLongInWords } from "../src/renderer/lib/notes"
import type { CoreFailure } from "../src/shared/ipc"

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

describe("the notes as they are typed, which a window holds above the section that edits them", () => {
  const NOTHING_TYPED = { draft: null, saving: false, failure: null }
  const CORE_AWAY: CoreFailure = { code: "unavailable" }

  /** A way to send the notes that the test answers: what was sent, oldest first, and `answer` for the oldest still waiting. */
  function sending() {
    const sent: string[] = []
    const waiting: Array<(failure: CoreFailure | null) => void> = []
    const send = (notes: string): Promise<CoreFailure | null> => {
      sent.push(notes)
      return new Promise((resolve) => waiting.push(resolve))
    }
    const answer = (failure: CoreFailure | null = null): void => waiting.shift()?.(failure)
    return { sent, send, answer }
  }

  it("are nothing until something is typed, and then what was typed", () => {
    const notes = new NotesDraft()
    expect(notes.edit()).toEqual(NOTHING_TYPED)

    notes.type("I lead QA")

    expect(notes.edit()).toEqual({ draft: "I lead QA", saving: false, failure: null })
  })

  it("are sent when a save is asked for, and are no longer a draft once the core has them", async () => {
    const notes = new NotesDraft()
    const { sent, send, answer } = sending()
    notes.type("I lead QA")

    const saved = notes.save(send)
    expect(sent).toEqual(["I lead QA"])
    expect(notes.edit()).toEqual({ draft: "I lead QA", saving: true, failure: null })
    answer()
    await saved

    expect(notes.edit()).toEqual(NOTHING_TYPED)
  })

  // The section that asked for the save can be gone when it fails: what was typed is here, for when it is shown again.
  it("stay as typed when the save fails, with what went wrong, until a save succeeds", async () => {
    const notes = new NotesDraft()
    const { sent, send, answer } = sending()
    notes.type("I lead QA")

    const failed = notes.save(send)
    answer(CORE_AWAY)
    await failed
    expect(notes.edit()).toEqual({ draft: "I lead QA", saving: false, failure: CORE_AWAY })

    const saved = notes.save(send)
    expect(notes.edit()).toEqual({ draft: "I lead QA", saving: true, failure: null })
    answer()
    await saved
    expect(sent).toEqual(["I lead QA", "I lead QA"])
    expect(notes.edit()).toEqual(NOTHING_TYPED)
  })

  // Leaving the field, leaving the section and closing the window each ask for a save, and can all come at once.
  it("are sent once, however often a save is asked for while that text is on its way", async () => {
    const notes = new NotesDraft()
    const { sent, send, answer } = sending()
    notes.type("I lead QA")

    const saved = notes.save(send)
    await notes.save(send)
    await notes.save(send)
    expect(sent).toEqual(["I lead QA"])
    answer()
    await saved

    expect(notes.edit()).toEqual(NOTHING_TYPED)
  })

  // A page that is going cannot wait for the answer to a save before it sends what was typed since.
  it("are sent again at once when more was typed while a save is under way, and the later answer is the one that counts", async () => {
    const notes = new NotesDraft()
    const { sent, send, answer } = sending()
    notes.type("I lead QA")
    const first = notes.save(send)
    notes.type("I lead QA for payments")

    const second = notes.save(send)
    expect(sent).toEqual(["I lead QA", "I lead QA for payments"])
    answer(CORE_AWAY)
    await first
    expect(notes.edit()).toEqual({ draft: "I lead QA for payments", saving: true, failure: null })
    answer()
    await second

    expect(notes.edit()).toEqual(NOTHING_TYPED)
  })

  it("keep what was typed while the core was asked, which is still to be saved", async () => {
    const notes = new NotesDraft()
    const { send, answer } = sending()
    notes.type("I lead QA")
    const saved = notes.save(send)

    notes.type("I lead QA for payments")
    answer()
    await saved

    expect(notes.edit()).toEqual({ draft: "I lead QA for payments", saving: false, failure: null })
  })

  it("are not sent while nothing was typed, or while they are too long to save", async () => {
    const notes = new NotesDraft()
    const { sent, send } = sending()

    await notes.save(send)
    notes.type(notesOf(NOTES_LIMIT + 1))
    await notes.save(send)

    expect(sent).toEqual([])
    expect(notes.edit()).toEqual({ draft: notesOf(NOTES_LIMIT + 1), saving: false, failure: null })
  })

  it("tell whoever listens of each change, with another edit to read, until they stop listening", () => {
    const notes = new NotesDraft()
    const read: unknown[] = []
    const before = notes.edit()
    const stop = notes.subscribe(() => void read.push(notes.edit()))

    expect(notes.edit()).toBe(before)
    notes.type("I lead QA")
    stop()
    notes.type("I lead QA for payments")

    expect(read).toEqual([{ draft: "I lead QA", saving: false, failure: null }])
    expect(notes.edit()).not.toBe(before)
  })
})
