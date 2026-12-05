import { describe, expect, it } from "vitest"
import { restartDelayMs, restartPolicy } from "../src/main/supervisor/restartPolicy"

const SECOND = 1_000
const MINUTE = 60 * SECOND

describe("how long the core's process is left before it is started again", () => {
  it("is 1 second, then 2, then 5, then twice the wait before, and never more than 30", () => {
    const waits = [1, 2, 3, 4, 5, 6, 7, 8, 20].map((exit) => restartDelayMs(exit) / SECOND)
    expect(waits).toEqual([1, 2, 5, 10, 20, 30, 30, 30, 30])
  })

  it("goes by how many exits are remembered, the latest included", () => {
    expect(restartPolicy([], 0)).toEqual({ exits: [0], delayMs: 1 * SECOND })
    expect(restartPolicy([0], 3 * SECOND)).toEqual({ exits: [0, 3 * SECOND], delayMs: 2 * SECOND })
    expect(restartPolicy([0, 1, 2], 3)).toEqual({ exits: [0, 1, 2, 3], delayMs: 10 * SECOND })
  })
})

describe("giving up on a core that keeps going", () => {
  it("comes with the fifth exit inside two minutes", () => {
    const earlier = [0, 10 * SECOND, 20 * SECOND, 30 * SECOND]
    expect(restartPolicy(earlier.slice(1), 40 * SECOND).delayMs).toBe(10 * SECOND)
    expect(restartPolicy(earlier, 40 * SECOND)).toEqual({ exits: [...earlier, 40 * SECOND], delayMs: null })
  })

  it("stays given up for a sixth", () => {
    expect(restartPolicy([0, 1, 2, 3, 4], 5).delayMs).toBeNull()
  })
})

describe("an exit that is two minutes old", () => {
  it("is forgotten, so four old ones and a new one are one exit again", () => {
    expect(restartPolicy([0, 1, 2, 3], 2 * MINUTE + 3)).toEqual({ exits: [2 * MINUTE + 3], delayMs: 1 * SECOND })
  })

  it("is forgotten at two minutes exactly, and not a millisecond before", () => {
    expect(restartPolicy([0], 2 * MINUTE - 1).exits).toEqual([0, 2 * MINUTE - 1])
    expect(restartPolicy([0], 2 * MINUTE).exits).toEqual([2 * MINUTE])
  })

  it("no longer counts towards giving up", () => {
    const spread = [0, 50 * SECOND, 100 * SECOND, 150 * SECOND]
    expect(restartPolicy(spread, 200 * SECOND)).toEqual({ exits: [100 * SECOND, 150 * SECOND, 200 * SECOND], delayMs: 5 * SECOND })
  })
})

// A start that is ended at its deadline lasts as long as an exit is remembered: counted, every such start would be the only one.
describe("the time a process was waited for without ever being ready", () => {
  it("does not count toward forgetting the exits before it", () => {
    expect(restartPolicy([0], 2 * MINUTE + 1 * SECOND).exits).toEqual([2 * MINUTE + 1 * SECOND])
    expect(restartPolicy([0], 2 * MINUTE + 1 * SECOND, 2 * MINUTE)).toEqual({
      exits: [2 * MINUTE, 2 * MINUTE + 1 * SECOND],
      delayMs: 2 * SECOND
    })
  })

  it("lets five starts that each ended at the deadline add up to giving up, with the waits between them growing as for any exit", () => {
    let exits: number[] = []
    let now = 0
    const waits: Array<number | null> = []
    for (let start = 1; start <= 5; start++) {
      now += 2 * MINUTE
      const decision = restartPolicy(exits, now, 2 * MINUTE)
      exits = decision.exits
      waits.push(decision.delayMs)
      now += decision.delayMs ?? 0
    }

    expect(waits).toEqual([1 * SECOND, 2 * SECOND, 5 * SECOND, 10 * SECOND, null])
  })

  it("still lets an exit go that is two minutes old without it", () => {
    expect(restartPolicy([0], 4 * MINUTE, 2 * MINUTE).exits).toEqual([4 * MINUTE])
    expect(restartPolicy([0], 4 * MINUTE - 1, 2 * MINUTE).exits).toEqual([2 * MINUTE, 4 * MINUTE - 1])
  })
})
