import { describe, expect, test } from "vitest"
import { isoTimeSchema, personRef } from "../../../src/connectors/contract"
import { commentId, eventTime, isBot, itemId, refOf, SOURCE } from "../../../src/connectors/github/names"
import { MAYA, REVIEW_HELPER, THEO, TIDY_BOT } from "./support"

describe("the naming of what GitHub sends", () => {
  test("writes a time of GitHub's in the form events carry", () => {
    const seconds = ["2026-01-01T00:00:00Z", "2026-12-31T23:59:59Z"]

    expect(eventTime("2026-12-02T22:23:15Z")).toBe("2026-12-02T22:23:15.000Z")
    // The form is the one the contract holds every time to, at a year's first second as at its last.
    expect(seconds.map((time) => isoTimeSchema.parse(eventTime(time)))).toEqual(["2026-01-01T00:00:00.000Z", "2026-12-31T23:59:59.000Z"])
  })

  test("takes an account for a bot only when GitHub's type says Bot", () => {
    const untyped = { id: MAYA.id, login: MAYA.login }
    const others = [MAYA, { ...MAYA, type: "Organization" }, { ...MAYA, type: "Mannequin" }, untyped, null, undefined]

    expect(others.map((user) => isBot(user))).toEqual(others.map(() => false))
    // A login says nothing: an app's ends in "[bot]", and nothing keeps a person's from ending so.
    expect(isBot({ ...MAYA, login: "mokafor[bot]" })).toBe(false)
    expect([TIDY_BOT, REVIEW_HELPER].map((user) => isBot(user))).toEqual([true, true])
  })

  test("names a person, an item and each kind of comment", () => {
    const shown = [MAYA, THEO, TIDY_BOT]

    expect(SOURCE).toBe("github")
    expect(refOf(MAYA)).toBe("github:user:4101")
    // The id is of the form the contract holds a person's own event to, and is made of GitHub's id alone: a login can change.
    expect(shown.map((user) => refOf(user))).toEqual(shown.map((user) => personRef("github", String(user.id))))
    expect(refOf({ ...MAYA, login: "maya-okafor" })).toBe("github:user:4101")
    expect([null, undefined].map((user) => refOf(user))).toEqual([null, null])
    expect(itemId("7001", 3)).toBe("7001#3")
    expect(commentId("comments", 9001)).toBe("comment:9001")
    expect(commentId("review_comments", 9101)).toBe("review_comment:9101")
  })
})
