import { describe, expect, it } from "vitest"
import { formatDuration, formatWhen, truncate } from "../src/renderer/lib/format"
import { createLevelStore } from "../src/renderer/lib/levels"
import { markdownBlocks, renderMarkdown } from "../src/renderer/lib/markdown"
import { isNearBottom } from "../src/renderer/lib/scroll"

describe("formatDuration", () => {
  it("formats seconds, minutes and hours", () => {
    expect(formatDuration(5000)).toBe("5s")
    expect(formatDuration(65000)).toBe("1:05")
    expect(formatDuration(3723000)).toBe("1:02:03")
    expect(formatDuration(-1)).toBe("0s")
  })
})

describe("formatWhen", () => {
  it("shows a time for today and a date otherwise", () => {
    const now = new Date(2026, 8, 17, 15, 0).getTime()
    expect(formatWhen(now - 60_000, now)).toMatch(/\d{1,2}:\d{2}/)
    expect(formatWhen(now - 3 * 86_400_000, now)).toMatch(/Sep/)
  })
})

describe("truncate", () => {
  it("adds an ellipsis only when needed", () => {
    expect(truncate("short", 10)).toBe("short")
    expect(truncate("a long sentence here", 8)).toBe("a long…")
  })
})

describe("renderMarkdown", () => {
  it("escapes html from the model", () => {
    expect(renderMarkdown("<img src=x onerror=alert(1)>")).toBe("<p>&lt;img src=x onerror=alert(1)&gt;</p>")
  })
  it("renders a bold answer line directly followed by catch points", () => {
    const html = renderMarkdown(
      "**Kafka is a distributed log.**\n- topics and partitions\n- consumers read at their own pace\n\nMore detail here."
    )
    expect(html).toBe(
      "<p><strong>Kafka is a distributed log.</strong></p><ul><li>topics and partitions</li><li>consumers read at their own pace</li></ul><p>More detail here.</p>"
    )
  })
  it("renders numbered lists, also right after a line", () => {
    expect(renderMarkdown("Steps:\n1. measure\n2) fix")).toBe("<p>Steps:</p><ol><li>measure</li><li>fix</li></ol>")
  })
  it("renders bold, inline code, lists and fenced code", () => {
    const html = renderMarkdown("**bold** and `code`\n\n- one\n- two\n\n```js\nlet a = 1 < 2\n```")
    expect(html).toContain("<strong>bold</strong>")
    expect(html).toContain("<code>code</code>")
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>")
    expect(html).toContain("<pre><code>let a = 1 &lt; 2</code></pre>")
  })
})

describe("markdownBlocks", () => {
  const samples = [
    "**Answer.**\n- one\n- two\n\nMore detail.\n\n\nAnd a last line.",
    "Intro\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\nAfter the code.",
    "Still streaming a fence:\n\n```py\nprint(1)\n\nprint(2)",
    "\n\nStarts with blank lines",
    "Windows line endings\r\n\r\nsecond paragraph",
    ""
  ]

  it("renders exactly like the whole text when each part is rendered on its own", () => {
    for (const text of samples) expect(markdownBlocks(text).map(renderMarkdown).join("")).toBe(renderMarkdown(text))
  })

  it("never splits inside fenced code", () => {
    expect(markdownBlocks("a\n\n```\nx\n\ny\n```\n\nb")).toEqual(["a", "```\nx\n\ny\n```", "b"])
  })
})

describe("level store", () => {
  it("hands new levels to subscribers without anything else re-rendering", () => {
    const store = createLevelStore<{ microphone: number | null; system: number | null }>({ microphone: null, system: null })
    let calls = 0
    const stop = store.subscribe(() => calls++)
    store.set({ microphone: 0.4, system: 0.1 })
    expect(store.get()).toEqual({ microphone: 0.4, system: 0.1 })
    expect(calls).toBe(1)
    stop()
    store.set({ microphone: 0, system: 0 })
    expect(calls).toBe(1)
  })
})

describe("isNearBottom", () => {
  it("follows new lines only while the reader is at the bottom", () => {
    expect(isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 })).toBe(true)
    expect(isNearBottom({ scrollTop: 580, scrollHeight: 1000, clientHeight: 400 })).toBe(true)
    expect(isNearBottom({ scrollTop: 300, scrollHeight: 1000, clientHeight: 400 })).toBe(false)
    expect(isNearBottom({ scrollTop: 0, scrollHeight: 200, clientHeight: 400 })).toBe(true)
  })
})
