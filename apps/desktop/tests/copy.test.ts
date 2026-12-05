import { describe, expect, it } from "vitest"
import { contextMenuTemplate, isCopyChord } from "../src/main/copy-menu"

describe("Ctrl+C as a shortcut", () => {
  it("is recognised however it is written", () => {
    for (const a of ["CommandOrControl+C", "CmdOrCtrl+c", "Ctrl+C", "Control + C", "Command+C"]) expect(isCopyChord(a)).toBe(true)
    for (const a of ["CommandOrControl+Shift+C", "Alt+C", "CommandOrControl+V", "CommandOrControl+Space"])
      expect(isCopyChord(a)).toBe(false)
  })
})

describe("right-click menu", () => {
  const flags = {
    canCut: true,
    canCopy: true,
    canPaste: true,
    canUndo: false,
    canRedo: false,
    canDelete: false,
    canSelectAll: true,
    canEditRichly: false
  }

  it("offers Copy on selected text and nothing on plain clicks", () => {
    expect(contextMenuTemplate({ isEditable: false, selectionText: "an answer", editFlags: flags }).map((i) => i.role)).toEqual(["copy"])
    expect(contextMenuTemplate({ isEditable: false, selectionText: "  ", editFlags: flags })).toEqual([])
  })

  it("offers the editing items in text boxes", () => {
    const items = contextMenuTemplate({ isEditable: true, selectionText: "", editFlags: { ...flags, canCut: false, canCopy: false } })
    expect(items.map((i) => i.role ?? i.type)).toEqual(["cut", "copy", "paste", "separator", "selectAll"])
    expect(items[0].enabled).toBe(false)
    expect(items[2].enabled).toBe(true)
  })
})
