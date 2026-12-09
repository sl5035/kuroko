import type { ItemRef } from "../contract"
import { StreamGoneError } from "../errors"
import type { StatusMeanings } from "../transport"
import { commentId } from "./names"

/** The three lists of a repository, each read as a stream of its own. */
export const FEEDS = ["issues", "comments", "review_comments"] as const
export type Feed = (typeof FEEDS)[number]

/** Where a stream reads: one list of one repository, which is named by its id. */
export interface Place {
  /** The repository's id as the account's configuration holds it: digits alone. */
  repositoryId: string
  feed: Feed
}

/** The rows a page of a list holds when the account's options name no other size. */
export const PAGE_SIZE = 100
/** A list or a repository asked for by id that is not there: the repository is gone, or the token no longer reaches it. */
export const STREAM_GONE: StatusMeanings = { 301: "stream_gone", 404: "stream_gone", 410: "stream_gone" }
/** What GitHub answers for an item it no longer shows: 410 is its own word for deleted, 301 and 404 only hide the item. */
export const GONE: Readonly<Partial<Record<number, "deleted" | "hidden">>> = { 301: "hidden", 404: "hidden", 410: "deleted" }

// At most 15 digits: a number holds every such id exactly, as the ids in GitHub's replies are read.
const REPOSITORY_ID = /^[1-9]\d{0,14}$/
// Each list under its repository's address, with how its query opens: asked for no state, the issues list leaves out what is closed.
const LISTS: Readonly<Record<Feed, string>> = {
  issues: "issues?state=all&",
  comments: "issues/comments?",
  review_comments: "pulls/comments?"
}
// Where one item of each list is asked for, and the form of the id its stream names it by: what the id opens with, then GitHub's number.
const ITEMS: Readonly<Record<Feed, { path: string; id: RegExp }>> = {
  issues: { path: "issues", id: /^(\d+)#([1-9]\d*)$/ },
  comments: { path: "issues/comments", id: /^(comment):([1-9]\d*)$/ },
  review_comments: { path: "pulls/comments", id: /^(review_comment):([1-9]\d*)$/ }
}

/** Whether a container's id is a repository's: only digits ever reach an address. */
export function isRepositoryId(container: string): boolean {
  return REPOSITORY_ID.test(container)
}

/** The streams of the repositories an account chose, three for each, in the order chosen. */
export function streamsOf(repositories: readonly string[]): string[] {
  return repositories.filter(isRepositoryId).flatMap((id) => FEEDS.map((feed) => `${id}/${feed}`))
}

/** Reads a stream's name back into its place; a name that is none of this connector's is a stream that is not there. */
export function placeOf(stream: string): Place {
  const [repositoryId = "", name, ...more] = stream.split("/")
  const feed = FEEDS.find((known) => known === name)
  if (!isRepositoryId(repositoryId) || feed === undefined || more.length > 0) throw new StreamGoneError()
  return { repositoryId, feed }
}

/** The address of a stream's list, oldest first by the time named, from `since` on when one is given. */
export function listPath({ repositoryId, feed }: Place, sort: "updated" | "created", since: string | null, pageSize = PAGE_SIZE): string {
  const from = since === null ? "" : `&since=${since}`
  return `/repositories/${repositoryId}/${LISTS[feed]}sort=${sort}&direction=asc&per_page=${pageSize}${from}`
}

/** The address of a repository itself. */
export function repositoryPath(repositoryId: string): string {
  return `/repositories/${repositoryId}`
}

/** The address of an issue's or a pull request's timeline, a hundred events a page. */
export function timelinePath(repositoryId: string, number: number): string {
  return `/repositories/${repositoryId}/issues/${number}/timeline?per_page=100`
}

/**
 * The two addresses that try what a token may read of a repository, a row each: the issues list needs the permission
 * Issues, and the comments on diffs need Pull requests.
 */
export function probePaths(repositoryId: string): string[] {
  return [`/repositories/${repositoryId}/issues?state=all&per_page=1`, `/repositories/${repositoryId}/pulls/comments?per_page=1`]
}

/** The address of one item of a stream, or null for an object id that is not of the stream's form or of its repository. */
export function itemPath({ repositoryId, feed }: Place, objectId: string): string | null {
  const [, opening, number] = ITEMS[feed].id.exec(objectId) ?? []
  // An issue's id opens with its repository's: one of another repository is no item of this stream.
  if (number === undefined || (feed === "issues" && opening !== repositoryId)) return null
  return `/repositories/${repositoryId}/${ITEMS[feed].path}/${number}`
}

/** A comment as a listing names it. */
export function commentRef(feed: Exclude<Feed, "issues">, id: number): ItemRef {
  return { objectId: commentId(feed, id), kind: "comment" }
}

/** A time of the form events carry as GitHub takes one, cut to its second. */
export function githubTime(time: string | null): string | null {
  return time === null ? null : `${time.slice(0, 19)}Z`
}
