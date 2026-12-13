import { describe, expect, it } from "vitest"
import { besideRightEdge, centered, centeredToolbar, clampToolbar, leftOf, panelPosition } from "../src/main/windows/layout"

// A 14-inch MacBook's work area: the menu bar takes the top 33 points.
const AREA = { x: 0, y: 33, width: 1512, height: 949 }
const TOOLBAR = { width: 360, height: 44 }
const PANEL = { width: 528, height: 380 }
const OVERLAP = 4

describe("panel position", () => {
  it("hangs centred under the toolbar, tucked by the overlap", () => {
    expect(panelPosition({ x: 576, y: 73, ...TOOLBAR }, PANEL, OVERLAP)).toEqual({ x: 492, y: 113 })
  })
})

describe("toolbar clamping", () => {
  it("keeps a lone toolbar inside the work area", () => {
    expect(clampToolbar({ x: -50, y: 10 }, TOOLBAR, null, OVERLAP, AREA)).toEqual({ x: 0, y: 33 })
    expect(clampToolbar({ x: 2000, y: 2000 }, TOOLBAR, null, OVERLAP, AREA)).toEqual({ x: 1152, y: 938 })
  })

  it("keeps a wider panel on screen by holding the toolbar back from the edges", () => {
    // The panel sticks out 84 points on each side of the toolbar.
    expect(clampToolbar({ x: 0, y: 200 }, TOOLBAR, PANEL, OVERLAP, AREA).x).toBe(84)
    expect(clampToolbar({ x: 1400, y: 200 }, TOOLBAR, PANEL, OVERLAP, AREA).x).toBe(1068)
  })

  it("stops the toolbar high enough for the panel to fit below it", () => {
    // Toolbar 44 + panel 380 - overlap 4 = 420 points tall together.
    expect(clampToolbar({ x: 500, y: 900 }, TOOLBAR, PANEL, OVERLAP, AREA).y).toBe(562)
  })

  it("keeps the top in view when the pair is taller than the screen", () => {
    const short = { x: 0, y: 33, width: 1512, height: 300 }
    expect(clampToolbar({ x: 500, y: 200 }, TOOLBAR, PANEL, OVERLAP, short).y).toBe(33)
  })

  it("works on a display left of the primary one", () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1080 }
    expect(clampToolbar({ x: -10, y: 500 }, TOOLBAR, null, OVERLAP, left)).toEqual({ x: -360, y: 500 })
  })
})

describe("an ordinary window's first position", () => {
  const SETTINGS = { width: 760, height: 520 }

  it("is the middle of the work area, on whole points", () => {
    expect(centered(SETTINGS, AREA)).toEqual({ x: 376, y: 248 })
  })

  it("is the middle of a display left of the primary one, too", () => {
    expect(centered(SETTINGS, { x: -1920, y: 0, width: 1920, height: 1080 })).toEqual({ x: -1340, y: 280 })
  })
})

describe("the room left of a window that stands in a work area", () => {
  const SETTINGS = { width: 760, height: 520 }
  const GUIDE_AT_THE_EDGE = { x: 888, y: 148, width: 600, height: 720 }

  it("is the work area up to that window, where what is to open fits there", () => {
    expect(leftOf(AREA, GUIDE_AT_THE_EDGE, SETTINGS)).toEqual({ ...AREA, width: 888 })
    expect(leftOf(AREA, { ...GUIDE_AT_THE_EDGE, x: 760 }, SETTINGS)).toEqual({ ...AREA, width: 760 })
  })

  it("is the whole work area where it does not fit, and where no window stands", () => {
    expect(leftOf(AREA, { ...GUIDE_AT_THE_EDGE, x: 759 }, SETTINGS)).toEqual(AREA)
    expect(leftOf(AREA, { ...GUIDE_AT_THE_EDGE, x: 100 }, SETTINGS)).toEqual(AREA)
    expect(leftOf(AREA, null, SETTINGS)).toEqual(AREA)
  })

  it("is the whole work area where that window stands on another display", () => {
    expect(leftOf(AREA, { ...GUIDE_AT_THE_EDGE, x: 1512 + 1296 }, SETTINGS)).toEqual(AREA)
    expect(leftOf(AREA, { ...GUIDE_AT_THE_EDGE, x: -624 }, SETTINGS)).toEqual(AREA)
  })

  it("is counted from the left edge of a display that does not begin at zero", () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1080 }
    expect(leftOf(left, { ...GUIDE_AT_THE_EDGE, x: -624 }, SETTINGS)).toEqual({ ...left, width: 1296 })
  })
})

describe("the setup guide's first place", () => {
  const GUIDE = { width: 600, height: 720 }
  const MARGIN = 24

  it("is against the right edge of the work area and in the middle of its height, at the size asked for", () => {
    expect(besideRightEdge(GUIDE, AREA, MARGIN)).toEqual({
      x: 1512 - 24 - 600,
      y: Math.round(33 + (949 - 720) / 2),
      width: 600,
      height: 720
    })
  })

  it("is against the right edge of a display left of the primary one, too", () => {
    expect(besideRightEdge(GUIDE, { x: -1920, y: 0, width: 1920, height: 1080 }, MARGIN)).toEqual({
      x: -624,
      y: 180,
      width: 600,
      height: 720
    })
  })

  // A window as tall as the spec would hang off a small screen, with its buttons below the edge.
  it("is as tall as a short work area has room for inside the margins, and no taller", () => {
    expect(besideRightEdge(GUIDE, { x: 0, y: 25, width: 1280, height: 743 }, MARGIN)).toMatchObject({ y: 49, height: 695 })
    expect(besideRightEdge(GUIDE, { x: 0, y: 25, width: 1280, height: 768 }, MARGIN)).toMatchObject({ y: 25 + 24, height: 720 })
    expect(besideRightEdge(GUIDE, { x: 0, y: 25, width: 1280, height: 769 }, MARGIN)).toMatchObject({
      y: Math.round(25 + 49 / 2),
      height: 720
    })
  })

  it("is as wide as a narrow work area has room for inside the margins, and no wider", () => {
    expect(besideRightEdge(GUIDE, { x: 0, y: 0, width: 640, height: 900 }, MARGIN)).toMatchObject({ x: 24, width: 592 })
  })
})

describe("default toolbar position", () => {
  it("is centred near the top of the work area", () => {
    expect(centeredToolbar(TOOLBAR, AREA, 40)).toEqual({ x: 576, y: 73 })
  })
})
