import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { SETTINGS_BACKGROUND } from "../src/main/windows/config"

// The overlay's colours live in the Tailwind config; these checks keep its text readable wherever it floats.
const { theme } = createRequire(import.meta.url)("../tailwind.config.js") as {
  theme: { extend: { colors: { accent: { DEFAULT: string; fill: string; hover: string }; surface: string; fg: Record<string, string> } } }
}
const colors = theme.extend.colors

type Rgba = [number, number, number, number]

/** "#rrggbb" or "rgb(r g b / a)". */
function parse(color: string): Rgba {
  const hex = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i)
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16), 1]
  const rgb = color.match(/^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/)
  if (!rgb) throw new Error(`unreadable colour ${color}`)
  return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4])]
}

/** `top` painted over an opaque `bottom`. */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3]
  return [0, 1, 2].map((i) => top[i] * a + bottom[i] * (1 - a)).concat(1) as Rgba
}

function luminance([r, g, b]: Rgba): number {
  const lin = (c: number) => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/** WCAG contrast ratio of two opaque colours. */
function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const WHITE: Rgba = [255, 255, 255, 1]

describe("overlay colours", () => {
  it.each(["fill", "hover"] as const)("white text on an accent button reads at 4.5:1 (%s)", (state) => {
    expect(contrast(WHITE, parse(colors.accent[state]))).toBeGreaterThanOrEqual(4.5)
  })

  // The overlay is see-through, and a white document behind it is the hardest case for light text.
  const panel = over(parse(colors.surface), WHITE)

  it.each(["DEFAULT", "2", "3"])("text level %s on the panel reads at 4.5:1 over a white page", (level) => {
    expect(contrast(over(parse(colors.fg[level]), panel), panel)).toBeGreaterThanOrEqual(4.5)
  })

  it("the faintest text level, for placeholders, reads at 3:1 over a white page", () => {
    expect(contrast(over(parse(colors.fg["4"]), panel), panel)).toBeGreaterThanOrEqual(3)
  })

  it("accent text on the panel reads at 4.5:1 over a white page", () => {
    expect(contrast(parse(colors.accent.DEFAULT), panel)).toBeGreaterThanOrEqual(4.5)
  })
})

describe("the settings window's colour", () => {
  // The shell fills the window and the page paints the surface over it. Two colours there would show as a seam
  // while the window is resized, and as a flash before the page is drawn.
  it("is the surface's own, with nothing showing through", () => {
    const [red, green, blue] = parse(colors.surface)
    expect(parse(SETTINGS_BACKGROUND)).toEqual([red, green, blue, 1])
  })
})
