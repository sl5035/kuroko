import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { ForbiddenError, StreamGoneError, UnavailableError } from "../../../src/connectors/errors"
import { FolderTooLargeError } from "../../../src/connectors/localfs/errors"
import { type FolderWalk, WALK_LIMITS, walkFolder, type WalkScope } from "../../../src/connectors/localfs/walk"
import type { Files } from "../../../src/platform/files"
import { createTestPlatform, type MadeUpEntry, MadeUpFiles } from "../../../src/testing/index"
import { ownTempHome } from "../../platform/support"

const WHOLE: WalkScope = { whole: true }
// A process run as root may list any folder, and CI runs the tests as another user.
const AS_ROOT = process.getuid?.() === 0

/** A folder of the test's own that holds each file with its text, and the folders on the way to each. */
function folderOf(texts: Record<string, string>): string {
  const folder = path.join(ownTempHome().home, "notes")
  fs.mkdirSync(folder)
  for (const [name, text] of Object.entries(texts)) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true })
    fs.writeFileSync(path.join(folder, name), text)
  }
  return folder
}

/** The real files of a folder, confined to it. */
const filesOf = (folder: string): Files => createTestPlatform().files(folder)

/** The keys of the files a walk found, in the order it found them. */
const keysOf = ({ files }: FolderWalk): string[] => files.map(({ key }) => key)

/** As many made-up names as asked, none of them read, the last one in a folder of its own. */
function pictures(count: number): MadeUpEntry[] {
  return [...Array.from({ length: count - 2 }, (_, at) => ({ path: `picture-${at}.png` })), { path: "more/last.png" }]
}

/** As many made-up notes to read as asked, in ten folders. */
function notes(count: number): MadeUpEntry[] {
  return Array.from({ length: count }, (_, at) => ({ path: `notes/${at % 10}/note-${at}.md` }))
}

describe("walkFolder, on real folders", () => {
  test("finds the four kinds of file in any letter case, and no other", async () => {
    const folder = folderOf({
      "plan.md": "# Plan",
      "Weekly.MD": "# Week",
      "Notes.Markdown": "notes",
      "todo.TXT": "todo",
      "report.pdf": "%PDF-1.7",
      "photo.png": "",
      "data.json": "{}",
      README: "read me",
      "plan.md.bak": "",
      "notes.mdx": "",
      "slides.key": "",
      "archive.pdf.zip": ""
    })
    const files = filesOf(folder)

    const walk = await walkFolder(files, WHOLE)

    expect(keysOf(walk)).toEqual(["Notes.Markdown", "Weekly.MD", "plan.md", "report.pdf", "todo.TXT"])
    expect(walk.files[2]).toEqual({ key: "plan.md", raw: "plan.md", entry: await files.entry("plan.md") })
    expect(walk).toMatchObject({ root: await files.entry("."), unseen: [], entries: 12, duplicates: 0, scopeGone: false })
  })

  test("enters no folder of a dot, node_modules or a package, and enters Library, build and dist", async () => {
    const skipped = [
      ...[".obsidian", ".git", "node_modules", "Preview.app", "Loud.APP", "Plugin.bundle", "Kit.framework", "Photos.photoslibrary"],
      ...["Tool.xcodeproj", "Tool.xcworkspace", "Letter.rtfd", "Essay.Pages", "Budget.numbers", "Talk.key", "Disk.sparsebundle"]
    ]
    const entered = ["Library", "build", "dist", "target", "venv", "__pycache__"]
    const folder = folderOf(Object.fromEntries([...skipped, ...entered].map((name) => [`${name}/note.md`, "a note"])))

    const walk = await walkFolder(filesOf(folder), WHOLE)

    expect(keysOf(walk)).toEqual([
      "Library/note.md",
      "__pycache__/note.md",
      "build/note.md",
      "dist/note.md",
      "target/note.md",
      "venv/note.md"
    ])
    // The folder's 21 names and one in each folder entered: no folder skipped was even listed.
    expect(walk).toMatchObject({ unseen: [], entries: 27 })
  })

  test("reads no link, no hidden file and no drawing kept as Markdown", async () => {
    const folder = folderOf({
      "plan.md": "the plan",
      ".draft.md": "a hidden draft",
      ".minutes.md.icloud": "",
      "Drawing 2026-04-14.excalidraw.md": "a drawing",
      "Sketch.Excalidraw.MD": "a drawing",
      "notes/inside.md": "inside"
    })
    fs.symlinkSync(path.join(folder, "plan.md"), path.join(folder, "link.md"))
    fs.symlinkSync(path.join(folder, "notes"), path.join(folder, "notes-link"))

    const walk = await walkFolder(filesOf(folder), WHOLE)

    expect(keysOf(walk)).toEqual(["notes/inside.md", "plan.md"])
  })

  test("reads a file 32 folders down, and lists the 33rd folder as unseen", async () => {
    const down = (levels: number): string => Array.from({ length: levels }, (_, at) => `d${at + 1}`).join("/")
    const folder = folderOf({ [`${down(32)}/deep.md`]: "deep", [`${down(33)}/deeper.md`]: "deeper" })

    const walk = await walkFolder(filesOf(folder), WHOLE)

    expect(keysOf(walk)).toEqual([`${down(32)}/deep.md`])
    expect(walk.unseen).toEqual([down(33)])
    expect(WALK_LIMITS.depth).toBe(32)
  })

  test.skipIf(AS_ROOT)("lists a folder it may not enter as unseen and walks on", async () => {
    const folder = folderOf({ "first.md": "first", "locked/secret.md": "secret", "then/last.md": "last" })
    const locked = path.join(folder, "locked")
    onTestFinished(() => fs.chmodSync(locked, 0o700))
    fs.chmodSync(locked, 0o000)

    const walk = await walkFolder(filesOf(folder), WHOLE)

    expect(keysOf(walk)).toEqual(["first.md", "then/last.md"])
    expect(walk.unseen).toEqual(["locked"])
  })

  test("keys a file by its path in NFC and keeps the spelling on disk", async () => {
    const decomposed = "Cafe\u0301/re\u0301sume\u0301.md"
    const folder = folderOf({ [decomposed]: "a résumé" })

    const walk = await walkFolder(filesOf(folder), WHOLE)

    expect(walk.files.map(({ key, raw }) => ({ key, raw }))).toEqual([{ key: "Caf\u00e9/r\u00e9sum\u00e9.md", raw: decomposed }])
  })

  test("walks one name of a file with two links, and counts the other", async () => {
    const folder = folderOf({ "plan.md": "the plan", "notes/minutes.md": "the minutes" })
    fs.linkSync(path.join(folder, "plan.md"), path.join(folder, "same-plan.md"))
    fs.linkSync(path.join(folder, "notes/minutes.md"), path.join(folder, "other-minutes.md"))

    const walk = await walkFolder(filesOf(folder), WHOLE)

    // Depth first, by name: the minutes inside their folder come before their other name, beside the folder.
    expect(keysOf(walk)).toEqual(["notes/minutes.md", "plan.md"])
    expect(walk.duplicates).toBe(2)
  })

  test("walks only the files directly in the folder for top, and one folder found by its inode for a folder's stream, also after it was renamed", async () => {
    const folder = folderOf({
      "top.md": "top",
      "photo.png": "",
      "Projects/plan.md": "the plan",
      "Projects/deep/more.md": "more",
      "Other/else.md": "else"
    })
    const files = filesOf(folder)
    const projects = fs.lstatSync(path.join(folder, "Projects")).ino

    const top = await walkFolder(files, { top: true })
    const before = await walkFolder(files, { inode: projects })
    fs.renameSync(path.join(folder, "Projects"), path.join(folder, "Work"))
    const after = await walkFolder(files, { inode: projects })

    expect(keysOf(top)).toEqual(["top.md"])
    expect(top).toMatchObject({ unseen: [], entries: 4, scopeGone: false })
    expect(keysOf(before)).toEqual(["Projects/deep/more.md", "Projects/plan.md"])
    expect(keysOf(after)).toEqual(["Work/deep/more.md", "Work/plan.md"])
    // The folder's own names are where the stream's folder is looked for, not what the stream holds.
    expect(after).toMatchObject({ unseen: [], entries: 3, scopeGone: false })
  })

  test("says a folder's stream is gone when its folder is, and when it was renamed to a dot name", async () => {
    const folder = folderOf({ "Projects/plan.md": "the plan", "Work/task.md": "a task", "top.md": "top" })
    const files = filesOf(folder)
    const projects = fs.lstatSync(path.join(folder, "Projects")).ino
    const work = fs.lstatSync(path.join(folder, "Work")).ino

    fs.rmSync(path.join(folder, "Projects"), { recursive: true })
    fs.renameSync(path.join(folder, "Work"), path.join(folder, ".Work"))

    expect(await walkFolder(files, { inode: projects })).toMatchObject({ files: [], unseen: [], scopeGone: true })
    expect(await walkFolder(files, { inode: work })).toMatchObject({ files: [], unseen: [], scopeGone: true })
  })

  test("stops as unavailable where the folder is not there, and as gone where a file is in its place", async () => {
    const { home } = ownTempHome()
    fs.writeFileSync(path.join(home, "notes"), "a file where the folder was")

    await expect(walkFolder(filesOf(path.join(home, "absent")), WHOLE)).rejects.toThrow(UnavailableError)
    await expect(walkFolder(filesOf(path.join(home, "notes")), WHOLE)).rejects.toThrow(StreamGoneError)
  })

  test.skipIf(AS_ROOT)("stops as forbidden where it may not list the folder itself", async () => {
    const folder = folderOf({ "plan.md": "the plan" })
    onTestFinished(() => fs.chmodSync(folder, 0o700))
    fs.chmodSync(folder, 0o000)

    await expect(walkFolder(filesOf(folder), WHOLE)).rejects.toThrow(ForbiddenError)
  })
})

describe("walkFolder, on made-up folders", () => {
  test("takes 200,000 entries and refuses 200,001", async () => {
    const taken = await walkFolder(new MadeUpFiles(pictures(200_000)), WHOLE)
    // One name more, in the folder inside: the count runs across the walk's listings.
    const refused = await walkFolder(new MadeUpFiles(pictures(200_001)), WHOLE).catch((err: unknown) => err)

    expect(taken).toMatchObject({ files: [], entries: 200_000 })
    expect(refused).toBeInstanceOf(FolderTooLargeError)
    expect(refused).toMatchObject({ code: "too_many_files", message: "the folder holds more than 200000 entries" })
  })

  test("takes 50,000 files and refuses 50,001", async () => {
    const taken = await walkFolder(new MadeUpFiles(notes(50_000)), WHOLE)
    const refused = await walkFolder(new MadeUpFiles(notes(50_001)), WHOLE).catch((err: unknown) => err)

    expect(taken.files).toHaveLength(50_000)
    expect(refused).toBeInstanceOf(FolderTooLargeError)
    expect(refused).toMatchObject({ code: "too_many_files", message: "the folder holds more than 50000 files to read" })
  })

  test("leaves out a second file of one key and counts it", async () => {
    // Two spellings of one name are two files on Linux, as they are in a made-up folder; to the manifest they are one key.
    const files = new MadeUpFiles([
      { path: "Caf\u00e9.md" },
      { path: "Cafe\u0301.md" },
      { path: "R\u00e9sum\u00e9s/plan.md" },
      { path: "Re\u0301sume\u0301s/plan.md" }
    ])

    const walk = await walkFolder(files, WHOLE)

    // By name, the decomposed spelling comes first, and is kept.
    expect(walk.files.map(({ key, raw }) => [key, raw])).toEqual([
      ["Caf\u00e9.md", "Cafe\u0301.md"],
      ["R\u00e9sum\u00e9s/plan.md", "Re\u0301sume\u0301s/plan.md"]
    ])
    expect(walk.duplicates).toBe(2)
  })

  test("reads nothing that is not a file, whatever its name", async () => {
    const files = new MadeUpFiles([
      { path: "pipe.md", kind: "other" },
      { path: "link.md", kind: "symlink" },
      { path: "Notes.md", kind: "directory" },
      { path: "Notes.md/plan.md" }
    ])

    const walk = await walkFolder(files, WHOLE)

    // A folder named as a file to read is a folder, and entered.
    expect(keysOf(walk)).toEqual(["Notes.md/plan.md"])
  })

  test("enters no folder on another device than the folder's own, and takes such a folder's stream as gone", async () => {
    const files = new MadeUpFiles([
      { path: "Disk", kind: "directory", device: 2, inode: 40 },
      { path: "Disk/plan.md" },
      { path: "notes.md" }
    ])

    const whole = await walkFolder(files, WHOLE)
    const stream = await walkFolder(files, { inode: 40 })

    expect(keysOf(whole)).toEqual(["notes.md"])
    expect(whole).toMatchObject({ unseen: [], entries: 2 })
    expect(stream).toMatchObject({ files: [], scopeGone: true })
  })

  test("lists a folder whose listing failed in any way as unseen, by its key, and a folder's stream so as well", async () => {
    const decomposed = "Re\u0301sume\u0301s"
    const files = new MadeUpFiles([{ path: decomposed, kind: "directory", inode: 40 }, { path: `${decomposed}/plan.md` }, { path: "z.md" }])

    files.fail(decomposed, "EIO")
    const whole = await walkFolder(files, WHOLE)
    files.fail(decomposed, "ENOENT")
    const stream = await walkFolder(files, { inode: 40 })

    expect(keysOf(whole)).toEqual(["z.md"])
    expect(whole.unseen).toEqual(["R\u00e9sum\u00e9s"])
    // Unseen, and not gone: what the stream holds stays as it was.
    expect(stream).toMatchObject({ files: [], unseen: ["R\u00e9sum\u00e9s"], scopeGone: false })
  })

  test("stops as forbidden for EPERM on the folder itself, and as unavailable for any other failure of it", async () => {
    const failing = (code: string): MadeUpFiles => {
      const files = new MadeUpFiles([{ path: "plan.md" }])
      files.fail(".", code)
      return files
    }

    await expect(walkFolder(failing("EPERM"), WHOLE)).rejects.toThrow(ForbiddenError)
    await expect(walkFolder(failing("EIO"), WHOLE)).rejects.toThrow(UnavailableError)
    await expect(walkFolder(failing("ELOOP"), WHOLE)).rejects.toThrow(UnavailableError)
  })
})
