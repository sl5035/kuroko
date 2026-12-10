import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { errorFields } from "../../src/platform/logger"
import { nodeFolderWatch, type StopWatching, type WatchHandlers } from "../../src/platform/watch"
import { ownTempHome } from "./support"

// macOS starts each watch a moment late, and seconds late while its file-event daemon is busy: these wait on its real events.
const REAL_EVENTS = { timeout: 60_000 }

/** What one watch was told: what each change was handed, and the code of each end. */
interface Told {
  changes: unknown[][]
  errors: string[]
}

/** Handlers that keep what they are told. */
function listening(): { handlers: WatchHandlers; told: Told } {
  const told: Told = { changes: [], errors: [] }
  const handlers: WatchHandlers = {
    onChange: (...handed: unknown[]) => void told.changes.push(handed),
    onError: (code) => void told.errors.push(code)
  }
  return { handlers, told }
}

/** Watches the folder through the real seam, and stops the watch when the test finishes. */
async function watched(folder: string, handlers: WatchHandlers): Promise<StopWatching> {
  const stop = await nodeFolderWatch().watchFolder(folder, handlers)
  onTestFinished(stop)
  return stop
}

/**
 * Writes the file until the watch tells of one more change. macOS starts a watch a moment after fs.watch returns and tells
 * nothing of a write in that moment. Each write is flushed to the disk, which paces them with no clock.
 */
async function writeUntilTold(file: string, told: Told): Promise<void> {
  const before = told.changes.length
  while (told.changes.length === before) await fs.promises.writeFile(file, "a line", { flush: true })
}

describe("nodeFolderWatch", () => {
  test("tells of a file written in a folder under the one watched, and names nothing", REAL_EVENTS, async () => {
    const { home } = ownTempHome()
    const notes = path.join(home, "watched", "notes", "2026")
    fs.mkdirSync(notes, { recursive: true })
    const { handlers, told } = listening()
    await watched(path.join(home, "watched"), handlers)

    // What a watch tells first can be the making of the folders, a moment before it began: the second change is the file's.
    await writeUntilTold(path.join(notes, "plan.md"), told)
    await writeUntilTold(path.join(notes, "plan.md"), told)

    expect(told.changes).toEqual(told.changes.map(() => []))
    expect(told.errors).toEqual([])
  })

  test("tells nothing once the watch is stopped", REAL_EVENTS, async () => {
    const { home } = ownTempHome()
    const first = path.join(home, "first")
    const second = path.join(home, "second")
    fs.mkdirSync(first)
    fs.mkdirSync(second)
    const one = listening()
    const two = listening()
    const stop = await watched(first, one.handlers)
    await watched(second, two.handlers)
    await writeUntilTold(path.join(first, "plan.md"), one.told)

    stop()
    const toldBeforeTheStop = one.told.changes.length
    await fs.promises.writeFile(path.join(first, "plan.md"), "a later line", { flush: true })
    // Nothing was written in the second folder before, so what it is told now came after every write in the first.
    await writeUntilTold(path.join(second, "plan.md"), two.told)

    expect(one.told.changes).toHaveLength(toldBeforeTheStop)
    expect(one.told.errors).toEqual([])
  })

  test("rejects ENOENT for a folder that is not there, and ENOTDIR for a file", async () => {
    const { home } = ownTempHome()
    fs.writeFileSync(path.join(home, "plan.md"), "a line")
    const { handlers, told } = listening()
    const folderWatch = nodeFolderWatch()

    await expect(folderWatch.watchFolder(path.join(home, "gone"), handlers)).rejects.toMatchObject({ code: "ENOENT" })
    const refusal = await folderWatch.watchFolder(path.join(home, "plan.md"), handlers).catch((err: unknown) => err)

    expect(refusal).toMatchObject({ code: "ENOTDIR" })
    // Kuroko's own error may be logged whole, so it names nothing on the way to the file.
    expect(JSON.stringify(errorFields(refusal))).not.toContain(path.basename(home))
    expect(told).toEqual({ changes: [], errors: [] })
  })
})
