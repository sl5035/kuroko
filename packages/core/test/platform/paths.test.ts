import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { defaultHome, homePaths, prepareHome } from "../../src/platform/paths"
import { fileMode, ownTempHome } from "./support"

describe("homePaths", () => {
  test("lays out the database, the copies of code, backups, socket, lock and log under the home", () => {
    expect(homePaths("/data/kuroko")).toEqual({
      home: "/data/kuroko",
      dbDir: "/data/kuroko/db",
      dbFile: "/data/kuroko/db/kuroko.db",
      codeFile: "/data/kuroko/db/code.db",
      backupsDir: "/data/kuroko/backups",
      runDir: "/data/kuroko/run",
      socket: "/data/kuroko/run/core.sock",
      lock: "/data/kuroko/run/core.lock",
      logsDir: "/data/kuroko/logs",
      coreLog: "/data/kuroko/logs/core.log"
    })
  })

  test("creates nothing", () => {
    const home = path.join(ownTempHome().home, "unmade")
    homePaths(home)

    expect(fs.existsSync(home)).toBe(false)
  })

  test("the default home's socket path fits the system's limit for a long user name", () => {
    const home = defaultHome({ env: {}, homedir: `/Users/${"n".repeat(32)}`, development: true })

    expect(Buffer.byteLength(homePaths(home).socket)).toBeLessThanOrEqual(103)
  })
})

describe("defaultHome", () => {
  const homedir = "/Users/sam"

  test("is the installed app's folder", () => {
    expect(defaultHome({ env: {}, homedir, development: false })).toBe("/Users/sam/Library/Application Support/Kuroko")
  })

  test("is a folder of its own in development, so working on the code never touches real data", () => {
    expect(defaultHome({ env: {}, homedir, development: true })).toBe("/Users/sam/Library/Application Support/Kuroko-dev")
  })

  test("is KUROKO_HOME when that is set to an absolute path, in development or not", () => {
    const env = { KUROKO_HOME: "/data/elsewhere" }

    expect(defaultHome({ env, homedir, development: false })).toBe("/data/elsewhere")
    expect(defaultHome({ env, homedir, development: true })).toBe("/data/elsewhere")
  })

  test.each(["relative/folder", "./here", "~/kuroko", ""])(
    "refuses the relative KUROKO_HOME %j instead of falling back to real data",
    (value) => {
      const resolve = (): string => defaultHome({ env: { KUROKO_HOME: value }, homedir, development: false })

      expect(resolve).toThrow(KurokoError)
      expect(resolve).toThrow(`KUROKO_HOME = ${JSON.stringify(value)} is not an absolute path`)
    }
  )
})

describe("prepareHome", () => {
  test("creates the home and its folders for their owner only", () => {
    const paths = homePaths(path.join(ownTempHome().home, "nested", "home"))
    prepareHome(paths)

    expect([paths.home, paths.dbDir, paths.backupsDir, paths.runDir, paths.logsDir].map(fileMode)).toEqual([
      "700",
      "700",
      "700",
      "700",
      "700"
    ])
    expect(fs.readdirSync(paths.home).sort()).toEqual(["backups", "db", "logs", "run"])
  })

  test("tightens folders that already exist and keeps what is in them", () => {
    const paths = homePaths(path.join(ownTempHome().home, "existing"))
    fs.mkdirSync(paths.logsDir, { recursive: true })
    fs.chmodSync(paths.home, 0o755)
    fs.chmodSync(paths.logsDir, 0o777)
    fs.writeFileSync(paths.coreLog, "kept")
    prepareHome(paths)

    expect([paths.home, paths.logsDir].map(fileMode)).toEqual(["700", "700"])
    expect(fs.readFileSync(paths.coreLog, "utf8")).toBe("kept")
  })

  test("can run twice", () => {
    const paths = homePaths(path.join(ownTempHome().home, "twice"))
    prepareHome(paths)
    prepareHome(paths)

    expect(fileMode(paths.runDir)).toBe("700")
  })
})
