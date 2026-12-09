import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { cn, TYPE_SIZES } from "../src/renderer/lib/utils"

// The theme's sizes and not TYPE_SIZES, so that the tests below also try a size the merge was never told of.
const { theme } = createRequire(import.meta.url)("../tailwind.config.js") as { theme: { extend: { fontSize: Record<string, unknown> } } }
const SIZES = Object.keys(theme.extend.fontSize)

describe("the type sizes the merge of class names is told of", () => {
  // The merge takes a size it is not told of for a text colour, as it does every text-… class it has no other name for.
  it("are the theme's, each by its name", () => {
    expect(new Set(TYPE_SIZES)).toEqual(new Set(SIZES))
  })
})

describe("a type size among merged class names", () => {
  it.each(SIZES)("stays beside a colour that follows it (text-%s)", (size) => {
    expect(cn(`text-${size}`, "font-semibold text-white")).toBe(`text-${size} font-semibold text-white`)
  })

  // Taken for a colour, the size was the later of two colours, and the real one went.
  it.each(SIZES)("stays beside a colour that precedes it, and leaves that colour there (text-%s)", (size) => {
    expect(cn("pl-3 text-fg-2", `text-${size}`)).toBe(`pl-3 text-fg-2 text-${size}`)
  })

  it.each([
    ["text-body", "text-ui"],
    ["text-content", "text-xs"],
    ["text-meta", "text-[13px]"],
    ["text-ui", "text-base"],
    ["text-xs", "text-ui"],
    ["text-[13px]", "text-body"],
    ["text-ui", "text-meta"],
    ["text-sm", "text-content"]
  ])("gives way to a size that follows it, the theme's or one of Tailwind's own (%s, then %s)", (earlier, later) => {
    expect(cn(earlier, later)).toBe(later)
  })

  it("keeps a line height that follows it: a speaker's name in the transcript, set on the height of the lines beside it", () => {
    expect(cn("py-1 text-ui font-medium leading-[22px]", "text-fg-3")).toBe("py-1 text-ui font-medium leading-[22px] text-fg-3")
  })

  // Each of the sizes sets a line height of its own, as Tailwind's sizes do.
  it("takes the place of a line height before it", () => {
    expect(cn("leading-[22px]", "text-ui")).toBe("text-ui")
  })

  it("stays beside an alignment, which is neither a size nor a colour: the name of a column of numbers", () => {
    expect(cn("pb-1.5 pl-0 pr-4 pt-0 text-ui font-medium text-fg-3 last:pr-0", "text-right")).toBe(
      "pb-1.5 pl-0 pr-4 pt-0 text-ui font-medium text-fg-3 last:pr-0 text-right"
    )
  })
})

describe("a text colour among merged class names", () => {
  it("gives way to a colour that follows it, each state to its own", () => {
    expect(cn("text-fg-2 hover:text-white", "text-fg-4 hover:text-fg-2")).toBe("text-fg-4 hover:text-fg-2")
    expect(cn("text-fg-3", "text-amber-200")).toBe("text-amber-200")
    expect(cn("text-fg-3 hover:text-fg-2", "text-white")).toBe("hover:text-fg-2 text-white")
  })

  it("gives way to a colour that follows it across a size, which stays", () => {
    expect(cn("text-fg-2 text-body", "text-accent")).toBe("text-body text-accent")
  })
})

// Each is a merge the interface makes, written as it makes it: a caller's own classes after the look they are merged over.
describe("a caller's own classes, merged over a look", () => {
  /** What every button has before its variant's colours and its size, as the interface's button writes it. */
  const BUTTON =
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-[color,background-color,transform] duration-150 ease-out motion-safe:active:scale-[0.97] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/70 disabled:pointer-events-none disabled:opacity-40"
  const GHOST = `${BUTTON} text-fg-2 hover:bg-white/10 hover:text-white`
  const SECONDARY = `${BUTTON} bg-white/[0.14] text-fg hover:bg-white/20`
  const without = (classes: string, ...gone: string[]): string =>
    classes
      .split(" ")
      .filter((name) => !gone.includes(name))
      .join(" ")

  it("take the place of the look's size: the dot of an answer that is under way", () => {
    expect(cn("inline-block h-2 w-2 rounded-full", "h-1.5 w-1.5 shrink-0 bg-accent motion-safe:animate-pulse")).toBe(
      "inline-block rounded-full h-1.5 w-1.5 shrink-0 bg-accent motion-safe:animate-pulse"
    )
  })

  it("take the place of the look's corners and colours: the toolbar's bin, a button with no text", () => {
    expect(cn(`${GHOST} h-8 w-8`, "rounded-full text-fg-4 hover:text-fg-2")).toBe(
      `${without(GHOST, "rounded-md", "text-fg-2", "hover:text-white")} h-8 w-8 rounded-full text-fg-4 hover:text-fg-2`
    )
  })

  it("take the place of the look's colours and leave it the size of its text: the toolbar's Discard", () => {
    expect(cn(`${GHOST} h-8 px-3 text-body`, "h-8 rounded-full px-3 text-red-300 hover:text-red-200")).toBe(
      `${without(GHOST, "rounded-md", "text-fg-2", "hover:text-white")} text-body h-8 rounded-full px-3 text-red-300 hover:text-red-200`
    )
  })

  it("leave the secondary look its colour and the size of its text: the toolbar's Stop", () => {
    expect(cn(`${SECONDARY} h-8 px-3 text-body`, "h-8 gap-1.5 rounded-full px-3")).toBe(
      `${without(SECONDARY, "gap-1.5", "rounded-md")} text-body h-8 gap-1.5 rounded-full px-3`
    )
  })

  it("add to a look they change nothing of, and may be none: a cell of numbers, and one of words", () => {
    const look = "selectable border-t border-white/[0.06] py-1.5 pl-0 pr-4 last:pr-0"
    expect(cn(look, "text-right tabular-nums")).toBe(`${look} text-right tabular-nums`)
    expect(cn(look, false)).toBe(look)
  })
})
