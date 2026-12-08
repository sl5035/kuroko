import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, onTestFinished, test, vi } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import {
  canonicalPath,
  type FileEntry,
  FileOutsideRootError,
  type Files,
  isInside,
  nodeFiles,
  NotAFileError,
  realPathOf
} from "../../src/platform/files"
import { createPlatform } from "../../src/platform/index"
import { errorFields } from "../../src/platform/logger"
import { createTestPlatform, MemoryLogger } from "../../src/testing/index"
import { fileMode, ownTempHome } from "./support"

const REPOSITORY = path.resolve(import.meta.dirname, "../../../..")
const FIXTURES = path.join(REPOSITORY, "fixtures")
const SECRET = "what a file outside the folder holds"
const NOT_TEMPORARY = /is not inside the temporary directory/
// Outside the temporary directory wherever the repository lies, which may itself be inside it.
const ABOVE_TEMPORARY = path.dirname(fs.realpathSync(os.tmpdir()))

/**
 * A folder to confine files to and a folder beside it that holds one file, both in the test's own temporary folder.
 * The second is named to start as the first does, so a check that compared only their first characters would let it through.
 */
function folders(): { root: string; outside: string } {
  const { home } = ownTempHome()
  const root = path.join(home, "root")
  const outside = path.join(home, "root-outside")
  fs.mkdirSync(root)
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, "secret.txt"), SECRET)
  return { root, outside }
}

/** Asks everything a Files can do of one path, and expects each to be refused as leading outside the folder. */
async function expectRefused(files: Files, way: string): Promise<void> {
  await expect(files.readText(way), `reading ${way}`).rejects.toThrow(FileOutsideRootError)
  await expect(files.writeText(way, "written from inside"), `writing ${way}`).rejects.toThrow(FileOutsideRootError)
  await expect(files.list(way), `listing ${way}`).rejects.toThrow(FileOutsideRootError)
  await expect(files.stat(way), `stat of ${way}`).rejects.toThrow(FileOutsideRootError)
}

/** Expects the folder beside the confined one to be exactly as `folders` left it. */
function expectUntouched(outside: string): void {
  expect(fs.readdirSync(outside)).toEqual(["secret.txt"])
  expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe(SECRET)
}

// A made-up moment in 2026 for a file's last change: a quarter of a second, which a Mac and Linux both keep exactly.
const CHANGED_AT = new Date("2026-04-14T09:30:00.250Z")

/** What lstat says of a path that a Mac and Linux, or two runs, give otherwise: the test reads it from lstat itself. */
function asTheSystemKeepsIt(file: string): Pick<FileEntry, "createdAt" | "inode" | "device" | "blocks"> {
  const { birthtimeMs, ino, dev, blocks } = fs.lstatSync(file)
  return { createdAt: birthtimeMs, inode: ino, device: dev, blocks }
}

describe("nodeFiles", () => {
  test("reads a file by its path from the folder, or by an absolute path inside the folder", async () => {
    const { root } = folders()
    fs.mkdirSync(path.join(root, "notes"))
    fs.writeFileSync(path.join(root, "notes", "plan.md"), "the plan")
    const files = nodeFiles(root)

    expect(await files.readText("notes/plan.md")).toBe("the plan")
    expect(await files.readText("notes/../notes/./plan.md")).toBe("the plan")
    expect(await files.readText(path.join(root, "notes", "plan.md"))).toBe("the plan")
  })

  test("writes a new file and replaces an existing one, each readable by its owner only", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "old.txt"), "before")
    fs.chmodSync(path.join(root, "old.txt"), 0o644)
    const files = nodeFiles(root)

    await files.writeText("new.txt", "first")
    await files.writeText("old.txt", "after")

    expect(fs.readFileSync(path.join(root, "new.txt"), "utf8")).toBe("first")
    expect(fs.readFileSync(path.join(root, "old.txt"), "utf8")).toBe("after")
    expect([fileMode(path.join(root, "new.txt")), fileMode(path.join(root, "old.txt"))]).toEqual(["600", "600"])
  })

  test("replaces a file in one step: whoever holds the old file open still reads all of it, and no other file is left", async () => {
    const { root } = folders()
    const file = path.join(root, "state.json")
    fs.writeFileSync(file, "the old text")
    const held = fs.openSync(file, "r")
    onTestFinished(() => fs.closeSync(held))

    await nodeFiles(root).writeText("state.json", "the new text, which is longer")

    expect(fs.readFileSync(held, "utf8")).toBe("the old text")
    expect(fs.readFileSync(file, "utf8")).toBe("the new text, which is longer")
    expect(fs.readdirSync(root)).toEqual(["state.json"])
  })

  test("writes to one file at the same moment do not meet: all succeed, and the file ends as one of their texts, whole", async () => {
    const { root } = folders()
    const files = nodeFiles(root)
    const texts = Array.from({ length: 20 }, (_, n) => `text ${n} `.repeat(2_000))

    await Promise.all(texts.map((text) => files.writeText("state.txt", text)))

    expect(texts).toContain(fs.readFileSync(path.join(root, "state.txt"), "utf8"))
    expect(fs.readdirSync(root)).toEqual(["state.txt"])
  })

  test("makes its temporary file in the folder of the file it writes", async () => {
    const { root } = folders()
    const longAgoSeconds = 1_000_000
    fs.mkdirSync(path.join(root, "sub"))
    fs.utimesSync(root, longAgoSeconds, longAgoSeconds)

    await nodeFiles(root).writeText("sub/note.txt", "text")

    // A file made anywhere else in the folder, however briefly, would have moved that folder's modification time to now.
    expect(fs.statSync(root).mtimeMs).toBe(longAgoSeconds * 1000)
    expect(fs.readdirSync(path.join(root, "sub"))).toEqual(["note.txt"])
  })

  test("a write that fails leaves no temporary file behind", async () => {
    const { root } = folders()
    fs.mkdirSync(path.join(root, "taken"))
    const files = nodeFiles(root)

    await expect(files.writeText("taken", "text")).rejects.toMatchObject({ code: "EISDIR" })
    await expect(files.writeText("absent/note.txt", "text")).rejects.toMatchObject({ code: "ENOENT" })

    expect(fs.readdirSync(root)).toEqual(["taken"])
    expect(fs.readdirSync(path.join(root, "taken"))).toEqual([])
  })

  test("lists the names in its folder and in a folder under it, sorted", async () => {
    const { root } = folders()
    for (const name of ["m.txt", "b.txt", "Z.txt", "a.txt", "k.jsonl", "c.txt", "10.txt", "9.txt", "x.txt", "d.txt"]) {
      fs.writeFileSync(path.join(root, name), "")
    }
    fs.mkdirSync(path.join(root, "sub"))
    for (const name of ["second", "first"]) fs.writeFileSync(path.join(root, "sub", name), "")
    const files = nodeFiles(root)

    expect(await files.list(".")).toEqual([
      "10.txt",
      "9.txt",
      "Z.txt",
      "a.txt",
      "b.txt",
      "c.txt",
      "d.txt",
      "k.jsonl",
      "m.txt",
      "sub",
      "x.txt"
    ])
    expect(await files.list("sub")).toEqual(["first", "second"])
    expect(await files.list(root)).toEqual(await files.list("."))
  })

  test("listing a folder that is not there fails as the file system does", async () => {
    const { root } = folders()

    await expect(nodeFiles(root).list("absent")).rejects.toMatchObject({ code: "ENOENT" })
  })

  test("stat gives the size in bytes, the modification time in milliseconds and whether it is a folder", async () => {
    const { root } = folders()
    fs.mkdirSync(path.join(root, "sub"))
    fs.writeFileSync(path.join(root, "note.txt"), "héllo")
    fs.utimesSync(path.join(root, "note.txt"), 1_700_000_000, 1_700_000_000)
    const files = nodeFiles(root)

    expect(await files.stat("note.txt")).toEqual({ size: 6, modifiedAt: 1_700_000_000_000, isDirectory: false })
    expect(await files.stat("sub")).toMatchObject({ isDirectory: true })
    expect(await files.stat(".")).toMatchObject({ isDirectory: true })
  })

  test("stat is null where nothing is: a missing name, a name in a missing folder, a name under a file", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "note.txt"), "text")
    const files = nodeFiles(root)

    expect(await files.stat("absent.txt")).toBeNull()
    expect(await files.stat("absent/deeper.txt")).toBeNull()
    expect(await files.stat("note.txt/under")).toBeNull()
  })

  test("refuses a path that leads out of its folder as written, whatever is asked of it", async () => {
    const { root, outside } = folders()
    fs.mkdirSync(path.join(root, "sub"))
    const files = nodeFiles(root)

    await expectRefused(files, "../root-outside/secret.txt")
    await expectRefused(files, "sub/../../root-outside/secret.txt")
    await expectRefused(files, path.join(outside, "secret.txt"))
    await expectRefused(files, "../root-outside/absent.txt")
    await expectRefused(files, "../root-outside")
    await expectRefused(files, "..")
    await expectRefused(files, path.parse(root).root)

    expectUntouched(outside)
  })

  test("refuses to write the folder itself as a file, which would put the temporary file beside the folder", async () => {
    const { root } = folders()
    const above = path.dirname(root)
    const longAgoSeconds = 1_000_000
    fs.utimesSync(above, longAgoSeconds, longAgoSeconds)
    const files = nodeFiles(root)
    const unmade = nodeFiles(path.join(root, "unmade"))

    for (const way of [".", "", root, "sub/.."]) {
      await expect(files.writeText(way, "text"), `writing ${JSON.stringify(way)}`).rejects.toThrow(FileOutsideRootError)
    }
    await expect(unmade.writeText(".", "text")).rejects.toMatchObject({
      message: "a path names the folder its files are confined to, not a file inside it",
      path: ".",
      folder: path.join(root, "unmade")
    })

    // A file made beside the folder, however briefly, would have moved the modification time of the folder above to now.
    expect(fs.statSync(above).mtimeMs).toBe(longAgoSeconds * 1000)
    expect(fs.readdirSync(root)).toEqual([])
  })

  test("refuses a symlink in its folder that points outside, to a file or to a folder", async () => {
    const { root, outside } = folders()
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "file-link"))
    fs.symlinkSync(outside, path.join(root, "folder-link"))
    const files = nodeFiles(root)

    await expectRefused(files, "file-link")
    await expectRefused(files, "folder-link")
    await expectRefused(files, "folder-link/secret.txt")
    await expectRefused(files, "folder-link/absent.txt")
    await expectRefused(files, path.join(root, "folder-link", "secret.txt"))

    expectUntouched(outside)
  })

  test("follows a symlink made after it was built", async () => {
    const { root, outside } = folders()
    const files = nodeFiles(root)
    fs.mkdirSync(path.join(root, "sub"))
    await files.writeText("sub/note.txt", "inside")
    fs.rmSync(path.join(root, "sub"), { recursive: true })
    fs.symlinkSync(outside, path.join(root, "sub"))

    await expectRefused(files, "sub/note.txt")

    expectUntouched(outside)
  })

  test("follows a symlink that stays inside its folder, and writes to what the link names", async () => {
    const { root } = folders()
    fs.mkdirSync(path.join(root, "real"))
    fs.writeFileSync(path.join(root, "real", "note.txt"), "inside")
    fs.symlinkSync(path.join(root, "real"), path.join(root, "folder-link"))
    fs.symlinkSync(path.join(root, "real", "note.txt"), path.join(root, "file-link"))
    const files = nodeFiles(root)

    expect(await files.readText("folder-link/note.txt")).toBe("inside")
    expect(await files.list("folder-link")).toEqual(["note.txt"])
    await files.writeText("file-link", "rewritten")

    expect(fs.readFileSync(path.join(root, "real", "note.txt"), "utf8")).toBe("rewritten")
    expect(fs.lstatSync(path.join(root, "file-link")).isSymbolicLink()).toBe(true)
  })

  test("a link that leads nowhere is only a name: nothing is read through it, and a write replaces the link itself", async () => {
    const { root, outside } = folders()
    fs.symlinkSync(path.join(outside, "absent.txt"), path.join(root, "dangling"))
    const files = nodeFiles(root)

    expect(await files.stat("dangling")).toBeNull()
    await expect(files.readText("dangling")).rejects.toMatchObject({ code: "ENOENT" })
    await files.writeText("dangling", "kept inside")

    expect(fs.lstatSync(path.join(root, "dangling")).isSymbolicLink()).toBe(false)
    expect(fs.readFileSync(path.join(root, "dangling"), "utf8")).toBe("kept inside")
    expectUntouched(outside)
  })

  test("is confined to where its folder really is, when the folder is named through a symlink", async () => {
    const { root, outside } = folders()
    const link = path.join(path.dirname(root), "link-to-root")
    fs.symlinkSync(root, link)
    fs.writeFileSync(path.join(root, "note.txt"), "inside")
    const files = nodeFiles(link)

    expect(await files.readText("note.txt")).toBe("inside")
    expect(await files.readText(path.join(link, "note.txt"))).toBe("inside")
    expect(await files.readText(path.join(root, "note.txt"))).toBe("inside")
    await expectRefused(files, path.join(outside, "secret.txt"))
  })

  test("its refusal is a KurokoError that carries the path and the folder beside a message that names neither", async () => {
    const { root } = folders()

    const refusal = await nodeFiles(root)
      .readText("../root-outside/secret.txt")
      .catch((err: unknown) => err)

    expect(refusal).toBeInstanceOf(KurokoError)
    expect(refusal).toMatchObject({
      name: "FileOutsideRootError",
      message: "a path leads outside the folder its files are confined to",
      path: "../root-outside/secret.txt",
      folder: root
    })
  })

  test("what may be logged of its refusal holds neither the path nor the folder: both can be a user's own names", async () => {
    const { root } = folders()
    fs.symlinkSync(path.join(path.dirname(root), "root-outside", "secret.txt"), path.join(root, "diary.jsonl"))

    const refusal = await nodeFiles(root)
      .readText("diary.jsonl")
      .catch((err: unknown) => err)

    expect(errorFields(refusal)).toEqual({
      error: "FileOutsideRootError",
      message: "a path leads outside the folder its files are confined to"
    })
    expect(JSON.stringify(errorFields(refusal))).not.toContain(path.basename(path.dirname(root)))
  })
})

describe("nodeFiles, for what lstat says of a name and a file's first bytes", () => {
  test("lists each name of a folder with its kind, size and times, by name", async () => {
    const { root } = folders()
    const at = (name: string): string => path.join(root, name)
    fs.writeFileSync(at("plan.md"), "# Plan\n")
    fs.writeFileSync(at("Notes.txt"), "héllo")
    fs.mkdirSync(at("archive"))
    for (const name of ["plan.md", "Notes.txt", "archive"]) fs.utimesSync(at(name), CHANGED_AT, CHANGED_AT)
    const files = nodeFiles(root)

    const listed = await files.entries(".")

    expect(listed).toEqual([
      { name: "Notes.txt", kind: "file", size: 6, modifiedAt: CHANGED_AT.getTime(), ...asTheSystemKeepsIt(at("Notes.txt")) },
      {
        name: "archive",
        kind: "directory",
        size: fs.lstatSync(at("archive")).size,
        modifiedAt: CHANGED_AT.getTime(),
        ...asTheSystemKeepsIt(at("archive"))
      },
      { name: "plan.md", kind: "file", size: 7, modifiedAt: CHANGED_AT.getTime(), ...asTheSystemKeepsIt(at("plan.md")) }
    ])
    expect(await files.entries(root)).toEqual(listed)
    expect(await files.entry("plan.md")).toEqual(listed[2])
    expect(await files.entry(".")).toEqual({
      name: "root",
      kind: "directory",
      size: fs.lstatSync(root).size,
      modifiedAt: fs.lstatSync(root).mtimeMs,
      ...asTheSystemKeepsIt(root)
    })
  })

  test("looks at two names of a folder at once, and never more", async () => {
    const { root } = folders()
    for (let note = 1; note <= 10; note += 1) fs.writeFileSync(path.join(root, `note-${note}.md`), "a line")
    const lstat = fs.promises.lstat
    const underWay = { now: 0, most: 0 }
    // Counted at Node itself: a volume that stops answering holds as many of Node's four file threads as calls are under way.
    const looks = vi.spyOn(fs.promises, "lstat").mockImplementation(async (...args) => {
      underWay.now += 1
      underWay.most = Math.max(underWay.most, underWay.now)
      try {
        return await lstat(...args)
      } finally {
        underWay.now -= 1
      }
    })
    onTestFinished(() => looks.mockRestore())

    expect(await nodeFiles(root).entries(".")).toHaveLength(10)
    expect(looks).toHaveBeenCalledTimes(10)
    expect(underWay.most).toBe(2)
  })

  test("reports a symbolic link as one and lists nothing behind it", async () => {
    const { root, outside } = folders()
    fs.mkdirSync(path.join(root, "notes"))
    fs.writeFileSync(path.join(root, "notes", "plan.md"), "the plan")
    fs.symlinkSync(path.join(root, "notes"), path.join(root, "notes-link"))
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "secret-link"))
    fs.symlinkSync(path.join(root, "gone.txt"), path.join(root, "dangling"))
    const files = nodeFiles(root)

    const listed = await files.entries(".")

    expect(listed.map(({ name, kind }) => [name, kind])).toEqual([
      ["dangling", "symlink"],
      ["notes", "directory"],
      ["notes-link", "symlink"],
      ["secret-link", "symlink"]
    ])
    // The link's own size and inode, never those of what it leads to.
    const link = fs.lstatSync(path.join(root, "secret-link"))
    expect(listed[3]).toMatchObject({ size: link.size, inode: link.ino })
    expect(await files.entry("secret-link")).toEqual(listed[3])
    expect(await files.entry("dangling")).toMatchObject({ kind: "symlink" })
    expectUntouched(outside)
  })

  test("keeps a file's inode when it is renamed or moved, and gives a file saved through a temporary file another", async () => {
    const { root } = folders()
    const at = (name: string): string => path.join(root, name)
    fs.mkdirSync(at("notes"))
    fs.mkdirSync(at("archive"))
    fs.writeFileSync(at("notes/plan.md"), "the plan")
    const files = nodeFiles(root)
    const first = await files.entry("notes/plan.md")

    fs.renameSync(at("notes/plan.md"), at("notes/plan-v2.md"))
    const renamed = await files.entry("notes/plan-v2.md")
    fs.renameSync(at("notes/plan-v2.md"), at("archive/plan-v2.md"))
    const moved = await files.entry("archive/plan-v2.md")
    // As an editor saves: the new text is written beside the file, then moved over it.
    fs.writeFileSync(at("archive/.plan-v2.md.tmp"), "the plan, saved again")
    fs.renameSync(at("archive/.plan-v2.md.tmp"), at("archive/plan-v2.md"))
    const saved = await files.entry("archive/plan-v2.md")

    expect(first?.inode).toBeTypeOf("number")
    expect([renamed?.inode, moved?.inode]).toEqual([first?.inode, first?.inode])
    expect(saved?.inode).not.toBe(first?.inode)
  })

  test("keeps a file's inode and birth time for each of its two links", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "plan.md"), "the plan")
    fs.linkSync(path.join(root, "plan.md"), path.join(root, "same-plan.md"))

    const listed = await nodeFiles(root).entries(".")

    expect(listed.map(({ name }) => name)).toEqual(["plan.md", "same-plan.md"])
    expect(listed[1]).toMatchObject({ inode: listed[0]?.inode, createdAt: listed[0]?.createdAt })
  })

  // A file whose content iCloud Drive took off the Mac looks the same: a size, and no block on disk.
  test("reports a file of 10,240 bytes made by truncation with no block on disk", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "sparse.bin"), "")
    fs.truncateSync(path.join(root, "sparse.bin"), 10_240)

    expect(await nodeFiles(root).entry("sparse.bin")).toMatchObject({ kind: "file", size: 10_240, blocks: 0 })
  })

  test("reads at most the limit of a file's bytes, in an array that owns its whole buffer", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "ten.txt"), "0123456789")
    const files = nodeFiles(root)

    const four = await files.readBytes("ten.txt", 4)
    const all = await files.readBytes("ten.txt", 100)

    expect(new TextDecoder().decode(four)).toBe("0123")
    expect(new TextDecoder().decode(all)).toBe("0123456789")
    for (const bytes of [four, all]) expect([bytes.byteOffset, bytes.buffer.byteLength]).toEqual([0, bytes.byteLength])
  })

  // A plain open of a FIFO waits for a writer for ever, and holds one of the threads Node runs file calls on all the while.
  test("refuses a FIFO in place of a file, and returns", async () => {
    const { root } = folders()
    execFileSync("mkfifo", [path.join(root, "plan.md")])
    const files = nodeFiles(root)

    await expect(files.readBytes("plan.md", 100)).rejects.toThrow(NotAFileError)
    expect(await files.entry("plan.md")).toMatchObject({ kind: "other" })
  })

  test("refuses a folder in place of a file, the folder itself among them", async () => {
    const { root } = folders()
    fs.mkdirSync(path.join(root, "plan.md"))
    const files = nodeFiles(root)

    for (const way of ["plan.md", ".", root]) await expect(files.readBytes(way, 100), way).rejects.toThrow(NotAFileError)
  })

  test("does not follow a link in place of a file", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "plan.md"), "the plan")
    fs.symlinkSync(path.join(root, "plan.md"), path.join(root, "plan-link.md"))

    await expect(nodeFiles(root).readBytes("plan-link.md", 100)).rejects.toMatchObject({ code: "ELOOP" })
  })

  // A process run as root may list any folder, and CI runs the tests as another user.
  test.skipIf(process.getuid?.() === 0)("throws EACCES with its code for a folder it may not list", async () => {
    const { root } = folders()
    const locked = path.join(root, "locked")
    fs.mkdirSync(locked)
    onTestFinished(() => fs.chmodSync(locked, 0o700))
    fs.chmodSync(locked, 0o000)

    await expect(nodeFiles(root).entries("locked")).rejects.toMatchObject({ code: "EACCES" })
  })

  test("refuses a path that leads out of the folder, as written and through a link", async () => {
    const { root, outside } = folders()
    fs.symlinkSync(outside, path.join(root, "folder-link"))
    const files = nodeFiles(root)

    for (const way of ["../root-outside", "folder-link", outside, ".."]) {
      await expect(files.entries(way), `listing ${way}`).rejects.toThrow(FileOutsideRootError)
    }
    const ways = [
      "../root-outside/secret.txt",
      "folder-link/secret.txt",
      path.join(outside, "secret.txt"),
      "folder-link/absent/deeper.txt",
      ".."
    ]
    for (const way of ways) {
      await expect(files.entry(way), `entry of ${way}`).rejects.toThrow(FileOutsideRootError)
      await expect(files.readBytes(way, 100), `reading ${way}`).rejects.toThrow(FileOutsideRootError)
    }
    expectUntouched(outside)
  })

  test("answers null for a path where nothing is", async () => {
    const { root } = folders()
    fs.writeFileSync(path.join(root, "note.txt"), "text")
    const files = nodeFiles(root)

    expect(await files.entry("absent.txt")).toBeNull()
    expect(await files.entry("absent/deeper.txt")).toBeNull()
    expect(await files.entry("note.txt/under")).toBeNull()
  })
})

describe("realPathOf", () => {
  test("resolves the symlinks on the way to a path that exists", () => {
    const { root } = folders()
    const link = path.join(path.dirname(root), "link-to-root")
    fs.symlinkSync(root, link)
    fs.writeFileSync(path.join(root, "note.txt"), "text")

    expect(realPathOf(path.join(link, "note.txt"))).toBe(path.join(root, "note.txt"))
    // The system's own name for its temporary directory can be such a link.
    expect(realPathOf(path.join(os.tmpdir(), path.basename(path.dirname(root)), "root"))).toBe(root)
  })

  test("places a name that is not there yet under where its nearest existing folder really is", () => {
    const { root } = folders()
    const link = path.join(path.dirname(root), "link-to-root")
    fs.symlinkSync(root, link)

    expect(realPathOf(path.join(link, "absent", "deeper.txt"))).toBe(path.join(root, "absent", "deeper.txt"))
  })

  test("leaves a link that leads nowhere where it is, as a name not there yet", () => {
    const { root, outside } = folders()
    fs.symlinkSync(path.join(outside, "absent"), path.join(root, "dangling"))

    expect(realPathOf(path.join(root, "dangling", "note.txt"))).toBe(path.join(root, "dangling", "note.txt"))
  })

  test("passes on a failure that is not a missing name, such as a path that runs through a file", () => {
    const { outside } = folders()

    expect(() => realPathOf(path.join(outside, "secret.txt", "under"))).toThrow(expect.objectContaining({ code: "ENOTDIR" }))
  })
})

describe("canonicalPath", () => {
  test("gives a folder its one path, by whichever link it is reached", () => {
    const { root } = folders()
    const link = path.join(path.dirname(root), "link-to-root")
    fs.symlinkSync(root, link)
    fs.mkdirSync(path.join(root, "notes"))

    expect(canonicalPath(link)).toBe(root)
    expect(canonicalPath(path.join(link, "notes", "..", "notes"))).toBe(path.join(root, "notes"))
    expect(canonicalPath(path.join(os.tmpdir(), path.basename(path.dirname(root)), "root"))).toBe(root)
  })

  // On a volume that tells letter cases apart, the other spelling names another folder, or none.
  test.skipIf(!fs.existsSync(os.tmpdir().toUpperCase()))("spells each name as the disk does, whatever case it was typed in", () => {
    const { root } = folders()
    fs.mkdirSync(path.join(root, "Notes"))

    expect(canonicalPath(path.join(root, "NOTES"))).toBe(path.join(root, "Notes"))
    expect(canonicalPath(path.join(path.dirname(root), "ROOT", "notes"))).toBe(path.join(root, "Notes"))
  })

  test("fails as the file system does for a path where nothing is", () => {
    const { root } = folders()

    expect(() => canonicalPath(path.join(root, "absent"))).toThrow(expect.objectContaining({ code: "ENOENT" }))
  })
})

describe("isInside", () => {
  test("is true for the folder itself and for whatever lies under it", () => {
    expect(isInside("/data/work", "/data/work")).toBe(true)
    expect(isInside("/data/work", "/data/work/notes/plan.md")).toBe(true)
    expect(isInside("/data/work", "/data/work/..hidden")).toBe(true)
    expect(isInside("/", "/data")).toBe(true)
  })

  test("is false for the folder above, a folder beside it, and a folder whose name only starts the same", () => {
    expect(isInside("/data/work", "/data")).toBe(false)
    expect(isInside("/data/work", "/data/other/plan.md")).toBe(false)
    expect(isInside("/data/work", "/data/work-outside/plan.md")).toBe(false)
    expect(isInside("/data/work", "/")).toBe(false)
  })
})

describe("the platform's files", () => {
  test("the real platform opens the folder it is given at each use, confined to it", async () => {
    const { root, outside } = folders()
    const platform = createPlatform({ paths: ownTempHome().paths })
    onTestFinished(() => platform.close())

    await platform.files(root).writeText("note.txt", "written")

    expect(fs.readFileSync(path.join(root, "note.txt"), "utf8")).toBe("written")
    expect(fileMode(path.join(root, "note.txt"))).toBe("600")
    expect(await platform.files(outside).readText("secret.txt")).toBe(SECRET)
    await expectRefused(platform.files(root), path.join(outside, "secret.txt"))
  })

  test("the real platform uses the files it is handed in place of its own", () => {
    const { files } = createTestPlatform()
    const platform = createPlatform({ paths: ownTempHome().paths, overrides: { files, logger: new MemoryLogger() } })
    onTestFinished(() => platform.close())

    expect(platform.files).toBe(files)
  })
})

describe("the test platform's files", () => {
  test("open a temporary folder, and there read, write and refuse as the real ones do", async () => {
    const { root, outside } = folders()
    const files = createTestPlatform().files(root)

    await files.writeText("note.txt", "written")

    expect(await files.readText("note.txt")).toBe("written")
    expect(await files.list(".")).toEqual(["note.txt"])
    expect(fileMode(path.join(root, "note.txt"))).toBe("600")
    await expectRefused(files, path.join(outside, "secret.txt"))
  })

  test("open a temporary folder that is yet to be made", () => {
    const absent = path.join(ownTempHome().home, "absent", "workspace")

    expect(() => createTestPlatform().files(absent)).not.toThrow()
    expect(fs.existsSync(path.dirname(absent))).toBe(false)
  })

  test("open the repository's fixtures folder and any folder in it", () => {
    const { files } = createTestPlatform()

    expect(() => files(FIXTURES)).not.toThrow()
    expect(() => files(path.join(FIXTURES, "workspaces", "small"))).not.toThrow()
  })

  test.each([
    ["the temporary directory itself", os.tmpdir()],
    ["the folder above the temporary directory", ABOVE_TEMPORARY],
    ["the root of the file system", path.parse(REPOSITORY).root]
  ])("refuse %s", (_label, folder) => {
    expect(() => createTestPlatform().files(folder)).toThrow(NOT_TEMPORARY)
  })

  // A checkout that itself lies in the temporary directory is a temporary folder like any other: there is nothing to refuse.
  test.skipIf(isInside(fs.realpathSync(os.tmpdir()), fs.realpathSync(REPOSITORY))).each([
    ["the repository", REPOSITORY],
    ["the core's own source", path.join(REPOSITORY, "packages", "core", "src")],
    ["a folder whose name only starts as the fixtures folder's does", `${FIXTURES}-private`],
    ["a path that climbs out of the fixtures folder", `${FIXTURES}/../packages`]
  ])("refuse %s", (_label, folder) => {
    expect(() => createTestPlatform().files(folder)).toThrow(NOT_TEMPORARY)
  })

  test("refuse a link in a temporary folder that leads out of the temporary directory", () => {
    const link = path.join(ownTempHome().home, "way-out")
    fs.symlinkSync(ABOVE_TEMPORARY, link)

    expect(() => createTestPlatform().files(link)).toThrow(NOT_TEMPORARY)
    expect(() => createTestPlatform().files(path.join(link, "elsewhere"))).toThrow(NOT_TEMPORARY)
  })
})
