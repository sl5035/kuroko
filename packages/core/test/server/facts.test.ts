import { expect, test } from "vitest"
import { tellFactsChanged } from "../../src/server/facts"

test("tellFactsChanged publishes the ids it is handed under facts.changed, and nothing when it is handed none", () => {
  const published: unknown[][] = []
  const publish = (event: string, params: unknown): void => void published.push([event, params])
  const subjectIds = ["made-up-subject", "another"]

  tellFactsChanged(publish, [])
  const ofNone = [...published]
  tellFactsChanged(publish, subjectIds)
  // The list that is published is its own: a caller that goes on to change what it handed over changes no event.
  subjectIds.push("added-later")

  expect(ofNone).toEqual([])
  expect(published).toEqual([["facts.changed", { subjectIds: ["made-up-subject", "another"] }]])
})
