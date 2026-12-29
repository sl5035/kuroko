import { describe, expect, test } from "vitest"
import { memorySecrets } from "../../src/platform/secrets"
import { codeOf, openCodeStore } from "../../src/store/code"
import { confirming, FakeClock, type RecordedResponse, type StandIn } from "../../src/testing/index"
import { filesHolding } from "../platform/support"
import { ownTestCore } from "../server/support"
import { caughtUp, checked, ownConnection, settled, until } from "./support"

const GITHUB = "https://api.github.com"
const NOW = Date.parse("2026-12-04T15:00:00.000Z")
const EVERY = 300_000
const QUESTION = "How often do we retry a webhook?"
const [FIRST, SECOND] = ["1", "2"].map((digit) => digit.repeat(40)) as [string, string]
const TREE = "d".repeat(40)
const RETRY_TEXT = "export const MOST_RETRIES = 3\nexport const PAUSE_MS = 250\n"
// A word of the file that no other text holds, to look for on the disk once the copy is to be gone.
const MARK = "MOST_RETRIES"
const REPOSITORY = {
  id: 7001,
  node_id: "R_7001",
  full_name: "tallybrook/ledger-service",
  private: true,
  html_url: "https://github.example/tallybrook/ledger-service",
  default_branch: "main"
}

/** What the stand-in for GitHub serves: one commit of one file, and nothing else of the repository. */
interface Served {
  commit: string
  text: string
  /** Whether the token may read what the repository holds. */
  readable: boolean
}

function github(served: Served): StandIn {
  const said = (value: unknown, status = 200): RecordedResponse => ({ status, body: JSON.stringify(value) })
  return ({ method, url, body }) => {
    const { origin, pathname } = new URL(url)
    if (origin !== GITHUB) return undefined
    if (method === "POST" && pathname === "/graphql") {
      const { query } = JSON.parse(body) as { query: string }
      return query.startsWith("query(") ? said({ data: { node: { b0: { text: served.text, isTruncated: false } } } }) : undefined
    }
    if (method !== "GET") return undefined
    switch (pathname) {
      case "/user":
        return said({ id: 4101, login: "mokafor" })
      case "/user/repos":
        return said([REPOSITORY])
      case "/repositories/7001":
        return said(REPOSITORY)
      case "/repositories/7001/branches/main": {
        const commit = { committer: { date: "2026-12-01T08:00:00Z" }, tree: { sha: TREE } }
        const lacking = { message: "Resource not accessible by personal access token" }
        return served.readable ? said({ commit: { sha: served.commit, commit } }) : said(lacking, 403)
      }
      case `/repositories/7001/git/trees/${TREE}`: {
        const file = { path: "src/retry.ts", mode: "100644", type: "blob", sha: served.commit, size: served.text.length }
        return said({ truncated: false, tree: [file] })
      }
      default:
        // The repository holds no issue and no comment.
        return said([])
    }
  }
}

/** A core with an account of GitHub that reads one repository, whose code is copied once the setting is on. */
async function reading({ on = true, ...rest }: Partial<Served> & { on?: boolean } = {}) {
  const served: Served = { commit: FIRST, text: RETRY_TEXT, readable: true, ...rest }
  const testCore = await ownTestCore({
    clock: new FakeClock(NOW),
    standIn: github(served),
    secrets: memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" })
  })
  const { client, platform, providers } = testCore
  await client.subscribe(["sources.changed", "answer.done"])
  if (on) await client.call("settings.update", { changes: { "sources.code": true } })
  const { accountId } = await client.call("sources.connect", { source: "github" })
  await client.call("sources.setSecret", { accountId, slot: "token", value: "made-up-token" })
  await checked(client, accountId)
  await client.call("sources.configure", { accountId, containers: ["7001"], since: null })
  const db = ownConnection(testCore)
  await caughtUp(testCore, db)
  const account = async () => (await client.call("sources.list", {})).accounts.find((one) => one.accountId === accountId)
  const ended = new Set<string>()
  client.on("answer.done", ({ answerId }) => void ended.add(answerId))
  return {
    testCore,
    client,
    platform,
    served,
    accountId,
    account,
    caughtUp: () => caughtUp(testCore, db),
    /** Asks the question of a model that hands it on, reads the file and answers from it, and waits for the answer's end. */
    async ask() {
      const { openai } = providers
      openai.reply(["NEEDS_CODE\n"])
      openai.reply([{ call: { id: "c1", name: "read_file", input: { path: "src/retry.ts", from: 1, to: 3 } } }])
      openai.reply(["It retries a webhook 3 times. [src/retry.ts:1-2]\n"])
      openai.checkReplyAlways(confirming)
      const { answerId } = await client.call("answer.ask", { question: QUESTION })
      await until(testCore, () => ended.has(answerId))
      return client.call("answer.get", { answerId })
    }
  }
}

describe("a core that reads the code of a GitHub repository", () => {
  test("copies it by reads alone, all sent to GitHub's own host, and says how the copy stands", async () => {
    const { platform, account } = await reading()

    expect((await account())?.code).toEqual([
      {
        container: "7001",
        committedAt: "2026-12-01T08:00:00.000Z",
        files: 1,
        checkedAt: "2026-12-04T15:00:00.000Z",
        reading: null,
        error: null
      }
    ])
    const posts = platform.http.requests.filter(({ method }) => method !== "GET")
    expect(posts.map(({ method, url }) => `${method} ${url}`)).toEqual([`POST ${GITHUB}/graphql`])
    expect(posts.every(({ body }) => !body.includes("mutation"))).toBe(true)
    expect(platform.logger.records.filter(({ event }) => event === "refused")).toEqual([])
  })

  test("answers a question from it, with the file and the lines the answer rests on, which open", async () => {
    const { client, ask, platform, account } = await reading()

    const answer = await ask()

    expect(answer).toMatchObject({
      state: "cited",
      lines: [{ text: "It retries a webhook 3 times.", citations: [1], state: "confirmed" }],
      trail: [{ tool: "read_file", say: "src/retry.ts:1-3" }]
    })
    const [cited] = answer.citations
    expect(codeOf(cited?.chunkId ?? "")).toMatchObject({ repositoryId: "7001", from: 1, to: 2 })
    expect(await client.call("search.open", { chunkId: cited?.chunkId ?? "" })).toMatchObject({
      source: "github",
      title: "src/retry.ts:1-2",
      url: `https://github.example/tallybrook/ledger-service/blob/${FIRST}/src/retry.ts#L1-L2`,
      text: RETRY_TEXT.trimEnd(),
      visibility: "private",
      spans: []
    })
    // What was read is told with the rest, by the file's name.
    const { reads } = await client.call("audit.reads", { since: "2026-12-04T00:00:00.000Z" })
    expect(reads.flatMap(({ excerpts }) => excerpts)).toContainEqual({ source: "github", title: "src/retry.ts:1-3" })
    // None of it became an event or a chunk: the code is searched, and never embedded.
    expect(await account()).toMatchObject({ events: 0, chunks: 0 })
    platform.logger.assertNoContent([MARK, "retry.ts", QUESTION, "tallybrook"])
  })

  test("reads nothing of it until the setting is on, and then at once", async () => {
    const { client, account, platform, caughtUp: done } = await reading({ on: false })
    expect((await account())?.code).toEqual([])
    expect(platform.http.requests.some(({ url }) => url.includes("/branches/") || url.includes("/git/"))).toBe(false)

    await client.call("settings.update", { changes: { "sources.code": true } })
    await done()

    expect((await account())?.code).toMatchObject([{ files: 1 }])
  })

  test("reads a newer commit within five minutes, and a line cited of the older one opens no more", async () => {
    const { client, account, ask, served, testCore, platform, caughtUp: done } = await reading()
    const [cited] = (await ask()).citations
    served.commit = SECOND
    served.text = "export const MOST_RETRIES = 5\n"

    platform.clock.advance(EVERY)
    await done()

    expect((await account())?.code).toMatchObject([{ files: 1, checkedAt: "2026-12-04T15:05:00.000Z" }])
    await expect(client.call("search.open", { chunkId: cited?.chunkId ?? "" })).rejects.toMatchObject({ code: "not_found" })
    await settled(testCore)
  })

  test("says that the token may not read it, and reads it once the user gave the permission and asks", async () => {
    const { client, accountId, account, served, caughtUp: done } = await reading({ readable: false })
    expect((await account())?.code).toMatchObject([{ committedAt: null, error: "forbidden" }])
    // The issues are read all the same: the code's permission is one of its own.
    expect(await account()).toMatchObject({ status: "connected", check: { answer: { problem: null } } })

    served.readable = true
    await client.call("sources.syncNow", { accountId })
    await done()

    expect((await account())?.code).toMatchObject([{ files: 1, error: null }])
  })
})

describe("the copy of the code is gone from the Mac", () => {
  /** The files of a core's folder that hold a word of the code. */
  const holding = (home: string): string[] => filesHolding(home, MARK)

  test("once the setting is turned off", async () => {
    const { client, testCore, account } = await reading()
    expect(holding(testCore.home)).not.toEqual([])

    await client.call("settings.update", { changes: { "sources.code": false } })
    await settled(testCore)

    expect(holding(testCore.home)).toEqual([])
    expect((await account())?.code).toEqual([])
  })

  test("once its account is removed, and with it the words of every answer that drew on it", async () => {
    const { client, testCore, accountId, ask, caughtUp: done } = await reading()
    const { answerId } = await ask()

    await client.call("sources.remove", { accountId })
    await done()

    expect(holding(testCore.home)).toEqual([])
    expect((await client.call("answer.get", { answerId })).lines).toEqual([])
  })

  test("once its repository is chosen no more", async () => {
    const { client, testCore, accountId, caughtUp: done } = await reading()

    await client.call("sources.configure", { accountId, containers: [], since: null })
    await done()

    expect(holding(testCore.home)).toEqual([])
  })

  test("where the setting was turned off while no core ran", async () => {
    const { testCore } = await reading({ on: false })
    const code = openCodeStore({ file: testCore.core.paths.codeFile, logger: testCore.platform.logger })
    code.keep({ accountId: "gone", repositoryId: "7001" }, [{ blob: FIRST, text: RETRY_TEXT }])
    code.close()

    // A core settles the copies as it starts, as it does when anything that chooses them changes.
    await testCore.client.call("settings.update", { changes: { "answer.notes": "I lead the billing team." } })
    await settled(testCore)

    expect(holding(testCore.home)).toEqual([])
  })
})
