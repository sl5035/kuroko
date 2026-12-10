import { describe, expect, test } from "vitest"
import type { WatchHandlers } from "../../src/platform/watch"
import { FakeClock, ScriptedFolderWatch } from "../../src/testing/index"

const NOTES = "/Users/made-up/Notes"
const PAPERS = "/Users/made-up/Papers"

/** What one watch was told: how many changes, and the code of each end. */
interface Told {
  changes: number
  errors: string[]
}

/** Handlers that keep what they are told. */
function listening(): { handlers: WatchHandlers; told: Told } {
  const told: Told = { changes: 0, errors: [] }
  const handlers: WatchHandlers = {
    onChange: () => void (told.changes += 1),
    onError: (code) => void told.errors.push(code)
  }
  return { handlers, told }
}

/** Whether a promise has resolved or rejected once the event loop has had its turn. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false
  const mark = (): void => {
    done = true
  }
  void promise.then(mark, mark)
  await new FakeClock().turn()
  return done
}

describe("ScriptedFolderWatch", () => {
  test("calls every watch of a folder at a change, and none of another folder", async () => {
    const folderWatch = new ScriptedFolderWatch()
    const [first, second, other, stopped] = [listening(), listening(), listening(), listening()]
    await folderWatch.watchFolder(NOTES, first.handlers)
    await folderWatch.watchFolder(NOTES, second.handlers)
    await folderWatch.watchFolder(PAPERS, other.handlers)
    const stop = await folderWatch.watchFolder(NOTES, stopped.handlers)
    stop()

    folderWatch.change(NOTES)
    folderWatch.change(NOTES)

    expect([first.told, second.told, other.told, stopped.told]).toEqual([
      { changes: 2, errors: [] },
      { changes: 2, errors: [] },
      { changes: 0, errors: [] },
      { changes: 0, errors: [] }
    ])
  })

  test("ends a folder's watches with the code, once", async () => {
    const folderWatch = new ScriptedFolderWatch()
    const [first, second, other] = [listening(), listening(), listening()]
    const stop = await folderWatch.watchFolder(NOTES, first.handlers)
    await folderWatch.watchFolder(NOTES, second.handlers)
    await folderWatch.watchFolder(PAPERS, other.handlers)

    folderWatch.fail(NOTES, "EPERM")
    folderWatch.fail(NOTES, "EIO")
    folderWatch.change(NOTES)
    stop()

    expect([first.told, second.told, other.told]).toEqual([
      { changes: 0, errors: ["EPERM"] },
      { changes: 0, errors: ["EPERM"] },
      { changes: 0, errors: [] }
    ])
    expect(folderWatch.watching()).toEqual([PAPERS])
  })

  test("has the next start of a watch of a folder reject, and the one after it start", async () => {
    const folderWatch = new ScriptedFolderWatch()
    const { handlers, told } = listening()
    folderWatch.refuse(NOTES, "EACCES")

    await folderWatch.watchFolder(PAPERS, handlers)
    const refused = folderWatch.watchFolder(NOTES, handlers)
    await expect(refused).rejects.toThrow(Error)
    await expect(refused).rejects.toMatchObject({ code: "EACCES" })
    const watchingAfterTheRefusal = folderWatch.watching()
    await folderWatch.watchFolder(NOTES, handlers)

    expect(watchingAfterTheRefusal).toEqual([PAPERS])
    expect(folderWatch.watching()).toEqual([PAPERS, NOTES])
    expect(told).toEqual({ changes: 0, errors: [] })
  })

  test("leaves a start unanswered while it is held, and answers it once released", async () => {
    const folderWatch = new ScriptedFolderWatch()
    const { handlers, told } = listening()
    const release = folderWatch.hold(NOTES)

    const starting = folderWatch.watchFolder(NOTES, handlers)
    const answeredWhileHeld = await settled(starting)
    folderWatch.change(NOTES)
    const watchingWhileHeld = folderWatch.watching()
    release()
    await starting
    folderWatch.change(NOTES)

    expect(answeredWhileHeld).toBe(false)
    expect(watchingWhileHeld).toEqual([])
    expect(folderWatch.watching()).toEqual([NOTES])
    expect(told).toEqual({ changes: 1, errors: [] })
  })

  test("lists the folders watched now", async () => {
    const folderWatch = new ScriptedFolderWatch()
    const { handlers } = listening()
    const stopFirst = await folderWatch.watchFolder(NOTES, handlers)
    await folderWatch.watchFolder(PAPERS, handlers)
    await folderWatch.watchFolder(NOTES, handlers)
    const watchingBeforeTheStop = folderWatch.watching()

    stopFirst()
    stopFirst()

    expect(watchingBeforeTheStop).toEqual([NOTES, PAPERS, NOTES])
    expect(folderWatch.watching()).toEqual([PAPERS, NOTES])
  })
})
