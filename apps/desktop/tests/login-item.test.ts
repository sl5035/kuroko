import { describe, expect, it, vi } from "vitest"
import { loginItem } from "../src/main/loginItem"
import type { LoginItemState } from "../src/shared/types"

type MacStatus = Exclude<LoginItemState, "not-packaged">

/** The login item over a stand-in for macOS, which keeps each ask and answers each read with the next status the test gives. */
function overStandIn(packaged: boolean, statuses: MacStatus[] = []) {
  const macOS = {
    set: vi.fn((_openAtLogin: boolean): void => {}),
    status: vi.fn((): MacStatus => statuses.shift() ?? "not-registered")
  }
  return { item: loginItem({ packaged, ...macOS }), macOS }
}

describe("the login item of a run from the source tree", () => {
  it("asks macOS nothing, whatever it is asked", () => {
    const { item, macOS } = overStandIn(false)
    item.set(true)
    item.set(false)
    expect(macOS.set).not.toHaveBeenCalled()
  })

  it("is not-packaged, without reading what macOS says", () => {
    const { item, macOS } = overStandIn(false)
    expect(item.state()).toBe("not-packaged")
    expect(macOS.status).not.toHaveBeenCalled()
  })
})

describe("the login item of the installed app", () => {
  // A removal in System Settings changes macOS and not what was asked before: an ask made again must reach macOS.
  it("asks macOS at every call, the same ask as the last one included", () => {
    const { item, macOS } = overStandIn(true)
    item.set(true)
    item.set(true)
    item.set(false)
    expect(macOS.set.mock.calls).toEqual([[true], [true], [false]])
  })

  it("is what macOS says, read afresh at every call", () => {
    const { item, macOS } = overStandIn(true, ["requires-approval", "enabled"])
    expect(item.state()).toBe("requires-approval")
    expect(item.state()).toBe("enabled")
    expect(macOS.status).toHaveBeenCalledTimes(2)
  })
})
