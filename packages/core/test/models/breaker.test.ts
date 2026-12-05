import { describe, expect, test } from "vitest"
import { admit, CLOSED, FAILURES_TO_OPEN, OPEN_MS, settle, type BreakerState, type CallVerdict } from "../../src/models/breaker"

const NOW = 5_000

/** The breaker after calls to the role's own model ended one after another, all at the same moment, none of them a trial. */
function after(verdicts: CallVerdict[], from: BreakerState = CLOSED, now = NOW): BreakerState {
  return verdicts.reduce((state, verdict) => settle(state, { verdict, trial: false }, now), from)
}

const OPEN: BreakerState = { status: "open", until: NOW + OPEN_MS }
const ON_TRIAL: BreakerState = { status: "trial" }

describe("a role's breaker", () => {
  test("opens after 3 calls in a row, and stays open for 60 seconds", () => {
    expect(FAILURES_TO_OPEN).toBe(3)
    expect(OPEN_MS).toBe(60_000)
  })

  test("starts closed, and lets every call go to the role's own model", () => {
    expect(CLOSED).toEqual({ status: "closed", failures: 0 })
    expect(admit(CLOSED, 0)).toEqual({ own: true, trial: false, state: CLOSED })
    expect(admit(CLOSED, NOW)).toEqual({ own: true, trial: false, state: CLOSED })
  })

  test("stays closed through two calls in a row that failed, counting them", () => {
    expect(after(["failed"])).toEqual({ status: "closed", failures: 1 })
    expect(after(["failed", "failed"])).toEqual({ status: "closed", failures: 2 })
    expect(admit(after(["failed", "failed"]), NOW).own).toBe(true)
  })

  test("opens with the third, until 60 seconds after that call ended", () => {
    expect(after(["failed", "failed", "failed"])).toEqual({ status: "open", until: NOW + 60_000 })
    expect(settle({ status: "closed", failures: 2 }, { verdict: "failed", trial: false }, 123_456)).toEqual({
      status: "open",
      until: 183_456
    })
  })

  test("counts failures in a row only: a call that went well starts the count again", () => {
    expect(after(["failed", "failed", "ok"])).toEqual(CLOSED)
    expect(after(["failed", "failed", "ok", "failed", "failed"])).toEqual({ status: "closed", failures: 2 })
    expect(after(["failed", "failed", "ok", "failed", "failed", "failed"])).toEqual(OPEN)
  })

  test("takes no notice of a call whose end says nothing of the model: it neither counts nor starts the count again", () => {
    expect(after(["ignored", "ignored", "ignored", "ignored"])).toEqual(CLOSED)
    expect(after(["failed", "ignored", "failed"])).toEqual({ status: "closed", failures: 2 })
    expect(after(["failed", "ignored", "failed", "ignored", "failed"])).toEqual(OPEN)
  })

  test("while open keeps every call from the role's own model, up to the last millisecond", () => {
    expect(admit(OPEN, NOW)).toEqual({ own: false, trial: false, state: OPEN })
    expect(admit(OPEN, NOW + 30_000)).toEqual({ own: false, trial: false, state: OPEN })
    expect(admit(OPEN, NOW + 59_999)).toEqual({ own: false, trial: false, state: OPEN })
  })

  test("once its time is up lets one call try the model, and keeps every other call away until that one has ended", () => {
    const first = admit(OPEN, NOW + 60_000)
    const second = admit(first.state, NOW + 60_000)
    const muchLater = admit(first.state, NOW + 600_000)

    expect(first).toEqual({ own: true, trial: true, state: ON_TRIAL })
    expect(second).toEqual({ own: false, trial: false, state: ON_TRIAL })
    expect(muchLater).toEqual({ own: false, trial: false, state: ON_TRIAL })
  })

  test("takes a state of its own for every trial, by which that trial is told from any other", () => {
    const one = admit(OPEN, NOW + 60_000).state
    const another = admit(OPEN, NOW + 60_000).state

    expect(another).toEqual(one)
    expect(another).not.toBe(one)
    expect(admit(one, NOW + 60_000).state).toBe(one)
  })

  test("is closed again by a trial that went well", () => {
    expect(settle(ON_TRIAL, { verdict: "ok", trial: true }, NOW)).toEqual(CLOSED)
    expect(admit(settle(ON_TRIAL, { verdict: "ok", trial: true }, NOW), NOW)).toEqual({ own: true, trial: false, state: CLOSED })
  })

  test("is open for another 60 seconds after a trial that failed", () => {
    expect(settle(ON_TRIAL, { verdict: "failed", trial: true }, 200_000)).toEqual({ status: "open", until: 260_000 })
  })

  test("lets the next call try when the trial proved nothing", () => {
    const stillOpen = settle(ON_TRIAL, { verdict: "ignored", trial: true }, 200_000)

    expect(stillOpen).toEqual({ status: "open", until: 200_000 })
    expect(admit(stillOpen, 200_000)).toEqual({ own: true, trial: true, state: ON_TRIAL })
  })

  test.each<CallVerdict>(["ok", "failed", "ignored"])(
    "once open is left as it is by a call that was let in before it opened and ended %s",
    (verdict) => {
      expect(settle(OPEN, { verdict, trial: false }, NOW + 10_000)).toEqual(OPEN)
    }
  )

  test.each<CallVerdict>(["ok", "failed", "ignored"])(
    "while on trial is left as it is by a call that was let in before it opened and ended %s: only the trial ends the trial",
    (verdict) => {
      expect(settle(ON_TRIAL, { verdict, trial: false }, NOW + 70_000)).toBe(ON_TRIAL)
    }
  )

  test("changes nothing it is given: each step gives a state of its own", () => {
    const states: BreakerState[] = [CLOSED, { status: "closed", failures: 2 }, OPEN, ON_TRIAL]
    const before = structuredClone(states)

    for (const state of states.map((state) => Object.freeze(state))) {
      admit(state, NOW + 60_000)
      for (const verdict of ["ok", "failed", "ignored"] as const) {
        settle(state, { verdict, trial: false }, NOW)
        settle(state, { verdict, trial: true }, NOW)
      }
    }

    expect(states).toEqual(before)
  })
})
