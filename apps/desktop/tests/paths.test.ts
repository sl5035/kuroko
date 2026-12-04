import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { dataPaths, openDataFolder } from "../electron/paths"

const APP_DATA = "/Users/someone/Library/Application Support"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe("where the data folder is", () => {
  it("is Kuroko for the installed app", () => {
    expect(dataPaths({ appData: APP_DATA, packaged: true, env: {} }).home).toBe(`${APP_DATA}/Kuroko`)
  })

  it("is Kuroko-dev for a run from the source tree, so development never touches real data", () => {
    expect(dataPaths({ appData: APP_DATA, packaged: false, env: {} }).home).toBe(`${APP_DATA}/Kuroko-dev`)
  })

  it("is wherever KUROKO_HOME points, installed or not", () => {
    for (const packaged of [true, false]) {
      expect(dataPaths({ appData: APP_DATA, packaged, env: { KUROKO_HOME: "/tmp/kuroko-elsewhere" } }).home).toBe("/tmp/kuroko-elsewhere")
    }
  })

  it("takes an empty KUROKO_HOME as not set", () => {
    expect(dataPaths({ appData: APP_DATA, packaged: true, env: { KUROKO_HOME: "" } }).home).toBe(`${APP_DATA}/Kuroko`)
  })

  // Electron refuses a relative folder for its own files.
  it("makes a relative KUROKO_HOME absolute", () => {
    expect(dataPaths({ appData: APP_DATA, packaged: true, env: { KUROKO_HOME: "relative/home" } }).home).toBe(path.resolve("relative/home"))
  })
})

describe("what is inside the data folder", () => {
  it("keeps the log under logs/ and everything else the app stores under shell/", () => {
    expect(dataPaths({ appData: APP_DATA, packaged: true, env: { KUROKO_HOME: "/home" } })).toEqual({
      home: "/home",
      log: "/home/logs/shell.log",
      settings: "/home/shell/settings.json",
      meetings: "/home/shell/meetings.json",
      windowPosition: "/home/shell/window-position.json",
      transcripts: "/home/shell/transcripts",
      chromium: "/home/shell/chromium"
    })
  })
})

describe("opening the data folder", () => {
  it("creates Chromium's folder, readable only by the user, before Electron is pointed at it", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-paths-"))
    dirs.push(parent)
    const paths = dataPaths({ appData: APP_DATA, packaged: true, env: { KUROKO_HOME: path.join(parent, "home") } })
    const pointed: Array<{ name: string; folder: string; existed: boolean }> = []
    openDataFolder({ setPath: (name, folder) => pointed.push({ name, folder, existed: fs.existsSync(folder) }) }, paths)

    expect(pointed).toEqual([
      { name: "userData", folder: paths.chromium, existed: true },
      { name: "sessionData", folder: paths.chromium, existed: true }
    ])
    for (const folder of [paths.home, path.dirname(paths.chromium), paths.chromium]) {
      expect(fs.statSync(folder).mode & 0o777).toBe(0o700)
    }
  })
})
