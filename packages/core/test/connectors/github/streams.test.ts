import { describe, expect, test } from "vitest"
import { StreamGoneError } from "../../../src/connectors/errors"
import { commentId, itemId } from "../../../src/connectors/github/names"
import { GITHUB_TIME } from "../../../src/connectors/github/schemas"
import {
  commentRef,
  FEEDS,
  githubTime,
  GONE,
  isRepositoryId,
  itemPath,
  listPath,
  PAGE_SIZE,
  placeOf,
  probePaths,
  repositoryPath,
  STREAM_GONE,
  streamsOf,
  timelinePath,
  type Place
} from "../../../src/connectors/github/streams"
import { replyError, type Reply } from "../../../src/connectors/transport"

const ISSUES: Place = { repositoryId: "7001", feed: "issues" }
const COMMENTS: Place = { repositoryId: "7001", feed: "comments" }
const REVIEW_COMMENTS: Place = { repositoryId: "7001", feed: "review_comments" }
const PLACES = [ISSUES, COMMENTS, REVIEW_COMMENTS]

// The greatest id a repository may have, which has fifteen digits, and the number after it.
const FIFTEEN_DIGITS = "999999999999999"
const SIXTEEN_DIGITS = "1000000000000000"

/** A reply of that status that says nothing else. */
function replyOf(status: number): Reply {
  return { status, headers: new Headers(), body: "", limited: null }
}

/** Whether a name is refused as a stream that is not there. */
function isNoStream(name: string): boolean {
  try {
    placeOf(name)
    return false
  } catch (err) {
    return err instanceof StreamGoneError
  }
}

describe("the streams of a GitHub repository", () => {
  test("names three streams a repository, in the order chosen, and none for a container that is no id", () => {
    const others = [
      "tallybrook/ledger-service",
      "",
      "0",
      "07",
      "-7001",
      "+7001",
      "7001 ",
      " 7001",
      "7001\n",
      "70.01",
      "7e3",
      "0x1b59",
      "７００１",
      "7001/issues",
      "7001?state=all",
      "7001#1",
      "../7001",
      SIXTEEN_DIGITS
    ]

    expect(FEEDS).toEqual(["issues", "comments", "review_comments"])
    expect(streamsOf(["7001"])).toEqual(["7001/issues", "7001/comments", "7001/review_comments"])
    expect(streamsOf(["7002", "7001"])).toEqual([
      "7002/issues",
      "7002/comments",
      "7002/review_comments",
      "7001/issues",
      "7001/comments",
      "7001/review_comments"
    ])
    expect(streamsOf([])).toEqual([])
    // Only digits ever reach an address: whatever else a configuration holds for a repository gives no stream.
    expect(others.filter(isRepositoryId)).toEqual([])
    expect(streamsOf(others)).toEqual([])
    expect(streamsOf(["tallybrook/ledger-service", "7001", "07", "9"])).toEqual([
      "7001/issues",
      "7001/comments",
      "7001/review_comments",
      "9/issues",
      "9/comments",
      "9/review_comments"
    ])
    expect(["1", "7001", FIFTEEN_DIGITS].filter(isRepositoryId)).toEqual(["1", "7001", FIFTEEN_DIGITS])
    expect(streamsOf([FIFTEEN_DIGITS])).toEqual([
      `${FIFTEEN_DIGITS}/issues`,
      `${FIFTEEN_DIGITS}/comments`,
      `${FIFTEEN_DIGITS}/review_comments`
    ])
    // GitHub's replies give an id as a number: one holds every id of fifteen digits exactly, and not every one of sixteen.
    expect([FIFTEEN_DIGITS, "9999999999999999"].map((id) => String(Number(id)) === id)).toEqual([true, false])
  })

  test("reads a stream's name back, and takes any other name as a stream that is not there", () => {
    const others = [
      "7001/commits",
      "7001/pulls",
      "7001/issue",
      "7001/Issues",
      "7001/review-comments",
      "7001/issues/comments",
      "7001/issues/",
      "7001//issues",
      "7001/",
      "7001",
      "7001issues",
      "/issues",
      "issues",
      "",
      "tallybrook/ledger-service/issues",
      "0/issues",
      "07/issues",
      " 7001/issues",
      "7001/issues ",
      "7001/issues\n",
      "7001/comments?page=2",
      `${SIXTEEN_DIGITS}/issues`
    ]

    expect(streamsOf(["7001", FIFTEEN_DIGITS]).map((stream) => placeOf(stream))).toEqual([
      ISSUES,
      COMMENTS,
      REVIEW_COMMENTS,
      { repositoryId: FIFTEEN_DIGITS, feed: "issues" },
      { repositoryId: FIFTEEN_DIGITS, feed: "comments" },
      { repositoryId: FIFTEEN_DIGITS, feed: "review_comments" }
    ])
    // The id comes back as the text it was, which is what an address and an object's id are built from.
    expect(placeOf("7001/issues").repositoryId).toBe("7001")
    // Each ends as the error a read ends as when its stream is gone: to this connector, a name it never gave is such a stream.
    expect(others.filter((name) => !isNoStream(name))).toEqual([])
  })

  test("builds each list's address, by either order, with and without a since, a hundred rows a page or the size it is handed", () => {
    const since = "2026-10-10T09:02:30Z"

    expect(PAGE_SIZE).toBe(100)
    expect(PLACES.map((place) => listPath(place, "updated", null))).toEqual([
      "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100",
      "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100",
      "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=100"
    ])
    expect(PLACES.map((place) => listPath(place, "created", null))).toEqual([
      "/repositories/7001/issues?state=all&sort=created&direction=asc&per_page=100",
      "/repositories/7001/issues/comments?sort=created&direction=asc&per_page=100",
      "/repositories/7001/pulls/comments?sort=created&direction=asc&per_page=100"
    ])
    // The time stands last and as GitHub wrote it, its colons too: a recorded request is found by its address as a text.
    expect(PLACES.map((place) => listPath(place, "updated", since))).toEqual([
      "/repositories/7001/issues?state=all&sort=updated&direction=asc&per_page=100&since=2026-10-10T09:02:30Z",
      "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=100&since=2026-10-10T09:02:30Z",
      "/repositories/7001/pulls/comments?sort=updated&direction=asc&per_page=100&since=2026-10-10T09:02:30Z"
    ])
    expect(listPath(ISSUES, "created", since)).toBe(
      "/repositories/7001/issues?state=all&sort=created&direction=asc&per_page=100&since=2026-10-10T09:02:30Z"
    )
    expect(PLACES.map((place) => listPath(place, "created", null, 3))).toEqual([
      "/repositories/7001/issues?state=all&sort=created&direction=asc&per_page=3",
      "/repositories/7001/issues/comments?sort=created&direction=asc&per_page=3",
      "/repositories/7001/pulls/comments?sort=created&direction=asc&per_page=3"
    ])
    expect(listPath(COMMENTS, "updated", since, 1)).toBe(
      "/repositories/7001/issues/comments?sort=updated&direction=asc&per_page=1&since=2026-10-10T09:02:30Z"
    )
  })

  test("builds an item's address from its id, and none from an id of another stream's form or of another repository", () => {
    const wide: Place = { repositoryId: FIFTEEN_DIGITS, feed: "issues" }
    const noIssue = [
      "comment:9001",
      "review_comment:9101",
      "7002#12",
      "700#12",
      "17001#12",
      "70010#12",
      "07001#12",
      "7001:12",
      "7001#0",
      "7001#012",
      "7001#",
      "#12",
      "7001",
      "12",
      "7001#-12",
      "7001#1.5",
      "7001#1e3",
      "7001#12 ",
      " 7001#12",
      "7001#12\n",
      "7001#12/timeline",
      "7001#１２",
      ""
    ]
    const noComment = [
      "review_comment:9001",
      "7001#12",
      "comment:0",
      "comment:09001",
      "comment:",
      "comment:9001/reactions",
      "comment:-9001",
      "comments:9001",
      "Comment:9001",
      "9001",
      " comment:9001",
      "comment:9001\n",
      ""
    ]
    const noReviewComment = [
      "comment:9101",
      "7001#12",
      "review_comment:0",
      "review_comment:09101",
      "review_comment:",
      "review_comment:9101/reactions",
      "review_comments:9101",
      "9101",
      " review_comment:9101",
      "review_comment:9101\n",
      ""
    ]

    expect(itemPath(ISSUES, "7001#12")).toBe("/repositories/7001/issues/12")
    expect(itemPath(COMMENTS, "comment:9001")).toBe("/repositories/7001/issues/comments/9001")
    expect(itemPath(REVIEW_COMMENTS, "review_comment:9101")).toBe("/repositories/7001/pulls/comments/9101")
    // Each id is read as the connector's own names write it, also one as long as a reply's number can be.
    expect(itemPath(ISSUES, itemId("7001", 3))).toBe("/repositories/7001/issues/3")
    expect(itemPath(COMMENTS, commentId("comments", 9004))).toBe("/repositories/7001/issues/comments/9004")
    expect(itemPath(REVIEW_COMMENTS, commentId("review_comments", 9102))).toBe("/repositories/7001/pulls/comments/9102")
    expect(itemPath(wide, itemId(FIFTEEN_DIGITS, Number.MAX_SAFE_INTEGER))).toBe("/repositories/999999999999999/issues/9007199254740991")
    // None of these has an address: a number that is none, a comment of another list, an issue of another repository.
    expect(noIssue.filter((id) => itemPath(ISSUES, id) !== null)).toEqual([])
    expect(noComment.filter((id) => itemPath(COMMENTS, id) !== null)).toEqual([])
    expect(noReviewComment.filter((id) => itemPath(REVIEW_COMMENTS, id) !== null)).toEqual([])
    // A comment's id names no repository, so each stream of comments asks its own for it.
    expect(itemPath({ repositoryId: "7002", feed: "comments" }, "comment:9001")).toBe("/repositories/7002/issues/comments/9001")
  })

  test("names a comment of either list as a listing names it", () => {
    expect(commentRef("comments", 9001)).toStrictEqual({ objectId: "comment:9001", kind: "comment" })
    expect(commentRef("review_comments", 9101)).toStrictEqual({ objectId: "review_comment:9101", kind: "comment" })
    // What a listing names is what its stream is asked for by id.
    expect(itemPath(COMMENTS, commentRef("comments", 9001).objectId)).toBe("/repositories/7001/issues/comments/9001")
    expect(itemPath(REVIEW_COMMENTS, commentRef("review_comments", 9101).objectId)).toBe("/repositories/7001/pulls/comments/9101")
  })

  test("builds the repository's, the timeline's and the probes' addresses", () => {
    expect(repositoryPath("7001")).toBe("/repositories/7001")
    // A timeline is asked a hundred events a page, whatever size the lists are asked by.
    expect(timelinePath("7001", 3)).toBe("/repositories/7001/issues/3/timeline?per_page=100")
    // One row of the issues list and one of the comments on a diff: each is behind a permission of its own.
    expect(probePaths("7001")).toEqual(["/repositories/7001/issues?state=all&per_page=1", "/repositories/7001/pulls/comments?per_page=1"])
  })

  test("addresses everything by the repository's id, as the text it is", () => {
    const places: Place[] = FEEDS.map((feed) => ({ repositoryId: FIFTEEN_DIGITS, feed }))
    const addresses = [
      ...places.map((place) => listPath(place, "updated", "2026-10-10T09:02:30Z")),
      ...places.map((place) => listPath(place, "created", null, 3)),
      itemPath({ repositoryId: FIFTEEN_DIGITS, feed: "issues" }, `${FIFTEEN_DIGITS}#12`),
      itemPath({ repositoryId: FIFTEEN_DIGITS, feed: "comments" }, "comment:9001"),
      itemPath({ repositoryId: FIFTEEN_DIGITS, feed: "review_comments" }, "review_comment:9101"),
      timelinePath(FIFTEEN_DIGITS, 12),
      ...probePaths(FIFTEEN_DIGITS)
    ]

    // An id survives a rename and a transfer, where an owner and a name do not.
    expect(addresses.filter((address) => address?.startsWith("/repositories/999999999999999/") !== true)).toEqual([])
    expect(addresses).toHaveLength(12)
    expect(repositoryPath(FIFTEEN_DIGITS)).toBe("/repositories/999999999999999")
  })

  test("says which statuses hide an item and which one deletes it", () => {
    const others = [200, 204, 302, 304, 400, 401, 403, 409, 422, 451, 500, 503]

    // 410 is GitHub's own word for deleted. A 301 is a transfer and a 404 says nothing of why: neither erases anything.
    expect([301, 404, 410].map((status) => GONE[status])).toEqual(["hidden", "hidden", "deleted"])
    expect(others.filter((status) => GONE[status] !== undefined)).toEqual([])
    expect(GONE).toStrictEqual({ 301: "hidden", 404: "hidden", 410: "deleted" })
  })

  test("takes a list or a repository that answers 301, 404 or 410 as a stream that is gone, and reads every other status as it is", () => {
    const others = [200, 304, 400, 401, 403, 422, 429, 451, 500]
    const meant = (status: number): string | undefined => replyError(replyOf(status), STREAM_GONE)?.code

    expect([301, 404, 410].map(meant)).toEqual(["stream_gone", "stream_gone", "stream_gone"])
    expect(others.map(meant)).toEqual(others.map((status) => replyError(replyOf(status))?.code))
    expect(STREAM_GONE).toStrictEqual({ 301: "stream_gone", 404: "stream_gone", 410: "stream_gone" })
  })

  test("cuts a time to GitHub's second", () => {
    const times = ["2026-01-01T00:00:00.123Z", "2026-10-10T09:02:30.000Z", "2026-12-31T23:59:59.999Z"]

    expect(githubTime("2026-01-01T00:00:00.123Z")).toBe("2026-01-01T00:00:00Z")
    // The second is cut and never rounded: GitHub takes the second it is given in, so nothing that changed in it is passed over.
    expect(times.map((time) => githubTime(time))).toEqual(["2026-01-01T00:00:00Z", "2026-10-10T09:02:30Z", "2026-12-31T23:59:59Z"])
    expect(times.filter((time) => !GITHUB_TIME.test(githubTime(time) ?? ""))).toEqual([])
    // An account that reads everything names no time, and none is made up for it.
    expect(githubTime(null)).toBeNull()
  })
})
