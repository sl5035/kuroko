import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { homePaths } from "../../src/platform/paths"
import { assertTemporaryHome } from "../../src/testing/index"
import { fileMode, ownTempHome } from "../platform/support"

const TEMPORARY_ROOT = fs.realpathSync(os.tmpdir())

describe("tempHome", () => {
  test("makes a folder with a short name directly under the system's temporary directory, by its real path", () => {
    const { home } = ownTempHome()

    expect(path.dirname(home)).toBe(TEMPORARY_ROOT)
    expect(path.basename(home)).toMatch(/^k-.{6}$/)
    expect(fs.realpathSync(home)).toBe(home)
    expect(fs.statSync(home).isDirectory()).toBe(true)
  })

  test("lays out the data folder and creates its subfolders for their owner only", () => {
    const { home, paths } = ownTempHome()

    expect(paths).toEqual(homePaths(home))
    expect([home, paths.dbDir, paths.backupsDir, paths.runDir, paths.logsDir].map(fileMode)).toEqual(["700", "700", "700", "700", "700"])
    expect(fs.readdirSync(home).sort()).toEqual(["backups", "db", "logs", "run"])
  })

  test("leaves room for the socket path, which the system limits to 103 bytes", () => {
    expect(Buffer.byteLength(ownTempHome().paths.socket)).toBeLessThanOrEqual(103)
  })

  test("gives each caller a folder of its own", () => {
    expect(ownTempHome().home).not.toBe(ownTempHome().home)
  })

  test("remove deletes the folder with everything in it, and can be called twice", () => {
    const temp = ownTempHome()
    fs.writeFileSync(temp.paths.coreLog, "a line")
    temp.remove()
    temp.remove()

    expect(fs.existsSync(temp.home)).toBe(false)
  })
})

describe("assertTemporaryHome", () => {
  test("accepts a temporary home, a folder inside one, and a folder whose name merely starts with dots", () => {
    const { home, paths } = ownTempHome()
    const dotted = fs.mkdtempSync(path.join(TEMPORARY_ROOT, "..k-"))
    onTestFinished(() => fs.rmSync(dotted, { recursive: true, force: true }))

    expect(() => assertTemporaryHome(home)).not.toThrow()
    expect(() => assertTemporaryHome(paths.runDir)).not.toThrow()
    expect(() => assertTemporaryHome(dotted)).not.toThrow()
  })

  test("accepts a temporary folder named through a symlink, as the system's own temporary path may be", () => {
    const { home } = ownTempHome()
    const link = path.join(home, "link")
    fs.symlinkSync(path.join(home, "run"), link)

    expect(() => assertTemporaryHome(link)).not.toThrow()
    expect(() => assertTemporaryHome(path.join(os.tmpdir(), path.basename(home)))).not.toThrow()
  })

  test.each([
    ["the temporary directory itself", TEMPORARY_ROOT],
    ["the folder above it", path.dirname(TEMPORARY_ROOT)],
    ["the root of the file system", path.parse(TEMPORARY_ROOT).root]
  ])("refuses %s", (_label, folder) => {
    expect(() => assertTemporaryHome(folder)).toThrow(`${folder} is not inside the temporary directory ${TEMPORARY_ROOT}`)
  })

  test("refuses a symlink inside the temporary directory that leads out of it", () => {
    const link = path.join(ownTempHome().home, "way-out")
    fs.symlinkSync(path.parse(TEMPORARY_ROOT).root, link)

    expect(() => assertTemporaryHome(link)).toThrow(`${link} is not inside the temporary directory ${TEMPORARY_ROOT}`)
  })

  test("accepts a folder that does not exist yet when it would be made inside the temporary directory", () => {
    const { home } = ownTempHome()

    expect(() => assertTemporaryHome(path.join(home, "absent"))).not.toThrow()
    expect(() => assertTemporaryHome(path.join(home, "absent", "deeper", "still"))).not.toThrow()
    expect(() => assertTemporaryHome(`${home}/absent/../also-absent`)).not.toThrow()
    expect(fs.existsSync(path.join(home, "absent"))).toBe(false)
  })

  test.each([
    ["beside the temporary directory", path.join(path.dirname(TEMPORARY_ROOT), "kuroko-not-a-temporary-folder")],
    ["under the root of the file system", path.join(path.parse(TEMPORARY_ROOT).root, "kuroko-not-a-temporary-folder", "home")]
  ])("refuses a folder that does not exist yet and would be made %s", (_label, folder) => {
    expect(() => assertTemporaryHome(folder)).toThrow(`${folder} is not inside the temporary directory ${TEMPORARY_ROOT}`)
  })

  test("refuses a missing folder reached through a symlink that leads out of the temporary directory", () => {
    const link = path.join(ownTempHome().home, "way-out")
    fs.symlinkSync(path.dirname(TEMPORARY_ROOT), link)

    expect(() => assertTemporaryHome(path.join(link, "kuroko-not-a-temporary-folder"))).toThrow(/is not inside the temporary directory/)
  })

  test("refuses a symlink that leads nowhere, since where a core would end up through it cannot be told", () => {
    const link = path.join(ownTempHome().home, "dangling")
    fs.symlinkSync(path.join(path.dirname(TEMPORARY_ROOT), "kuroko-not-a-temporary-folder"), link)

    expect(() => assertTemporaryHome(link)).toThrow(/ENOENT/)
  })
})
