import { describe, expect, test } from "vitest"
import { personRef } from "../../../src/connectors/contract"
import { momentOf, notionId, pageIdOf, pageObjectId, personOf, SOURCE } from "../../../src/connectors/notion/names"
import { dashed, HANDBOOK, MAYA } from "./support"

describe("the naming of what Notion sends", () => {
  test("keeps an id in one form, whether Notion writes it dashed or not, in capitals or not", () => {
    const written = ["e3106e0d-dc35-4564-9d25-c065d4914efb", "E3106E0D-DC35-4564-9D25-C065D4914EFB", HANDBOOK, HANDBOOK.toUpperCase()]

    expect(dashed(HANDBOOK)).toBe(written[0])
    expect(written.map((text) => notionId(text))).toEqual(written.map(() => HANDBOOK))
  })

  test("takes no text for an id that is not one in either form", () => {
    const misplaced = ["e3106e0ddc35-4564-9d25-c065-d4914efb", "e3106e0d-dc3545649d25c065d4914efb", "-e3106e0ddc3545649d25c065d4914ef"]
    const others = [
      HANDBOOK.slice(1),
      `${HANDBOOK}0`,
      `g${HANDBOOK.slice(1)}`,
      `${HANDBOOK}\n`,
      ` ${HANDBOOK}`,
      `{${dashed(HANDBOOK)}}`,
      "me",
      ""
    ]

    expect([...misplaced, ...others].map((text) => notionId(text))).toEqual([...misplaced, ...others].map(() => null))
  })

  test("reads a time that names its zone into the form every time has", () => {
    expect(momentOf("2026-10-10T09:00:00.000Z")).toBe("2026-10-10T09:00:00.000Z")
    expect(momentOf("2026-10-10T09:00:00Z")).toBe("2026-10-10T09:00:00.000Z")
    expect(momentOf("2026-10-10T11:00:00+02:00")).toBe("2026-10-10T09:00:00.000Z")
    expect(momentOf("2026-10-10T04:30:00-04:30")).toBe("2026-10-10T09:00:00.000Z")
    expect(momentOf("2028-02-29T09:00:00.000Z")).toBe("2028-02-29T09:00:00.000Z")
  })

  test("takes no time that names no zone, or is no moment that form can write", () => {
    // The runtime reads the first three as moments of their own: the 2nd of March, the next day, and in this Mac's zone.
    const misread = ["2026-02-30T09:00:00.000Z", "2026-10-10T24:00:00.000Z", "2026-10-10T09:00:00.000"]
    const others = ["2026-10-10", "2026-02-29T09:00:00.000Z", "2026-10-10T09:00:60Z", "9999-12-31T23:30:00-01:00", "yesterday", ""]

    expect(misread.map((time) => Number.isNaN(Date.parse(time)))).toEqual([false, false, false])
    expect([...misread, ...others].map((time) => momentOf(time))).toEqual([...misread, ...others].map(() => null))
  })

  test("names a page and a person, and reads a page's id back out of its object id", () => {
    expect(SOURCE).toBe("notion")
    expect(pageObjectId(HANDBOOK)).toBe(`page:${HANDBOOK}`)
    expect(pageIdOf(pageObjectId(HANDBOOK))).toBe(HANDBOOK)
    expect(personOf(MAYA)).toBe(`notion:user:${MAYA}`)
    expect(personOf(MAYA)).toBe(personRef("notion", MAYA))
    expect([null, undefined].map((id) => personOf(id))).toEqual([null, null])
  })

  test("reads no page's id out of an object id it did not write", () => {
    const others = [
      `page:${dashed(HANDBOOK)}`,
      `page:${HANDBOOK.toUpperCase()}`,
      `page:${HANDBOOK}0`,
      "page:",
      HANDBOOK,
      `notion:user:${MAYA}`,
      `user:${MAYA}`,
      `row:${HANDBOOK}`
    ]

    expect(others.map((objectId) => pageIdOf(objectId))).toEqual(others.map(() => null))
  })
})
