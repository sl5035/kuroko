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
  meReply,
  NOW,
  pageAt,
  pageReply,
  PEOPLE,
  RELEASE,
  searchAt,
  subpage,
  TOKEN,
  underPage
} from "../connectors/notion/support"
import { ownTestCore } from "../server/support"
import { caughtUp, checked, failedJobs, ownConnection } from "./support"

// The handbook is the chosen page, and the release process lies in it. After the first read, a page of the stream goes to
// Notion's trash, and a poll finds it there.

/** A made-up word of one page's text alone: search finds it only while that page is stored. */
const PLANTED = "brindlewick"
/** When the page went to the trash, which moved its last edit: five minutes before the tests' clock. */
const TRASHED_AT = "2026-10-10T09:55:00.000Z"
const HANDBOOK_PAGE = pageAt(HANDBOOK, "Engineering handbook", AT_TOP)
const HANDBOOK_TEXT = markdownOf(HANDBOOK, ["What the team keeps.", subpage(RELEASE, "Release process")].join("\n\n"))
/** The check, asked before anything is chosen: who the token acts as, the pages at the top, and the first of them alone. */
const CHECK: RecordedExchange[] = [
  get("/v1/users/me", json(200, meReply("person"))),
  searchAt(json(200, listReply([pageReply(HANDBOOK, "Engineering handbook", AT_TOP)]))),
  HANDBOOK_PAGE
]

/** A made-up page as Notion answers for it from the trash. */
function inTrash(id: string, title: string, parent: Record<string, unknown>): Record<string, unknown> {
  return { ...pageReply(id, title, parent), in_trash: true, last_edited_time: TRASHED_AT }
}

/** How many requests a core's HTTP seam has seen. */
function sent({ http }: TestPlatform): number {
  return http.requests.length
}

describe("a core that polls a Notion stream whose pages go to the trash", () => {
  test("erases at that poll what was read under the chosen page once Notion has it in the trash, asking nothing more", async () => {
    const trashed = inTrash(HANDBOOK, "Engineering handbook", AT_TOP)
    const testCore = await ownTestCore({
      clock: new FakeClock(NOW),
      recordings: [
        ...CHECK,
        HANDBOOK_PAGE,
        HANDBOOK_TEXT,
        ...PEOPLE,
        pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
        markdownOf(RELEASE, `Releases leave the branch on Tuesdays, once the ${PLANTED} checks pass.`),
        // The poll: the handbook's own reply shows it in the trash.
        get(`/v1/pages/${HANDBOOK}`, json(200, trashed))
      ]
    })
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "notion" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await checked(client, accountId)
    await client.call("sources.configure", { accountId, containers: [HANDBOOK], since: null })
    await caughtUp(testCore, db)
    const readBefore = sent(platform)

    await client.call("sources.syncNow", { accountId })
    await caughtUp(testCore, db)
    const { hits } = await client.call("search.query", { query: PLANTED })

    expect({
      handbook: readHead(db, { accountId, source: "notion", objectId: `page:${HANDBOOK}` })?.op,
      release: readHead(db, { accountId, source: "notion", objectId: `page:${RELEASE}` })?.op,
      hits: hits.map(({ title }) => title),
      asked: sent(platform) - readBefore
    }).toEqual({ handbook: "tombstone", release: "tombstone", hits: [], asked: 1 })
    expect(failedJobs(testCore)).toEqual([])
  })

  test("erases at that poll every page read under a page the trash shows, so that the daily look holds nothing back", async () => {
    // The release process holds 21 notes: more than 20 pages, and more than a fifth of the stream, gone at once.
    const notes = Array.from({ length: 21 }, (_, place) => `c0de${place.toString(16).padStart(28, "0")}`)
    const testCore = await ownTestCore({
      clock: new FakeClock(NOW),
      recordings: [
        ...CHECK,
        // The first read, in runs paced apart: each run asks for the people again.
        HANDBOOK_PAGE,
        HANDBOOK_TEXT,
        ...PEOPLE,
        ...PEOPLE,
        ...PEOPLE,
        ...PEOPLE,
        pageAt(RELEASE, "Release process", underPage(HANDBOOK)),
        markdownOf(RELEASE, notes.map((note, place) => subpage(note, `Note ${place}`)).join("\n\n")),
        ...notes.flatMap((note, place) => [
          pageAt(note, `Note ${place}`, underPage(RELEASE)),
          markdownOf(note, place === 0 ? `The ${PLANTED} rule holds for every release.` : `Note number ${place}.`)
        ]),
        // The poll: the handbook as it was, nothing new, and the release process in the trash.
        HANDBOOK_PAGE,
        searchAt(json(200, listReply([]))),
        searchAt(json(200, listReply([inTrash(RELEASE, "Release process", underPage(HANDBOOK))])), { trash: true }),
        // The daily look: the handbook no longer shows the release process.
        markdownOf(HANDBOOK, "What the team keeps.")
      ]
    })
    const { client, platform } = testCore
    const db = ownConnection(testCore)
    await client.subscribe(["sources.changed"])
    const { accountId } = await client.call("sources.connect", { source: "notion" })
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await checked(client, accountId)
    await client.call("sources.configure", { accountId, containers: [HANDBOOK], since: null })
    await caughtUp(testCore, db)
    for (let run = 0; run < 4; run++) {
      platform.clock.advance(10_000)
      await caughtUp(testCore, db)
    }
    const lastNote = readHead(db, { accountId, source: "notion", objectId: `page:${notes[20]}` })?.op

    await client.call("sources.syncNow", { accountId })
    await caughtUp(testCore, db)
    const polled = {
      note: readHead(db, { accountId, source: "notion", objectId: `page:${notes[0]}` })?.op,
      hits: (await client.call("search.query", { query: PLANTED })).hits.map(({ title }) => title)
    }
    await client.call("sources.sweepNow", { accountId })
    await caughtUp(testCore, db)
    const { accounts } = await client.call("sources.list", {})

    expect({ lastNote, polled, held: accounts[0]?.streams.map(({ sweepHeld }) => sweepHeld) }).toEqual({
      lastNote: "upsert",
      polled: { note: "tombstone", hits: [] },
      held: [null]
    })
    expect(failedJobs(testCore)).toEqual([])
  })
})
