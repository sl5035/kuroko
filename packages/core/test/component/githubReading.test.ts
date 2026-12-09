import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { entityIdOf } from "../../src/ledger/ids"
import { memorySecrets } from "../../src/platform/secrets"
import {
  FakeClock,
  loadRecordedSource,
  type RecordedResponse,
  type RecordedVersion,
  type StandIn,
  type TestCore
} from "../../src/testing/index"
import { filesHolding } from "../platform/support"
import { ownTestCore } from "../server/support"
import { caughtUp, checked, type Listed, ownConnection, settled, vectorsHeld } from "./support"

const RECORDED = loadRecordedSource("github", "written")
const GITHUB = "https://api.github.com"
const TOKEN = "made-up-token-for-the-written-responses"
// The title of one of the file's issues, which a search finds only while the account is there.
const ISSUE = "Rotate the ledger signing key"
// The file's repository, by the whole name GitHub gives it.
const REPOSITORY = "tallybrook/ledger-service"
/** What GitHub answers a probe of a repository that holds no issue and no review comment: a check reads it as no refusal. */
const NOTHING_LISTED: RecordedResponse = { status: 200, body: "[]" }

/** The response the file holds to a GET of that address. */
function replyOfTheFile(url: string): RecordedResponse {
  const found = RECORDED.exchanges?.find(({ request }) => request.method === "GET" && new URL(request.url).href === url)
  if (found === undefined) throw new Error(`the written file of GitHub answers no GET of ${url}`)
  return found.response
}

/** What the file says of its token: who it acts as, and the ids of the repositories it offers. */
function credentialOfTheFile(): { identity: { ref: string; name: string } | null; containers: string[] } {
  const { credential } = RECORDED
  if (credential === undefined) throw new Error("the written file of GitHub says nothing of its token")
  return credential
}

// The file answers what the suite's one connector asks. A core's first check of an account that has chosen no repository probes the
// first one GitHub lists, which the file does not read, and each run of a stream builds a connector that asks for the repository again.
const BEYOND_THE_FILE: ReadonlyMap<string, RecordedResponse> = new Map([
  [`GET ${GITHUB}/repositories/7002/issues?state=all&per_page=1`, NOTHING_LISTED],
  [`GET ${GITHUB}/repositories/7002/pulls/comments?per_page=1`, NOTHING_LISTED],
  [`GET ${GITHUB}/repositories/7001`, replyOfTheFile(`${GITHUB}/repositories/7001`)]
])

/**
 * A whole core whose account of GitHub has had its token checked and the file's repository read to the end, with no time passing.
 * Each request no unused exchange of the file answers is kept in `beyondTheFile`, whether the stand-in answers it or not.
 */
async function readingGithub() {
  const beyondTheFile: string[] = []
  const standIn: StandIn = ({ method, url }) => {
    beyondTheFile.push(`${method} ${url}`)
    return BEYOND_THE_FILE.get(`${method} ${url}`)
  }
  const testCore = await ownTestCore({
    clock: new FakeClock(Date.parse(RECORDED.at)),
    recordings: RECORDED.exchanges,
    standIn,
    secrets: memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" })
  })
  const { client } = testCore
  await client.subscribe(["sources.changed"])
  const { accountId } = await client.call("sources.connect", { source: "github", options: RECORDED.config.options })
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  const listedAfterCheck = await checked(client, accountId)
  await client.call("sources.configure", { accountId, containers: RECORDED.config.containers, since: RECORDED.config.since })
  const db = ownConnection(testCore)
  await caughtUp(testCore, db)
  return { testCore, client, platform: testCore.platform, db, accountId, listedAfterCheck, beyondTheFile }
}

/** The account of that id as the core lists it now. */
async function listed({ client }: TestCore, accountId: string): Promise<Listed | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

/** The titles of what the core finds when asked about the issue. */
async function foundOfTheIssue({ client }: TestCore): Promise<string[]> {
  return (await client.call("search.query", { query: ISSUE })).hits.map(({ title }) => title)
}

/** Moves the clock a second at a time, giving the background work its turns, until the core says that no job waits or runs. */
async function jobsDone(testCore: TestCore): Promise<MethodResult<"health">> {
  for (let seconds = 0; seconds < 60; seconds++) {
    const health = await testCore.client.call("health", {})
    if (health.jobs.pending === 0 && health.jobs.running === 0) return health
    testCore.platform.clock.advance(1_000)
    await settled(testCore)
  }
  throw new Error("the core still had jobs a minute on")
}

/** A version as one text, so that lists of versions compare in one order. */
function named({ source, objectId, sourceVersion }: RecordedVersion): string {
  return `${source} ${objectId} ${sourceVersion}`
}

describe("a core that reads an account of GitHub from the responses written from GitHub's reference", () => {
  test("says who the token acts as, and offers the repositories the file says it reads", async () => {
    const { listedAfterCheck } = await readingGithub()
    const { identity, containers } = credentialOfTheFile()

    expect(listedAfterCheck.check).toMatchObject({ error: null, answer: { problem: null, missing: [] } })
    expect(listedAfterCheck.identity).toEqual(identity)
    // GitHub lists repositories by name and the file by id, so both are sorted before they are compared, as the suite compares them.
    expect(listedAfterCheck.check?.answer?.containers.map(({ id }) => id).sort()).toEqual([...containers].sort())
  })

  test("sends every request to GitHub's own address with the account's token, and asks beyond the file only what a core adds", async () => {
    const { platform, beyondTheFile } = await readingGithub()

    const sent = platform.http.requests.map(({ method, url, headers }) => [method, new URL(url).origin, headers.authorization])

    expect(sent.length).toBeGreaterThan(0)
    expect(sent).toEqual(sent.map(() => ["GET", GITHUB, `Bearer ${TOKEN}`]))
    // A request to any other host is refused before it is kept among the requests, and the refusal is logged.
    expect(platform.logger.records.filter(({ event }) => event === "refused")).toEqual([])
    expect(beyondTheFile).toEqual([
      `GET ${GITHUB}/repositories/7002/issues?state=all&per_page=1`,
      `GET ${GITHUB}/repositories/7002/pulls/comments?per_page=1`,
      `GET ${GITHUB}/repositories/7001`,
      `GET ${GITHUB}/repositories/7001`
    ])
  })

  test("reads the repository's issues, comments and review comments through, and stores the versions the file holds", async () => {
    const { testCore, db, accountId } = await readingGithub()

    const account = await listed(testCore, accountId)
    const stored = db.all<RecordedVersion>(
      "SELECT source, object_id AS objectId, source_version AS sourceVersion FROM source_event WHERE account_id = ?",
      accountId
    )

    expect(account?.streams.map(({ stream, lastOkAt, lastError }) => ({ stream, lastOkAt, lastError }))).toEqual(
      ["7001/issues", "7001/comments", "7001/review_comments"].map((stream) => ({ stream, lastOkAt: RECORDED.at, lastError: null }))
    )
    expect(account).toMatchObject({ status: "connected", configured: true, events: RECORDED.holds.length, failures: 0 })
    expect(stored.map(named).sort()).toEqual(RECORDED.holds.map(named).sort())
  })

  test("finds the repository by its whole name and by its own, an issue by its number, and nothing by a number no item has", async () => {
    const { client, accountId } = await readingGithub()
    const subjectOf = (objectId: string): string => entityIdOf({ accountId, source: "github", objectId })
    const repository = { id: subjectOf(`repository:${REPOSITORY}`), type: "repository", label: REPOSITORY, source: "github" }

    const byWholeName = await client.call("facts.get", { key: REPOSITORY })
    const byOwnName = await client.call("facts.get", { key: "ledger-service" })
    // The file holds the repository's numbers 1 to 6, of which 5 is an issue.
    const byNumber = await client.call("facts.get", { key: "#5" })
    const byNoNumber = await client.call("facts.get", { key: "#7" })

    expect([byWholeName.subject, byOwnName.subject]).toEqual([repository, repository])
    expect(byNumber.subject).toEqual({ id: subjectOf("7001#5"), type: "issue", label: "#5", source: "github" })
    expect(byNoNumber).toEqual({ subject: null, facts: [] })
  })

  test("removes the account from the listing, the search and the core's keys at once, and its vectors in the background", async () => {
    const { testCore, client, platform, accountId } = await readingGithub()
    const before = await client.call("health", {})
    const heldBefore = vectorsHeld(testCore)
    const chunks = (await listed(testCore, accountId))?.chunks
    const foundBefore = await foundOfTheIssue(testCore)

    await client.call("sources.remove", { accountId })
    const keysAtOnce = platform.secrets.names()
    const listedAtOnce = await listed(testCore, accountId)
    const foundAtOnce = await foundOfTheIssue(testCore)
    const done = await jobsDone(testCore)

    expect(foundBefore.some((title) => title.includes(ISSUE))).toBe(true)
    expect(before.vectors).toEqual({ embedded: chunks, waiting: 0 })
    expect(heldBefore).toEqual([chunks, chunks])
    expect([keysAtOnce, listedAtOnce, foundAtOnce]).toEqual([["openai.apiKey"], undefined, []])
    expect(done.jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    expect(done.vectors).toEqual({ embedded: 0, waiting: 0 })
    expect(vectorsHeld(testCore)).toEqual([0, 0])
    expect(await foundOfTheIssue(testCore)).toEqual([])
    expect(filesHolding(testCore.home, TOKEN)).toEqual([])
    platform.logger.assertNoContent([...(RECORDED.planted ?? []), ISSUE, "mokafor", TOKEN])
  })
})
