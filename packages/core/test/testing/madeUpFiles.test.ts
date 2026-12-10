import { describe, expect, test } from "vitest"
import { FileOutsideRootError, NotAFileError } from "../../src/platform/files"
import { MadeUpFiles } from "../../src/testing/index"

// A made-up moment in 2026 for a file's last change, and an earlier one for its making.
const CHANGED_AT = Date.parse("2026-04-14T09:30:00.250Z")
const MADE_AT = Date.parse("2026-02-02T08:00:00.000Z")

const encoded = (text: string): Uint8Array => new TextEncoder().encode(text)
const decoded = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

describe("MadeUpFiles", () => {
  test("lists a folder's names by name, with the folders its paths imply", async () => {
    const files = new MadeUpFiles([
      { path: "notes/plan.md", bytes: encoded("# Plan\n"), modifiedAt: CHANGED_AT, createdAt: MADE_AT },
      { path: "readme.md", size: 1_500 },
      { path: "Archive/2026/old.txt" },
      { path: "notes", kind: "directory", modifiedAt: CHANGED_AT, inode: 40 },
      { path: "notes-link", kind: "symlink", device: 2 }
    ])
    const folder = { kind: "directory", size: 0, modifiedAt: 0, createdAt: 0, device: 1, blocks: 0 }

    const listed = await files.entries(".")

    // The names listed take 1 to 5 by their places, 40 given; the folders only implied take 6 and 7, outermost first.
    expect(listed).toEqual([
      { name: "Archive", ...folder, inode: 6 },
      { name: "notes", ...folder, modifiedAt: CHANGED_AT, inode: 40 },
      { name: "notes-link", kind: "symlink", size: 0, modifiedAt: 0, createdAt: 0, inode: 5, device: 2, blocks: 0 },
      { name: "readme.md", kind: "file", size: 1_500, modifiedAt: 0, createdAt: 0, inode: 2, device: 1, blocks: 3 }
    ])
    expect(await files.entries("notes")).toEqual([
      { name: "plan.md", kind: "file", size: 7, modifiedAt: CHANGED_AT, createdAt: MADE_AT, inode: 1, device: 1, blocks: 1 }
    ])
    expect(await files.entries("Archive")).toEqual([{ name: "2026", ...folder, inode: 7 }])
    expect(await files.entries("Archive/2026")).toMatchObject([{ name: "old.txt", inode: 3 }])
    expect(await files.list(".")).toEqual(["Archive", "notes", "notes-link", "readme.md"])
    expect(await files.entry("readme.md")).toEqual(listed[3])
    expect(await files.entry(".")).toEqual({ name: "", ...folder, inode: 0 })
    expect(await files.stat("notes/plan.md")).toEqual({ size: 7, modifiedAt: CHANGED_AT, isDirectory: false })
    expect(await files.stat("Archive/2026/")).toEqual({ size: 0, modifiedAt: 0, isDirectory: true })
  })

  test("answers a file's first bytes up to the limit, in a buffer of their own", async () => {
    // A pooled Buffer is a view into a larger buffer, as bytes a test hands in may be.
    const handed = Buffer.from("0123456789")
    expect(handed.buffer.byteLength).toBeGreaterThan(10)
    const files = new MadeUpFiles([
      { path: "ten.txt", bytes: handed },
      { path: "empty.txt", size: 2_097_153 }
    ])

    const four = await files.readBytes("ten.txt", 4)
    const all = await files.readBytes("ten.txt", 100)
    const [fourRead, allRead] = [decoded(four), decoded(all)]
    four.fill(0)
    all.fill(0)
    const again = await files.readBytes("ten.txt", 100)

    expect([fourRead, allRead, decoded(again)]).toEqual(["0123", "0123456789", "0123456789"])
    for (const bytes of [four, all, again]) expect([bytes.byteOffset, bytes.buffer.byteLength]).toEqual([0, bytes.byteLength])
    expect(handed.toString()).toBe("0123456789")
    expect(await files.readBytes("empty.txt", 100)).toEqual(new Uint8Array(0))
  })

  test("reads a file's text as UTF-8 and keeps its byte order mark, as the real seam does, and refuses every write", async () => {
    const files = new MadeUpFiles([
      { path: "notes.md", bytes: Uint8Array.of(0xef, 0xbb, 0xbf, ...encoded("naïve café")) },
      { path: "latin.txt", bytes: Uint8Array.of(0x63, 0x61, 0x66, 0xe9) }
    ])

    await expect(files.writeText("notes.md", "written")).rejects.toMatchObject({ code: "EROFS" })
    await expect(files.writeText("new.md", "written")).rejects.toMatchObject({ code: "EROFS" })

    expect(await files.readText("notes.md")).toBe("\uFEFFnaïve café")
    expect(await files.readText("latin.txt")).toBe("caf\uFFFD")
    expect(await files.list(".")).toEqual(["latin.txt", "notes.md"])
  })

  test("reports a link as one that leads nowhere, and reads nothing but a file", async () => {
    const files = new MadeUpFiles([
      { path: "plan-link.md", kind: "symlink", size: 7 },
      { path: "archive", kind: "directory" },
      { path: "pipe", kind: "other" }
    ])

    expect(await files.entry("plan-link.md")).toMatchObject({ kind: "symlink", size: 7 })
    expect(await files.stat("plan-link.md")).toBeNull()
    expect(await files.entry("plan-link.md/under")).toBeNull()
    await expect(files.readBytes("plan-link.md", 100)).rejects.toMatchObject({ code: "ELOOP" })
    await expect(files.readText("plan-link.md")).rejects.toMatchObject({ code: "ENOENT" })
    await expect(files.entries("plan-link.md")).rejects.toMatchObject({ code: "ENOENT" })
    for (const way of ["archive", "pipe", "."]) await expect(files.readBytes(way, 100), way).rejects.toThrow(NotAFileError)
    await expect(files.readText("archive")).rejects.toMatchObject({ code: "EISDIR" })
    await expect(files.list("pipe")).rejects.toMatchObject({ code: "ENOTDIR" })
    expect(await files.stat("pipe")).toEqual({ size: 0, modifiedAt: 0, isDirectory: false })
  })

  test("throws a scripted error once, with its code", async () => {
    const files = new MadeUpFiles([{ path: "notes/plan.md", bytes: encoded("the plan") }, { path: "notes/old.md" }])
    files.fail("notes/plan.md", "EIO")
    files.fail("./notes/plan.md", "EMFILE")
    files.fail("notes", "EACCES")

    const top = await files.list(".")
    const refusedListing = files.entries("notes")
    await expect(refusedListing).rejects.toThrow(Error)
    await expect(refusedListing).rejects.toMatchObject({ code: "EACCES" })
    // A listing of the folder a name is in asks nothing of the name itself.
    const inside = await files.entries("notes")
    const failedRead = files.readBytes("notes/plan.md", 100)
    await expect(failedRead).rejects.toMatchObject({ code: "EIO" })
    await expect(files.entry("notes/plan.md")).rejects.toMatchObject({ code: "EMFILE" })
    const read = await files.readBytes("notes/plan.md", 100)

    expect(top).toEqual(["notes"])
    expect(inside.map(({ name }) => name)).toEqual(["old.md", "plan.md"])
    expect(decoded(read)).toBe("the plan")
    // As a file call of Node's, the error names the path: a test sees a caller that passes its message on.
    await expect(failedRead).rejects.toThrow("notes/plan.md")
  })

  test("puts another folder in the folder's place as the next listing of the folder itself begins", async () => {
    const files = new MadeUpFiles([{ path: "plan.md", bytes: encoded("the plan") }, { path: "notes/old.md" }])
    files.replaceAtNextListing(1_000, [{ path: "stranger.md", bytes: encoded("a stranger's notes") }])

    const before = await files.entry(".")
    // A listing of a folder inside it is not one of the folder itself.
    const inside = await files.entries("notes")
    const listed = await files.entries(".")
    const after = await files.entry(".")

    expect([before?.inode, after?.inode]).toEqual([0, 1_000])
    expect(inside.map(({ name }) => name)).toEqual(["old.md"])
    expect(listed.map(({ name }) => name)).toEqual(["stranger.md"])
    expect(await files.entry("plan.md")).toBeNull()
    expect(decoded(await files.readBytes("stranger.md", 100))).toBe("a stranger's notes")
    expect(await files.list(".")).toEqual(["stranger.md"])
  })

  test("answers null for a path where nothing is", async () => {
    const files = new MadeUpFiles([{ path: "note.txt", bytes: encoded("text") }, { path: "notes/plan.md" }])

    for (const way of ["absent.txt", "absent/deeper.txt", "note.txt/under", "notes/absent.md"]) {
      expect(await files.entry(way), way).toBeNull()
      expect(await files.stat(way), way).toBeNull()
    }
    await expect(files.readBytes("absent.txt", 10)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(files.readText("note.txt/under")).rejects.toMatchObject({ code: "ENOTDIR" })
    await expect(files.list("absent")).rejects.toMatchObject({ code: "ENOENT" })
    await expect(files.entries("note.txt")).rejects.toMatchObject({ code: "ENOTDIR" })
  })

  test("refuses a path that leads out of the folder, which has no place on a disk", async () => {
    const files = new MadeUpFiles([{ path: "notes/plan.md" }])

    for (const way of ["..", "../notes/plan.md", "notes/../../plan.md", "/notes/plan.md"]) {
      await expect(files.entry(way), way).rejects.toThrow(FileOutsideRootError)
      await expect(files.entries(way), way).rejects.toThrow(FileOutsideRootError)
      await expect(files.readBytes(way, 10), way).rejects.toThrow(FileOutsideRootError)
      await expect(files.readText(way), way).rejects.toThrow(FileOutsideRootError)
      await expect(files.list(way), way).rejects.toThrow(FileOutsideRootError)
      await expect(files.stat(way), way).rejects.toThrow(FileOutsideRootError)
      await expect(files.writeText(way, "text"), way).rejects.toThrow(FileOutsideRootError)
      expect(() => files.fail(way, "EIO"), way).toThrow(FileOutsideRootError)
    }
    expect(await files.entry("notes/../notes/plan.md")).toMatchObject({ name: "plan.md" })
  })

  test("refuses a made-up folder that no disk could hold", () => {
    expect(() => new MadeUpFiles([{ path: "plan.md" }, { path: "./plan.md" }])).toThrow("the made-up folder holds ./plan.md already")
    expect(() => new MadeUpFiles([{ path: "." }])).toThrow("the made-up folder holds . already")
    expect(() => new MadeUpFiles([{ path: "plan.md/draft.md" }, { path: "plan.md" }])).toThrow(
      "plan.md is of kind file, and cannot hold plan.md/draft.md"
    )
  })

  test("lists 200,001 names of one folder", async () => {
    const names = Array.from({ length: 200_001 }, (_, at) => `note-${String(at).padStart(6, "0")}.md`)
    const files = new MadeUpFiles(names.toReversed().map((name) => ({ path: name })))

    const listed = await files.entries(".")

    expect(listed.map(({ name }) => name)).toEqual(names)
    expect(listed[0]).toEqual({
      name: "note-000000.md",
      kind: "file",
      size: 0,
      modifiedAt: 0,
      createdAt: 0,
      inode: 200_001,
      device: 1,
      blocks: 0
    })
    expect(await files.list(".")).toEqual(names)
  })
})
