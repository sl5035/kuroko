import type { MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { entityIdOf } from "../../src/ledger/ids"
import { memorySecrets } from "../../src/platform/secrets"
import { answerLinear, FakeClock, LINEAR_WORKSPACE, type StandIn, type TestCore } from "../../src/testing/index"
import { filesHolding } from "../platform/support"
import { ownTestCore } from "../server/support"
import { caughtUp, checked, type Listed, ownConnection, settled, vectorsHeld } from "./support"

// An address on this Mac, the only kind the setting takes in place of a source's own: nothing listens there, the double answers.
const STAND_IN = "http://127.0.0.1:7777"
const KEY = "made-up-key-for-the-linear-stand-in"
// The moment the stand-in says it answers at, after everything in the made-up workspace happened: an earlier clock misses some of it.
const NOW = Date.parse("2026-10-10T10:00:00.000Z")
// What a model needs in one excerpt to say who has the card form retry, since when, and who had it before.
const CARD_FORM_WORDS = ["Retry the card form once", "Bram Osei", "Ada Lindqvist", "2026-10-06"]

// Linear's GraphQL address, answered from the workspace as a sync finds it: a moment switched inside a read fails its stream for good.
const answeringLinear: StandIn = ({ url, body }) => (new URL(url).pathname === "/graphql" ? answerLinear(body, "before") : undefined)

/** A team of the made-up workspace, by its key. */
function team(key: string) {
  const found = LINEAR_WORKSPACE.teams.find((candidate) => candidate.key === key)
  if (found === undefined) throw new Error(`the made-up workspace has no team ${key}`)
  return found
}

const ENG = team("ENG")
const OPS = team("OPS")

/** An issue of the made-up workspace as Linear describes it, by the key a sync finds it under. */
function issueKeyed(key: string) {
  const found = LINEAR_WORKSPACE.issues.find(({ node }) => node.identifier === key)
  if (found === undefined) throw new Error(`the made-up workspace has no issue ${key}`)
  return found.node
}

/** A project of the made-up workspace as Linear describes it, by its name. */
function projectNamed(name: string) {
  const found = LINEAR_WORKSPACE.projects.find(({ node }) => node.name === name)
  if (found === undefined) throw new Error(`the made-up workspace has no project ${name}`)
  return found.node
}

// The issue that came from the other team, which Linear lists with the key it had there, and a project of the team the account reads.
const RECEIPT = issueKeyed("ENG-3")
const CHECKOUT = projectNamed("Checkout rewrite")

/**
 * A whole core whose account of Linear has had its key checked and Engineering read to the end, with no time passing: every
 * chunk the read stored is cut and embedded by the scripted provider of the key the core holds.
 */
async function readingLinear() {
  const testCore = await ownTestCore({
    clock: new FakeClock(NOW),
    standIn: answeringLinear,
    secrets: memorySecrets({ "openai.apiKey": "made-up-openai-key-0123456789" })
  })
  const { client } = testCore
  await client.subscribe(["sources.changed"])
  await client.call("settings.set", { changes: { "sources.endpoints": { linear: STAND_IN } } })
  const { accountId } = await client.call("sources.connect", { source: "linear" })
  await client.call("sources.setSecret", { accountId, slot: "apiKey", value: KEY })
  const listedAfterCheck = await checked(client, accountId)
  await client.call("sources.configure", { accountId, containers: [ENG.id], since: null })
  const db = ownConnection(testCore)
  await caughtUp(testCore, db)
  return { testCore, client, platform: testCore.platform, db, accountId, listedAfterCheck }
}

/** The account of that id as the core lists it now. */
async function listed({ client }: TestCore, accountId: string): Promise<Listed | undefined> {
  return (await client.call("sources.list", {})).accounts.find((account) => account.accountId === accountId)
}

/** The texts of the chunks the core finds when asked about the card form, as each opens. */
async function foundOfTheCardForm({ client }: TestCore): Promise<string[]> {
  const { hits } = await client.call("search.query", { query: "card form" })
  return Promise.all(hits.map(async ({ chunkId }) => (await client.call("search.open", { chunkId })).text))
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

/** What a promise rejects with, or undefined when it resolves. */
function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("a core that reads an account of Linear from the made-up workspace, at the address its settings give Linear", () => {
  test("sends every request there, each with the account's key, and none to Linear's own address", async () => {
    const { platform } = await readingLinear()

    const sent = platform.http.requests.map(({ method, url, headers }) => [method, url, headers.authorization])

    expect(sent.length).toBeGreaterThan(0)
    expect(sent).toEqual(sent.map(() => ["POST", `${STAND_IN}/graphql`, KEY]))
    // A request to any other host is refused before it is kept among the requests, and the refusal is logged.
    expect(platform.logger.records.filter(({ event }) => event === "refused")).toEqual([])
  })

  test("says who the key acts as, and offers both teams, the private one as private", async () => {
    const { listedAfterCheck } = await readingLinear()

    expect(listedAfterCheck.identity).toEqual({ ref: `linear:user:${LINEAR_WORKSPACE.viewer.id}`, name: "Ada Lindqvist" })
    expect(listedAfterCheck.check?.answer?.containers).toEqual([
      { id: ENG.id, name: "Engineering (ENG)", visibility: "public" },
      { id: OPS.id, name: "Operations at wren-lattice (OPS)", visibility: "private" }
    ])
  })

  test("reads the people and the team's issues, comments and projects through, and lists the events and chunks it stored", async () => {
    const { testCore, db, accountId } = await readingLinear()

    const account = await listed(testCore, accountId)
    const stored = db.get<{ events: number; chunks: number }>(
      `SELECT (SELECT count(*) FROM source_event WHERE account_id = ?) AS events,
         (SELECT count(*) FROM chunk WHERE account_id = ?) AS chunks`,
      accountId,
      accountId
    )
    const kinds = db.all<{ kind: string }>("SELECT DISTINCT kind FROM source_event WHERE account_id = ? ORDER BY kind", accountId)

    expect(account?.streams.map(({ stream, lastOkAt, lastError }) => ({ stream, lastOkAt, lastError }))).toEqual(
      ["people", `issues:${ENG.id}`, `comments:${ENG.id}`, `projects:${ENG.id}`].map((stream) => ({
        stream,
        lastOkAt: new Date(NOW).toISOString(),
        lastError: null
      }))
    )
    expect(account).toMatchObject({ status: "connected", configured: true, failures: 0 })
    expect({ events: account?.events, chunks: account?.chunks }).toEqual(stored)
    expect(stored?.events).toBeGreaterThan(0)
    expect(stored?.chunks).toBeGreaterThan(0)
    // Each stream stored its own kind of item: comments, the projects as documents, issues, and the people as persons.
    expect(kinds.map(({ kind }) => kind)).toEqual(["comment", "document", "issue", "person"])
  })

  test("finds, when asked about the card form, a chunk that holds the issue's title, who has it, who had it and since when", async () => {
    const { testCore } = await readingLinear()

    const found = await foundOfTheCardForm(testCore)

    expect(found.some((text) => CARD_FORM_WORDS.every((word) => text.includes(word)))).toBe(true)
  })

  test("finds the issue that came from the other team by its key and by the key it had there, a project of the team by its name, and nothing by a key no issue has", async () => {
    const { client, accountId } = await readingLinear()
    const subjectOf = (objectId: string): string => entityIdOf({ accountId, source: "linear", objectId })

    const byKey = await client.call("facts.get", { key: "ENG-3" })
    const byEarlierKey = await client.call("facts.get", { key: "OPS-14" })
    const byName = await client.call("facts.get", { key: "Checkout rewrite" })
    const byNoKey = await client.call("facts.get", { key: "ENG-9" })

    expect(byKey.subject).toEqual({ id: subjectOf(`issue:${RECEIPT.id}`), type: "issue", label: "ENG-3", source: "linear" })
    // One subject, called by the key it has now.
    expect(byEarlierKey).toEqual(byKey)
    expect(byName.subject).toEqual({
      id: subjectOf(`project:${CHECKOUT.id}`),
      type: "project",
      label: "Checkout rewrite",
      source: "linear"
    })
    expect(byNoKey).toEqual({ subject: null, facts: [] })
  })

  test("asks Linear nothing while the account is paused, and refuses to read it now", async () => {
    const { testCore, client, platform, db, accountId } = await readingLinear()

    await client.call("sources.pause", { accountId })
    const refusal = await failureOf(client.call("sources.syncNow", { accountId }))
    const sentBefore = platform.http.requests.length
    // Each stream of an account that is read is polled every 120,000 ms: five minutes would have asked for each twice.
    for (let minutes = 0; minutes < 5; minutes++) {
      platform.clock.advance(60_000)
      await caughtUp(testCore, db)
    }

    expect(await listed(testCore, accountId)).toMatchObject({ status: "paused" })
    expect(refusal).toMatchObject({ code: "conflict", message: "the account is paused: resume it first" })
    expect(platform.http.requests).toHaveLength(sentBefore)
  })

  test("removes the account from the listing, the search and the core's keys at once, and its vectors in the background", async () => {
    const { testCore, client, platform, accountId } = await readingLinear()
    const before = await client.call("health", {})
    const heldBefore = vectorsHeld(testCore)
    const chunks = (await listed(testCore, accountId))?.chunks

    await client.call("sources.remove", { accountId })
    const keysAtOnce = platform.secrets.names()
    const listedAtOnce = await listed(testCore, accountId)
    const foundAtOnce = await foundOfTheCardForm(testCore)
    const done = await jobsDone(testCore)

    expect(before.vectors).toEqual({ embedded: chunks, waiting: 0 })
    expect(heldBefore).toEqual([chunks, chunks])
    expect([keysAtOnce, listedAtOnce, foundAtOnce]).toEqual([["openai.apiKey"], undefined, []])
    expect(done.jobs).toEqual({ pending: 0, running: 0, failed: 0 })
    expect(done.vectors).toEqual({ embedded: 0, waiting: 0 })
    expect(vectorsHeld(testCore)).toEqual([0, 0])
    expect(await foundOfTheCardForm(testCore)).toEqual([])
    expect(filesHolding(testCore.home, KEY)).toEqual([])
    platform.logger.assertNoContent(["wren-lattice", "card form", "Lindqvist", "Bram Osei", KEY])
  })
})
