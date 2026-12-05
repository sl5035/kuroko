import { describe, expect, it } from "vitest"
import { interfaceSource } from "./shellSource"

/**
 * What would draw a text as more than text, each with a line of code that does. The interface has none of it, so a
 * text it is handed stays one.
 */
const MORE_THAN_TEXT: Array<[what: string, pattern: RegExp, example: string]> = [
  ["a link", /<a[\s>]|\bhref\s*=/, "<a href={address}>{title}</a>"],
  [
    "a picture, a frame or a player",
    /<(img|picture|image|iframe|object|embed|video|audio)[\s>/]|\bsrc(Set|Doc)?\s*=/,
    "<img src={address} alt={title} />"
  ],
  [
    "markup written into the page",
    /dangerouslySetInnerHTML|\b(inner|outer)HTML\b|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment/,
    "<p dangerouslySetInnerHTML={{ __html: line.text }} />"
  ],
  ["an address opened by the page itself", /window\.open\(|location\.(assign|replace|href)/, "window.open(address)"]
]

// A line of an answer is a model's words, and a title is a source's. React draws what it is handed as text, so a
// link, a picture or markup can only come from code that draws one: a window's code draws none at all.
describe("what a window draws of a text", () => {
  it.each(MORE_THAN_TEXT)("is never %s", (_what, pattern) => {
    const drawing = interfaceSource()
      .filter(({ text }) => pattern.test(text))
      .map(({ name }) => name)

    expect(drawing).toEqual([])
  })

  it.each(MORE_THAN_TEXT)("would be found if it were %s", (_what, pattern, example) => {
    expect(pattern.test(example)).toBe(true)
  })
})
