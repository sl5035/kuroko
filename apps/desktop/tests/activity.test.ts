import { METHODS, type MethodResult } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { readRows, type ReadRow } from "../src/renderer/lib/activity"

type Read = MethodResult<"audit.reads">["reads"][number]
type Excerpt = Read["excerpts"][number]

const NOW = new Date(2026, 11, 8, 15, 30)
const ANSWER = "01JE0ANSWER000000000000001"
/** An excerpt as the core lists one that is gone, or whose account is being removed. */
const GONE: Excerpt = { source: null, title: null }

/** A moment of December 2026 by this machine's clock, as the core writes one: the words read the day and the hour by that clock. */
function at(day: number, hour: number, minute = 0): string {
  return new Date(2026, 11, day, hour, minute).toISOString()
}

/** The reads the core lists, which have to be ones the protocol takes. */
function listed(...reads: Read[]): Read[] {
  return METHODS["audit.reads"].result.parse({ reads }).reads
}

/** An answer's reads: one excerpt of GitHub's, read once, for the question asked, unless the test says more. */
function read(more: Partial<Read> = {}): Read {
  return {
    at: at(8, 14, 3),
    actor: "answer",
    purposeRef: ANSWER,
    question: "Who owns the release?",
    reads: 1,
    excerpts: [{ source: "github", title: "Release checklist" }],
    ...more
  }
}

/** What Activity shows of one entry. */
function row(more: Partial<Read> = {}): ReadRow {
  const [shown] = readRows(listed(read(more)), NOW)
  return shown
}

describe("what Activity says was read from the memory", () => {
  it("is nothing when nothing was read", () => {
    expect(readRows(listed(), NOW)).toEqual([])
  })

  it("is a row for each entry, in the order the core lists them, newest first", () => {
    const rows = readRows(listed(read({ question: "Who owns the release?" }), read({ question: "When is the freeze?" })), NOW)
    expect(rows.map(({ why }) => why)).toEqual(["“Who owns the release?”", "“When is the freeze?”"])
  })

  it("says when the first excerpt was read as Meetings words a time: the day, then the time of day, by this machine's clock", () => {
    expect(row({ at: at(8, 14, 3) }).when).toMatch(/^Today, 2:03\sPM$/)
    expect(row({ at: at(7, 9, 0) }).when).toMatch(/^Yesterday, 9:00\sAM$/)
    expect(row({ at: at(3, 16, 40) }).when).toMatch(/^Thursday, December 3, 4:40\sPM$/)
  })

  it("says that an answer read, and the question it was asked", () => {
    const { who, why } = row()
    expect({ who, why }).toEqual({ who: "An answer", why: "“Who owns the release?”" })
  })

  it("says of an answer that is no longer kept that it was deleted, with no question", () => {
    const { who, why } = row({ purposeRef: ANSWER, question: null })
    expect({ who, why }).toEqual({ who: "An answer", why: "An answer since deleted" })
  })

  it("says that a line checked from the command line read, for no answer it named", () => {
    const { who, why } = row({ actor: "dev.checkLine", purposeRef: null, question: null })
    expect({ who, why }).toEqual({ who: "A line checked from the command line", why: "No answer named" })
  })

  it("names a reader it has no words for as the core names it, a name every object has among them", () => {
    expect(["mcp:notes", "toString", "constructor"].map((actor) => row({ actor }).who)).toEqual(["mcp:notes", "toString", "constructor"])
  })

  it("counts the excerpts by source in the order first read, then those since deleted, and lists each as it is now", () => {
    const excerpts = [
      { source: "linear", title: "ENG-12 Ship the release" },
      { source: "github", title: "Release checklist" },
      { source: "linear", title: "ENG-14 Freeze the branch" },
      GONE
    ]
    expect(row({ reads: 4, excerpts })).toMatchObject({
      count: "4 excerpts: 2 from Linear, 1 from GitHub, 1 since deleted",
      excerpts: ["Linear: ENG-12 Ship the release", "GitHub: Release checklist", "Linear: ENG-14 Freeze the branch", "Deleted since"]
    })
  })

  it("counts an excerpt read again among the reads and lists it once", () => {
    const excerpts = [
      { source: "github", title: "Release checklist" },
      { source: "github", title: "Release notes" }
    ]
    expect(row({ reads: 3, excerpts })).toMatchObject({
      count: "3 excerpts: 2 from GitHub, 1 read again",
      excerpts: ["GitHub: Release checklist", "GitHub: Release notes"]
    })
  })

  it("says one excerpt in the singular", () => {
    expect(row({ reads: 1, excerpts: [{ source: "github", title: "Release checklist" }] }).count).toBe("1 excerpt: 1 from GitHub")
  })

  it("says of an entry whose every excerpt is gone that each was deleted", () => {
    expect(row({ reads: 2, excerpts: [GONE, GONE] })).toMatchObject({
      count: "2 excerpts: 2 since deleted",
      excerpts: ["Deleted since", "Deleted since"]
    })
  })

  it("names a source as Sources does, the meetings as Meetings, and one it has no words for as the core names it", () => {
    const excerpts = [
      { source: "meeting", title: "Weekly sync" },
      { source: "fixture", title: "Made-up event" },
      { source: "jira", title: "Roadmap" }
    ]
    expect(row({ reads: 3, excerpts })).toMatchObject({
      count: "3 excerpts: 1 from Meetings, 1 from Fixture, 1 from jira",
      excerpts: ["Meetings: Weekly sync", "Fixture: Made-up event", "jira: Roadmap"]
    })
  })
})
