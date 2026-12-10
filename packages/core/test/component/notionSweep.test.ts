import { describe, expect, test } from "vitest"
import { readHead } from "../../src/store/index"
import { FakeClock, type RecordedExchange, type TestPlatform } from "../../src/testing/index"
import {
  AT_TOP,
  get,
  HANDBOOK,
  json,
  listReply,
  markdownOf,
  markdownPath,
  MAYA,
  meReply,
  NOW,
  pageAt,
  pageReply,
  PEOPLE,
  PRIYA,
  RELEASE,
  searchAt,
  subpage,
  TOKEN,
  underPage
} from "../connectors/notion/support"
import { ownTestCore } from "../server/support"
import { caughtUp, checked, failedJobs, ownConnection } from "./support"

// The handbook is the chosen page, and the release process lies in it. A sweep lists the handbook from its Markdown, which
// has lost the release process's tag, while Notion still answers for the page by its id.

/** A made-up word of the release process's text alone: search finds it only while the page is stored. */
const PLANTED = "brindlewick"
const HANDBOOK_PAGE = pageAt(HANDBOOK, "Engineering handbook", AT_TOP)
const RELEASE_PAGE = pageAt(RELEASE, "Release process", underPage(HANDBOOK))
const RELEASE_TEXT = markdownOf(RELEASE, `Releases leave the branch on Tuesdays, once the ${PLANTED} checks pass.`)

/** Each reply the core is played, in the order its jobs ask: a request two jobs make is answered twice. */
const REPLIES: RecordedExchange[] = [
  // The check, asked before anything is chosen: who the token acts as, the pages at the top, and the first of them alone.
  get("/v1/users/me", json(200, meReply("person"))),
  searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)]))),
  HANDBOOK_PAGE,
  // The first read: the handbook, whose Markdown shows the release process, the two people it names, and the release process.
  HANDBOOK_PAGE,
  markdownOf(HANDBOOK, ["What the team keeps.", subpage(RELEASE, "Release process")].join("\n\n")),
  ...PEOPLE,
  RELEASE_PAGE,
  RELEASE_TEXT,
  // The sweep's listing: the handbook's Markdown no longer shows the release process.
  markdownOf(HANDBOOK, "What the team keeps."),
  // The re-read by id of the page the listing left out, the chosen page it lies in, and the people its version names.
  RELEASE_PAGE,
  HANDBOOK_PAGE,
  RELEASE_TEXT,
  ...PEOPLE
]

/** The requests a core's HTTP seam saw from the one at `from` on, each by its path and what follows it. */
function askedFrom({ http }: TestPlatform, from: number): string[] {
  return http.requests.slice(from).map(({ url }) => {
    const { pathname, search } = new URL(url)
    return `${pathname}${search}`
  })
}

describe("a core that sweeps a Notion stream", () => {
  test("keeps a page that a sweep's listing left out once Notion answers that it is still there", async () => {
    const testCore = await ownTestCore({ clock: new FakeClock(NOW), recordings: REPLIES })
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "notion" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await checked(client, accountId)
    await client.call("sources.configure", { accountId, containers: [HANDBOOK], since: null })
    await caughtUp(testCore, db)
    const readBefore = platform.http.requests.length

    await client.call("sources.sweepNow", { accountId })
    await caughtUp(testCore, db)
    const { hits } = await client.call("search.query", { query: PLANTED })

    expect(readHead(db, { accountId, source: "notion", objectId: `page:${RELEASE}` })).toMatchObject({
      op: "upsert",
      sourceVersion: "2026-10-10T09:00:00.000Z"
    })
    expect(hits.map(({ title }) => title)).toEqual(["Release process"])
    // The listing reads the handbook's Markdown alone; the re-read asks for the page it left out, once, and for the chosen page
    // it lies in, and reads it again.
    expect(askedFrom(platform, readBefore)).toEqual([
      markdownPath(HANDBOOK),
      `/v1/pages/${RELEASE}`,
      `/v1/pages/${HANDBOOK}`,
      markdownPath(RELEASE),
      `/v1/users/${MAYA}`,
      `/v1/users/${PRIYA}`
    ])
    expect(failedJobs(testCore)).toEqual([])
  })
})
