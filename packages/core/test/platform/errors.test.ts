import { describe, expect, test } from "vitest"
import { errorCode, KurokoError } from "../../src/platform/errors"

describe("KurokoError", () => {
  class StaleCursorError extends KurokoError {}

  test("is an Error named after its class, and so is a subclass", () => {
    const base = new KurokoError("the base")
    const stale = new StaleCursorError("cursor 41 is older than 42")

    expect([base.name, stale.name]).toEqual(["KurokoError", "StaleCursorError"])
    expect(stale).toBeInstanceOf(KurokoError)
    expect(stale).toBeInstanceOf(Error)
    expect(stale.message).toBe("cursor 41 is older than 42")
  })

  test("carries the error that caused it", () => {
    const cause = new Error("underneath")

    expect(new KurokoError("on top", { cause }).cause).toBe(cause)
  })
})

describe("errorCode", () => {
  test("reads a text or numeric code from an error or any other object", () => {
    expect(errorCode(Object.assign(new Error("gone"), { code: "ENOENT" }))).toBe("ENOENT")
    expect(errorCode(Object.assign(new Error("closed"), { code: 1006 }))).toBe(1006)
    expect(errorCode({ code: "E_CUSTOM" })).toBe("E_CUSTOM")
  })

  test("is undefined when there is no code, or the code is neither text nor a number", () => {
    expect(errorCode(new Error("plain"))).toBeUndefined()
    expect(errorCode({ code: { nested: true } })).toBeUndefined()
    expect(errorCode({ code: null })).toBeUndefined()
    expect(errorCode("ENOENT")).toBeUndefined()
    expect(errorCode(null)).toBeUndefined()
    expect(errorCode(undefined)).toBeUndefined()
  })
})
