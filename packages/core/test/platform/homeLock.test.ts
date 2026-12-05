import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, onTestFinished, test } from "vitest"
import { KurokoError } from "../../src/platform/errors"
import { HomeInUseError, lockHome, type HomeLock } from "../../src/platform/homeLock"
import type { HomePaths } from "../../src/platform/paths"
import { fileMode, ownTempHome, startProcess } from "./support"

// Starting a process takes a moment, and several at once on a busy machine take longer than a test usually gets.
const SLOW = { timeout: 60_000 }

/** A process of its own that is ready to take the lock on the folder, and does so once it is sent a line. */
async function waitingHolder(home: string): Promise<ChildProcessWithoutNullStreams> {
  const holder = startProcess("test/platform/hold-home-lock.ts", [home])
  holder.stdout.setEncoding("utf8")
  await once(holder.stdout, "data")
  return holder
}

/** Takes the lock and gives it up again when the test finishes. */
function lock(paths: HomePaths): HomeLock {
  const held = lockHome(paths)
  onTestFinished(() => held.release())
  return held
}

describe("lockHome", () => {
  test("takes the lock on a folder nobody holds, in one empty file only its owner can read", () => {
    const { paths } = ownTempHome()
    lock(paths)

    expect(fs.readdirSync(paths.runDir)).toEqual(["core.lock"])
    expect(fs.statSync(paths.lock).size).toBe(0)
    expect(fileMode(paths.lock)).toBe("600")
  })

  test("refuses a folder whose lock is held, with an error that says a running core owns it", () => {
    const { home, paths } = ownTempHome()
    lock(paths)

    expect(() => lockHome(paths)).toThrow(HomeInUseError)
    expect(() => lockHome(paths)).toThrow(expect.objectContaining({ message: `a running core already owns the data folder ${home}` }))
    expect(new HomeInUseError("x")).toBeInstanceOf(KurokoError)
  })

  test("a refusal leaves the holder holding: the next attempt is refused as well, and the file is as it was", () => {
    const { paths } = ownTempHome()
    lock(paths)
    fs.chmodSync(paths.lock, 0o640)

    expect(() => lockHome(paths)).toThrow(HomeInUseError)
    expect(() => lockHome(paths)).toThrow(HomeInUseError)

    expect(fileMode(paths.lock)).toBe("640")
    expect(fs.readdirSync(paths.runDir)).toEqual(["core.lock"])
  })

  test("release frees the folder for the next lock, can be called twice, and leaves the file in place", () => {
    const { paths } = ownTempHome()
    const first = lockHome(paths)
    first.release()
    first.release()

    const second = lock(paths)

    expect(() => lockHome(paths)).toThrow(HomeInUseError)
    second.release()
    expect(fs.readdirSync(paths.runDir)).toEqual(["core.lock"])
  })

  test("locks each folder apart from the others", () => {
    const first = ownTempHome()
    const second = ownTempHome()
    lock(first.paths)

    expect(() => lock(second.paths)).not.toThrow()
  })

  test("tightens a lock file that others could read", () => {
    const { paths } = ownTempHome()
    fs.writeFileSync(paths.lock, "")
    fs.chmodSync(paths.lock, 0o644)
    lock(paths)

    expect(fileMode(paths.lock)).toBe("600")
  })

  test("passes on any failure that is not a held lock, such as a folder that was never made", () => {
    const { paths } = ownTempHome()
    fs.rmSync(paths.runDir, { recursive: true })

    const failure = (() => {
      try {
        lockHome(paths)
      } catch (err) {
        return err
      }
    })()

    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(HomeInUseError)
  })

  test("is not refused because another starter is part-way to the lock, which would let two that start together both fail", () => {
    const { paths } = ownTempHome()
    lockHome(paths).release()
    // What a starter holds between its first step and its last: a shared look at the file, not yet the lock.
    const partWay = new DatabaseSync(paths.lock)
    onTestFinished(() => partWay.close())
    partWay.exec("BEGIN")
    partWay.prepare("SELECT count(*) FROM sqlite_schema").get()

    expect(() => lock(paths)).not.toThrow()
    expect(() => lockHome(paths)).toThrow(HomeInUseError)
  })

  test("of several processes that go for one folder at the same moment, exactly one gets it and the others are refused", SLOW, async () => {
    const { home } = ownTempHome()
    const contenders = await Promise.all([1, 2, 3, 4].map(() => waitingHolder(home)))

    // Let go together, so that they reach the lock within the same instant.
    for (const contender of contenders) contender.stdin.write("go\n")
    const outcomes = await Promise.all(
      contenders.map(async (contender) => {
        // The holder says so and lives on; one that was refused ends, with the refusal on its error stream.
        let refusal = ""
        contender.stderr.setEncoding("utf8").on("data", (text: string) => (refusal += text))
        const [said] = (await Promise.race([once(contender.stdout, "data"), once(contender, "close")])) as [unknown]
        return said === "locked\n" ? "holds the lock" : (/HomeInUseError/.exec(refusal)?.[0] ?? `ended otherwise: ${refusal}`)
      })
    )

    expect(outcomes.sort()).toEqual(["HomeInUseError", "HomeInUseError", "HomeInUseError", "holds the lock"])
  })

  test("is refused while another process holds the lock, and free again the moment that process is killed", SLOW, async () => {
    const { home, paths } = ownTempHome()
    const holder = await waitingHolder(home)
    holder.stdin.write("go\n")
    const [said] = (await once(holder.stdout, "data")) as [string]
    expect(said).toBe("locked\n")

    expect(() => lockHome(paths)).toThrow(HomeInUseError)
    holder.kill("SIGKILL")
    await once(holder, "close")

    expect(() => lock(paths)).not.toThrow()
  })
})
