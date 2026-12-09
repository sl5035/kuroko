import { personRef } from "../contract"
import type { GithubUser } from "./schemas"

/** The `source` of every event this connector yields. */
export const SOURCE = "github"

/** A time of GitHub's, which has whole seconds, in the form every event's time has. */
export function eventTime(time: string): string {
  return `${time.slice(0, 19)}.000Z`
}

/** Whether GitHub marks the account as a bot. */
export function isBot(user: GithubUser | null | undefined): boolean {
  return user?.type === "Bot"
}

/** The id every event names a person by; null for an account GitHub no longer shows. */
export function refOf(user: GithubUser | null | undefined): string | null {
  return user === null || user === undefined ? null : personRef(SOURCE, String(user.id))
}

/**
 * The object id of an issue or a pull request, with no word of which: the two share one series of numbers, and an issue that
 * GitHub turns into a pull request keeps its number and so stays one object. The repository's id survives a rename.
 */
export function itemId(repositoryId: string, number: number): string {
  return `${repositoryId}#${number}`
}

/** A comment's object id: the two lists number their comments apart, so each has a prefix of its own. */
export function commentId(feed: "comments" | "review_comments", id: number): string {
  return `${feed === "comments" ? "comment" : "review_comment"}:${id}`
}
