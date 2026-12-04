import { describe, expect, test } from "vitest"
import { RpcError } from "@kuroko/protocol"
import { failureCode, isoTime, sha256 } from "../../src/ingest/encoding"
import { KurokoError } from "../../src/platform/errors"
import { isoTimeSchema } from "../../src/connectors/contract"

class SourceAwayError extends KurokoError {}

describe("isoTime", () => {
  test("writes a clock reading as UTC text of the one fixed form, which the event schema accepts", () => {
    expect(isoTime(Date.UTC(2026, 9, 10, 9, 5, 7, 42))).toBe("2026-10-10T09:05:07.042Z")
    expect(isoTime(0)).toBe("1970-01-01T00:00:00.000Z")
    expect(isoTimeSchema.safeParse(isoTime(Date.UTC(2026, 11, 31, 23, 59, 59, 999))).success).toBe(true)
  })

  test("drops the fraction of a millisecond a clock may report", () => {
    expect(isoTime(1_250.75)).toBe("1970-01-01T00:00:01.250Z")
  })

  test("orders as text the way the readings order as numbers", () => {
    const readings = [
      Date.UTC(2026, 0, 1),
      Date.UTC(2026, 0, 1, 0, 0, 0, 1),
      Date.UTC(2026, 8, 30, 23),
      Date.UTC(2026, 9, 1),
      Date.UTC(2027, 0, 1)
    ]

    expect(readings.map(isoTime).sort()).toEqual(readings.map(isoTime))
  })
})

describe("sha256", () => {
  test("is the hex digest of the text as UTF-8", () => {
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
    expect(sha256("naïve 🚀")).toMatch(/^[0-9a-f]{64}$/)
    expect(sha256("naïve 🚀")).not.toBe(sha256("naive 🚀"))
  })
})

describe("failureCode", () => {
  test("is the error's code when it has a plain one", () => {
    expect(failureCode(Object.assign(new Error("connection reset"), { code: "ECONNRESET" }))).toBe("ECONNRESET")
    expect(failureCode(new RpcError("rate_limited", "slow down"))).toBe("rate_limited")
  })

  test("is otherwise the name of the error's class", () => {
    expect(failureCode(new TypeError("fetch failed"))).toBe("TypeError")
    expect(failureCode(new SourceAwayError("the source is away"))).toBe("SourceAwayError")
    expect(failureCode(Object.assign(new RangeError("out of range"), { code: 429 }))).toBe("RangeError")
  })

  test("is never the message, and never a code or a name that could be content", () => {
    const wording = "the launch codes are in the blue folder"

    expect(failureCode(new Error(wording))).toBe("Error")
    expect(failureCode(Object.assign(new Error("failed"), { code: wording }))).toBe("Error")
    expect(failureCode(Object.assign(new Error("failed"), { name: wording }))).toBe("unknown")
    expect(failureCode(Object.assign(new Error("failed"), { code: "E".repeat(65), name: "N".repeat(65) }))).toBe("unknown")
  })

  test("is unknown for what is not an error", () => {
    expect(failureCode("a thrown string")).toBe("unknown")
    expect(failureCode(undefined)).toBe("unknown")
    expect(failureCode({ name: "LooksLikeAnError" })).toBe("unknown")
  })
})
