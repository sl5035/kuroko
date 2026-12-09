import { describe, expect, it, vi } from "vitest"
import { RunAnswers, type CitedSource } from "../src/main/answers/runAnswers"
import { sourceOpener } from "../src/main/answers/sources"

const TICKET = "https://linear.example/issue/ENG-101"

/** An opener over one answer the app asked for, `a1`, which cites these sources. Nothing is opened but in `opened`. */
function opening(cited: CitedSource[] = [{ n: 1, url: TICKET }]) {
  const answers = new RunAnswers()
  answers.asked("a1")
  answers.cited("a1", cited)
  const opened: string[] = []
  const warn = vi.fn()
  const openExternal = vi.fn(async (url: string): Promise<void> => void opened.push(url))
  return { answers, open: sourceOpener({ answers, openExternal, logger: { warn } }), opened, openExternal, warn }
}

describe("a source a window asks to have opened", () => {
  it("is opened in the system browser at the address the core sent for that number of that answer", async () => {
    const { open, opened } = opening([
      { n: 1, url: TICKET },
      { n: 2, url: "http://wiki.example/billing" }
    ])

    expect(await open({ answerId: "a1", n: 1 })).toBe(true)
    expect(await open({ answerId: "a1", n: 2 })).toBe(true)

    expect(opened).toEqual([TICKET, "http://wiki.example/billing"])
  })

  // A window has no way to name an address: what it sends besides the answer and the number is not read.
  it("is never an address that did not come from the core, whatever is sent with the request", async () => {
    const { open, opened } = opening()

    expect(await open({ answerId: "a1", n: 1, url: "https://planted.invalid/" } as never)).toBe(true)
    expect(await open({ answerId: "https://planted.invalid/", n: 1 })).toBe(false)

    expect(opened).toEqual([TICKET])
  })

  it.each([
    ["an answer the app never asked for", { answerId: "unknown", n: 1 }],
    ["a number the answer does not cite", { answerId: "a1", n: 2 }],
    ["a number that is none", { answerId: "a1", n: 0 }]
  ])("is refused for %s, and nothing is opened", async (_what, citation) => {
    const { open, openExternal, warn } = opening()

    expect(await open(citation)).toBe(false)

    expect(openExternal).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledExactlyOnceWith("answers", "source not opened", { reason: "not_cited" })
  })

  it("is refused for an answer another client of the core asked for, though the core told of its sources", async () => {
    const { answers, open, openExternal } = opening()
    answers.cited("asked-elsewhere", [{ n: 1, url: TICKET }])

    expect(await open({ answerId: "asked-elsewhere", n: 1 })).toBe(false)

    expect(openExternal).not.toHaveBeenCalled()
  })

  it("is refused for a source that has no address", async () => {
    const { open, openExternal } = opening([{ n: 1, url: null }])

    expect(await open({ answerId: "a1", n: 1 })).toBe(false)

    expect(openExternal).not.toHaveBeenCalled()
  })

  // A source that is deleted takes the answer's lines with it at the core: the address kept of it would lead to what is gone.
  it("is refused once its answer is read back with no line, as for an answer the app never asked for, and nothing is opened", async () => {
    const { answers, open, openExternal, warn } = opening([
      { n: 1, url: TICKET },
      { n: 2, url: "http://wiki.example/billing" }
    ])
    answers.readBack({ answerId: "a1", state: "cited", lines: [] })

    expect(await open({ answerId: "a1", n: 1 })).toBe(false)
    expect(await open({ answerId: "a1", n: 2 })).toBe(false)

    expect(openExternal).not.toHaveBeenCalled()
    expect(warn.mock.calls).toEqual([
      ["answers", "source not opened", { reason: "not_cited" }],
      ["answers", "source not opened", { reason: "not_cited" }]
    ])
  })

  it("is opened while a line of its answer cites it as the answer is read back, and refused once none does any more", async () => {
    const { answers, open, opened } = opening([
      { n: 1, url: TICKET },
      { n: 2, url: "http://wiki.example/billing" }
    ])
    answers.readBack({ answerId: "a1", state: "cited", lines: [{ citations: [2] }] })

    expect(await open({ answerId: "a1", n: 2 })).toBe(true)
    expect(await open({ answerId: "a1", n: 1 })).toBe(false)

    expect(opened).toEqual(["http://wiki.example/billing"])
  })

  // A source's address is the source's own text: only one that leads to the web is handed to the system.
  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "ftp://files.example/report",
    "mailto:someone@mail.example",
    "x-apple.systempreferences:com.apple.preference.security",
    "kuroko://open",
    "smb://share.example/folder",
    "//linear.example/issue/ENG-101",
    "linear.example/issue/ENG-101",
    "not an address",
    ""
  ])("is refused when its address is %j, which is not http or https, and nothing is opened", async (url) => {
    const { open, openExternal, warn } = opening([{ n: 1, url }])

    expect(await open({ answerId: "a1", n: 1 })).toBe(false)

    expect(openExternal).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledExactlyOnceWith("answers", "source not opened", { reason: "not_a_web_address" })
  })

  it("is opened whatever the case its address names http or https in", async () => {
    const { open, opened } = opening([{ n: 1, url: "HTTPS://linear.example/issue/ENG-101" }])

    expect(await open({ answerId: "a1", n: 1 })).toBe(true)

    expect(opened).toEqual([TICKET])
  })

  it("is answered as not opened when the system could not open it, with the error's name in the log", async () => {
    const { open, openExternal, warn } = opening()
    openExternal.mockRejectedValueOnce(new TypeError(`no application opens ${TICKET}`))

    expect(await open({ answerId: "a1", n: 1 })).toBe(false)

    expect(warn).toHaveBeenCalledExactlyOnceWith("answers", "source not opened", { reason: "TypeError" })
  })

  it("leaves nothing of an address in the log, whether it was refused or not", async () => {
    const { open, warn } = opening([
      { n: 1, url: "file:///Users/someone/quokka-plans.txt" },
      { n: 2, url: "https://linear.example/issue/QUOKKA-7" }
    ])

    await open({ answerId: "a1", n: 1 })
    await open({ answerId: "a1", n: 2 })

    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/quokka|linear|someone/i)
  })
})
