import { describe, expect, test } from "vitest"
import type { CodeCommit } from "../../../src/connectors/contract"
import { createCodeReader } from "../../../src/connectors/github/code"
import type { RecordedExchange } from "../../../src/testing/index"
import { API, clientOf, get, json, left, NEVER, platformOn, REPOSITORY_PATH, wordOf } from "./scripted"
import { REPOSITORY } from "./support"

const COMMIT_ID = "c".repeat(40)
const TREE_ID = "d".repeat(40)
const [FIRST, SECOND, THIRD, FOURTH] = ["1", "2", "3", "4"].map((digit) => digit.repeat(40)) as [string, string, string, string]
const TOLD = {
  ...REPOSITORY,
  node_id: "R_7001",
  html_url: "https://github.example/tallybrook/ledger-service",
  default_branch: "release/next"
}
const BRANCH = { commit: { sha: COMMIT_ID, commit: { committer: { date: "2026-10-10T09:07:00Z" }, tree: { sha: TREE_ID } } } }
const BRANCH_PATH = `${REPOSITORY_PATH}/branches/release%2Fnext`
const TREE_PATH = `${REPOSITORY_PATH}/git/trees/${TREE_ID}?recursive=1`
const COMMIT: CodeCommit = {
  name: "tallybrook/ledger-service",
  url: "https://github.example/tallybrook/ledger-service",
  visibility: "private",
  branch: "release/next",
  commit: COMMIT_ID,
  committedAt: "2026-10-10T09:07:00.000Z",
  containerRef: "R_7001",
  filesRef: TREE_ID
}

function readerOn(recordings: RecordedExchange[]) {
  const platform = platformOn(recordings)
  return { platform, reader: createCodeReader(clientOf(platform)) }
}

describe("the newest commit of a repository", () => {
  test("is that of its main branch, whatever that is called, with the repository's name and address", async () => {
    const { reader } = readerOn([get(REPOSITORY_PATH, json(200, TOLD)), get(BRANCH_PATH, json(200, BRANCH))])

    expect(await reader.newest("7001", NEVER)).toEqual(COMMIT)
  })

  test("says that a public repository is public", async () => {
    const { reader } = readerOn([get(REPOSITORY_PATH, json(200, { ...TOLD, private: false })), get(BRANCH_PATH, json(200, BRANCH))])

    expect(await reader.newest("7001", NEVER)).toMatchObject({ visibility: "public" })
  })

  test("is null while nothing was ever committed: the repository is there and its main branch is not", async () => {
    const { reader } = readerOn([get(REPOSITORY_PATH, json(200, TOLD)), get(BRANCH_PATH, json(404, { message: "Branch not found" }))])

    expect(await reader.newest("7001", NEVER)).toBeNull()
  })

  test("throws stream_gone for a repository that is gone, and forbidden for a token without the Contents permission", async () => {
    const gone = readerOn([get(REPOSITORY_PATH, json(404, { message: "Not Found" }))])
    const lacking = readerOn([
      get(REPOSITORY_PATH, json(200, TOLD)),
      get(BRANCH_PATH, json(403, { message: "Resource not accessible by personal access token" }))
    ])

    expect(await gone.reader.newest("7001", NEVER).catch(wordOf)).toBe("stream_gone")
    expect(await lacking.reader.newest("7001", NEVER).catch(wordOf)).toBe("forbidden")
  })

  test("asks nothing for a container that is no repository's id", async () => {
    const { platform, reader } = readerOn([])

    expect(await reader.newest("../user", NEVER).catch(wordOf)).toBe("stream_gone")
    expect(platform.http.requests).toEqual([])
  })
})

describe("the files of a commit", () => {
  test("are its blobs with their sizes: no folder, no link and no other repository inside it", async () => {
    const tree = [
      { path: "src", mode: "040000", type: "tree", sha: TREE_ID },
      { path: "src/ledger.ts", mode: "100644", type: "blob", sha: FIRST, size: 412 },
      { path: "bin/run", mode: "100755", type: "blob", sha: SECOND, size: 30 },
      { path: "latest", mode: "120000", type: "blob", sha: THIRD, size: 13 },
      { path: "vendor/tool", mode: "160000", type: "commit", sha: FOURTH }
    ]
    const { reader } = readerOn([get(TREE_PATH, json(200, { truncated: false, tree }))])

    expect(await reader.files("7001", COMMIT, NEVER)).toEqual([
      { path: "src/ledger.ts", blob: FIRST, bytes: 412 },
      { path: "bin/run", blob: SECOND, bytes: 30 }
    ])
  })

  test("are null for a commit of more files than GitHub lists in one reply", async () => {
    const { reader } = readerOn([get(TREE_PATH, json(200, { truncated: true, tree: [] }))])

    expect(await reader.files("7001", COMMIT, NEVER)).toBeNull()
  })
})

describe("the texts of files", () => {
  test("are asked for in one query by their ids, which reads and changes nothing, and come back each with its id", async () => {
    const node = {
      b0: { text: "export {}\n", isTruncated: false },
      b1: { text: null, isTruncated: false },
      b2: { text: "cut sh", isTruncated: true },
      b3: null
    }
    const { platform, reader } = readerOn([{ request: { method: "POST", url: `${API}/graphql` }, response: json(200, { data: { node } }) }])

    expect(await reader.texts(COMMIT, [FIRST, SECOND, THIRD, FOURTH], NEVER)).toEqual([
      { blob: FIRST, text: "export {}\n" },
      { blob: SECOND, text: null },
      // A text GitHub cut short is none: an answer must never rest on half a file.
      { blob: THIRD, text: null },
      { blob: FOURTH, text: null }
    ])
    const body = JSON.parse(platform.http.requests[0]?.body ?? "") as { query: string; variables: unknown }
    expect(body.variables).toEqual({ id: "R_7001" })
    expect(body.query).toMatch(/^query\(/)
    for (const [index, blob] of [FIRST, SECOND, THIRD, FOURTH].entries()) expect(body.query).toContain(`b${index}: object(oid: "${blob}")`)
  })

  test("hold the next request back once GitHub's budget is half used", async () => {
    const reply = json(200, { data: { node: { b0: { text: "a" } } } }, left(2_400))
    const { reader } = readerOn([{ request: { method: "POST", url: `${API}/graphql` }, response: reply }])

    expect(reader.holdUntil()).toBeNull()
    await reader.texts(COMMIT, [FIRST], NEVER)

    expect(reader.holdUntil()).toBe("2026-10-10T11:00:00.000Z")
  })
})
