import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import { MOST_TRACKER_ITEMS, namedIn, searchExcerpts, TOP_HITS, type Excerpt } from "../../src/answers/evidence"
import { SMALL_WORKSPACE_DIR } from "../../src/cli"
import { searchableCore } from "../../src/retrieval/suite"
import { z } from "zod"

// The test loads the small workspace into a whole test core and waits for its readings: seconds on a busy machine.
const LOADS_A_CORE_MS = 120_000

function excerpt(source: string, objectIds: string[], text: string, title = "a title"): Excerpt {
  return { chunkId: `chunk-${objectIds.join("-")}`, source, title, ts: "2026-10-02T08:05:00.000Z", text, objectIds }
}

describe("the tracker items a question's evidence names", () => {
  test("eight hits are shown, and the histories of five items read at most", () => {
    expect(TOP_HITS).toBe(8)
    expect(MOST_TRACKER_ITEMS).toBe(5)
  })

  test("the issues and pull requests among the hits' objects come first, in the order of the hits, each once", () => {
    const excerpts = [
      excerpt("slack", ["message:C09/1.000000", "message:C09/2.000000"], "Nothing of a key here."),
      excerpt("github", ["pull_request:made-up/launch#31"], "Add the launch flag"),
      excerpt("linear", ["issue:OPS-7"], "Launch checklist"),
      excerpt("gdrive", ["document:notes"], "Notes"),
      excerpt("github", ["comment:review-1"], "Looks good."),
      excerpt("linear", ["issue:OPS-7"], "the second chunk of a long issue"),
      excerpt("linear", ["project:0001"], "A project is no tracker item.")
    ]

    expect(namedIn("Who owns the launch checklist?", excerpts)).toEqual({
      objects: [
        { source: "github", objectId: "pull_request:made-up/launch#31", key: "#31" },
        { source: "linear", objectId: "issue:OPS-7", key: "OPS-7" }
      ],
      mentioned: []
    })
  })

  test("the keys the question and the hits' titles and texts name come after them: the question's, then in the order of the hits", () => {
    const excerpts = [
      excerpt("slack", ["message:C09/1.000000"], "Kicking off, tracked in OPS-9. See also #44 and OPS-7.", "#launch, about OPS-12"),
      excerpt("linear", ["issue:OPS-7"], "Launch checklist\nBlocked by OPS-3 (and OPS-9)."),
      excerpt("github", ["comment:review-1"], "Fixes #44; follows #45.")
    ]

    expect(namedIn("Is OPS-20 or #31 holding up the launch, or OPS-9?", excerpts)).toEqual({
      objects: [{ source: "linear", objectId: "issue:OPS-7", key: "OPS-7" }],
      // OPS-7 is a hit's own object, so the message that names it adds nothing; a key named twice is named once.
      mentioned: ["OPS-20", "#31", "OPS-9", "OPS-12", "#44", "OPS-3", "#45"]
    })
  })

  test("a key is read as people write one, and nothing that only looks like one from inside a word, a path or a longer number", () => {
    const text =
      "ENG-101, (ENG-102). #214: and A1-7 are keys; eng-103, x#215, made-up/launch#216, ENG-104b, ENG-105-rc, #217th and ##218 are not."

    expect(namedIn(text, []).mentioned).toEqual(["ENG-101", "ENG-102", "#214", "A1-7"])
  })
})

describe("the search the versions shown hits make", () => {
  test(
    "fuses every leg, as those versions were measured, where a search that names no legs ranks by notes as an answer's does",
    async () => {
      const { testCore } = await searchableCore(SMALL_WORKSPACE_DIR)
      onTestFinished(() => testCore.stop())
      const { client, platform } = testCore
      const questions = z
        .array(z.looseObject({ question: z.string() }))
        .parse(JSON.parse(fs.readFileSync(path.join(SMALL_WORKSPACE_DIR, "questions.json"), "utf8")))
      const ids = async (params: { query: string; limit: number; legs?: ["exact", "keyword", "vector"] }): Promise<string[]> =>
        (await client.call("search.query", params)).hits.map(({ chunkId }) => chunkId)

      const found = []
      for (const { question } of questions) {
        const search = { query: question, limit: TOP_HITS }
        const searched = await searchExcerpts(client, platform.clock, search)
        const fused = await ids({ ...search, legs: ["exact", "keyword", "vector"] })
        found.push({ searched: searched.excerpts.map(({ chunkId }) => chunkId), fused, ranked: await ids(search) })
      }

      expect(found.map(({ searched }) => searched)).toEqual(found.map(({ fused }) => fused))
      expect(found.filter(({ fused, ranked }) => fused.join() !== ranked.join()).length).toBeGreaterThan(0)
    },
    LOADS_A_CORE_MS
  )
})
