import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { CoreQuery } from "../src/renderer/lib/coreQuery"
import { refreshWhileVisible } from "../src/renderer/lib/refresh"
import type { CoreCallReply, WindowMethod } from "../src/shared/ipc"

type Reply = CoreCallReply<WindowMethod>

// A query holds a result and looks at nothing inside it, so these stand for the result of any method.
const FIRST = { made: "first" } as unknown as MethodResult<WindowMethod>
const SECOND = { made: "second" } as unknown as MethodResult<WindowMethod>
const THIRD = { made: "third" } as unknown as MethodResult<WindowMethod>
const UNAVAILABLE: Reply = { ok: false, error: { code: "unavailable" } }
const WAITING = { data: null, error: null, loading: true }

/** Lets everything that promises already settled have set off run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** A query whose calls the test answers when it chooses, in any order. */
function query() {
  const calls: Array<(reply: Reply) => void> = []
  const ask = vi.fn(() => new Promise<Reply>((answer) => calls.push(answer)))
  const made = new CoreQuery(ask)
  /** The shell answers a call: the latest one, unless `call` says which, counting from 0. */
  async function answer(reply: Reply, call = calls.length - 1): Promise<void> {
    calls[call](reply)
    await settle()
  }
  return { query: made, ask, answer }
}

describe("a call to the core, as a window holds it", () => {
  it("is awaited, with nothing asked, until the core's state is known", () => {
    const { query: made, ask } = query()

    made.reload()

    expect(made.answer()).toEqual(WAITING)
    expect(ask).not.toHaveBeenCalled()
  })

  it("is made once the core is ready, and holds the core's result", async () => {
    const { query: made, ask, answer } = query()

    made.coreIs("ready")
    expect(ask).toHaveBeenCalledOnce()
    expect(made.answer()).toEqual(WAITING)

    await answer({ ok: true, result: FIRST })
    expect(made.answer()).toEqual({ data: FIRST, error: null, loading: false })
  })

  it.each(["starting", "restarting"] as const)("is not made while the core is %s: the answer is awaited", (state) => {
    const { query: made, ask } = query()

    made.coreIs(state)
    made.reload()

    expect(ask).not.toHaveBeenCalled()
    expect(made.answer()).toEqual(WAITING)
  })

  it("is made again each time the core becomes ready, with the last result kept while the new one is awaited", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })

    made.coreIs("restarting")
    made.coreIs("starting")
    expect(ask).toHaveBeenCalledOnce()
    expect(made.answer()).toEqual({ data: FIRST, error: null, loading: true })

    made.coreIs("ready")
    expect(ask).toHaveBeenCalledTimes(2)
    await answer({ ok: true, result: SECOND })
    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
  })

  // The core went while the call was on its way, and the shell answers that call unavailable a moment later.
  it("does not take the answer to a call that the core's going cut short: the core is asked again when it is back", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")

    made.coreIs("restarting")
    await answer(UNAVAILABLE)
    expect(made.answer()).toEqual(WAITING)

    made.coreIs("starting")
    made.coreIs("ready")
    expect(ask).toHaveBeenCalledTimes(2)
    await answer({ ok: true, result: FIRST })
    expect(made.answer()).toEqual({ data: FIRST, error: null, loading: false })
  })

  it.each(["failed", "stopped"] as const)("is made of a core that has %s, so that the shell says it is unavailable", async (state) => {
    const { query: made, ask, answer } = query()

    made.coreIs(state)
    expect(ask).toHaveBeenCalledOnce()

    await answer(UNAVAILABLE)
    expect(made.answer()).toEqual({ data: null, error: { code: "unavailable" }, loading: false })
  })

  it("keeps the last result beside a later failure, and drops the failure at the next result", async () => {
    const { query: made, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })

    made.reload()
    await answer({ ok: false, error: { code: "rate_limited", messageKey: "errors.rateLimited" } })
    expect(made.answer()).toEqual({ data: FIRST, error: { code: "rate_limited", messageKey: "errors.rateLimited" }, loading: false })

    made.reload()
    expect(made.answer().loading).toBe(true)
    await answer({ ok: true, result: SECOND })
    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
  })

  // A core that is suspended or stuck answers late or not at all, and each call made meanwhile would wait behind the first.
  it("is not made again while its answer is awaited: the answer that comes is taken, however often it was asked for again", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")

    for (let asked = 0; asked < 5; asked++) made.reload()
    expect(ask).toHaveBeenCalledOnce()
    expect(made.answer()).toEqual(WAITING)

    await answer({ ok: true, result: FIRST })
    expect(made.answer()).toEqual({ data: FIRST, error: null, loading: false })
    made.reload()
    expect(ask).toHaveBeenCalledTimes(2)
  })

  // An answer that is awaited was asked for before the change, and says how things stood then.
  it("is made again at once after a change, also while an answer is awaited, and takes only the answer asked for since", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })

    made.changed()
    expect(ask).toHaveBeenCalledTimes(2)
    made.changed()
    expect(ask).toHaveBeenCalledTimes(3)
    await answer({ ok: true, result: SECOND }, 1)
    expect(made.answer()).toEqual({ data: FIRST, error: null, loading: true })

    await answer({ ok: true, result: THIRD }, 2)
    expect(made.answer()).toEqual({ data: THIRD, error: null, loading: false })
  })

  // What a timer asks for again was asked for before the change as well.
  it("is made again after a change while the answer to a reload is awaited, which is dropped when it comes", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })
    made.reload()

    made.changed()
    made.reload()
    expect(ask).toHaveBeenCalledTimes(3)
    await answer({ ok: true, result: THIRD }, 2)
    await answer({ ok: true, result: SECOND }, 1)

    expect(made.answer()).toEqual({ data: THIRD, error: null, loading: false })
  })

  it("is not made after a change while the core is on its way, or before its state is known: it is once the core is ready", () => {
    const { query: made, ask } = query()

    made.changed()
    made.coreIs("starting")
    made.changed()
    made.coreIs("restarting")
    made.changed()
    expect(ask).not.toHaveBeenCalled()
    expect(made.answer()).toEqual(WAITING)

    made.coreIs("ready")
    expect(ask).toHaveBeenCalledOnce()
  })

  it("is made again after an answer that was a failure, as after any other", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    await answer(UNAVAILABLE)

    made.reload()
    made.reload()

    expect(ask).toHaveBeenCalledTimes(2)
  })

  it("takes the answer to the latest call only, whichever arrives last", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    // The core goes with the first call unanswered, and the one started in its place is asked in its turn.
    made.coreIs("restarting")
    made.coreIs("ready")
    expect(ask).toHaveBeenCalledTimes(2)

    await answer({ ok: true, result: SECOND }, 1)
    await answer({ ok: true, result: FIRST }, 0)

    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
  })

  // The page hands `reload` alone to the timer that asks again while its window is in sight.
  it("is made again by a timer that was handed its reload and nothing else of it", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    onTestFinished(() => void vi.useRealTimers())
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })
    const page = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} }

    onTestFinished(refreshWhileVisible(page, made.reload, 5_000))
    vi.advanceTimersByTime(5_000)

    expect(ask).toHaveBeenCalledTimes(2)
    await answer({ ok: true, result: SECOND })
    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
  })
})

describe("a result that came as the answer to a change", () => {
  it("is what the call holds from then on, without the core being asked", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })

    made.take(SECOND)

    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
    expect(ask).toHaveBeenCalledOnce()
  })

  it("drops the failure of the call before it", async () => {
    const { query: made, answer } = query()
    made.coreIs("ready")
    await answer({ ok: false, error: { code: "internal" } })

    made.take(FIRST)

    expect(made.answer()).toEqual({ data: FIRST, error: null, loading: false })
  })

  // The answer that is still on its way was asked for before the change, and would put back what the change replaced.
  it("is not replaced by an answer that was awaited when it came", async () => {
    const { query: made, answer } = query()
    made.coreIs("ready")

    made.take(SECOND)
    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
    await answer({ ok: true, result: FIRST })

    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
  })

  it("is replaced by the answer to a call made after it, which is made at once", async () => {
    const { query: made, ask, answer } = query()
    made.coreIs("ready")
    made.take(FIRST)

    made.reload()
    expect(ask).toHaveBeenCalledTimes(2)
    await answer({ ok: true, result: SECOND })

    expect(made.answer()).toEqual({ data: SECOND, error: null, loading: false })
  })

  it("is told to the listeners", async () => {
    const { query: made, answer } = query()
    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })
    const seen: unknown[] = []
    made.subscribe(() => seen.push(made.answer()))

    made.take(SECOND)

    expect(seen).toEqual([{ data: SECOND, error: null, loading: false }])
  })
})

describe("what a call to the core tells its listeners", () => {
  it("is each change, with a new answer to read, until they stop listening", async () => {
    const { query: made, answer } = query()
    const seen: unknown[] = []
    const stop = made.subscribe(() => seen.push(made.answer()))

    made.coreIs("ready")
    await answer({ ok: true, result: FIRST })
    made.reload()
    stop()
    await answer({ ok: true, result: SECOND })

    expect(seen).toEqual([
      { data: FIRST, error: null, loading: false },
      { data: FIRST, error: null, loading: true }
    ])
  })

  // React reads the answer at every render, and renders again whenever it gets another object.
  it("is nothing while the answer stays the same: the same object is read again", () => {
    const { query: made } = query()
    const changed = vi.fn()
    made.subscribe(changed)
    const before = made.answer()

    made.coreIs("starting")
    made.coreIs("restarting")
    made.coreIs("ready")

    expect(changed).not.toHaveBeenCalled()
    expect(made.answer()).toBe(before)
  })
})
