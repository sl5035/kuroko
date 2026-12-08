import { USER_ID, type SlackMessage } from "./schemas"

/** Why a message is left out: a bot or Slackbot posted it, no person did, or it is a person's of a subtype that is not read. */
export type LeftReason = "bot" | "system" | "subtype"

/** What a read does with a message: keeps it, leaves it out for a reason, or takes it for the placeholder of a deleted first message. */
export type MessageKind = { kind: "kept" } | { kind: "left"; reason: LeftReason } | { kind: "deletedParent" }

/** The names a read found for the ids a message's text holds, each found before the text is made. */
export interface Names {
  /** A person's name, written after `@`; null where the read found none. Asked only of an author and of an id `mentionedUsers` gives. */
  user(id: string): string | null
  /** A channel's name, written after `#`; null where the read knows none. */
  conversation(id: string): string | null
}

/** Slackbot's id, the same in every workspace: Slack does not mark Slackbot as a bot. */
export const SLACKBOT = "USLACKBOT"
// The subtypes that hold a person's words: a `/me` message, a file shared with a comment, a reply also sent to the channel.
const KEPT_SUBTYPES: readonly string[] = ["me_message", "file_share", "thread_broadcast"]
// Slack escapes every `<` a person types, so each `<…>` of a text is one of its tokens.
const TOKEN = /<(.*?)>/

interface Token {
  /** What the token stands for: a person, a channel, a command or an address. */
  target: string
  /** The text after its first `|`; null where there is none, or it is empty and so says nothing. */
  label: string | null
}

/** What a read does with a message, by the first rule that holds of it. */
export function messageKind(message: SlackMessage): MessageKind {
  // Slack does not document the placeholder that stands for a first message deleted while its replies stay: either reported form is it.
  if (message.subtype === "tombstone" || (message.user === SLACKBOT && message.thread_ts === message.ts)) return { kind: "deletedParent" }
  if (message.bot_id !== undefined || message.subtype === "bot_message" || message.user === SLACKBOT) return { kind: "left", reason: "bot" }
  if (message.user === undefined) return { kind: "left", reason: "system" }
  if (message.subtype !== undefined && !KEPT_SUBTYPES.includes(message.subtype)) return { kind: "left", reason: "subtype" }
  return { kind: "kept" }
}

// `&amp;` goes last, so that `&amp;lt;` reads `&lt;` and is never taken for a `<`.
function unescaped(text: string): string {
  return text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")
}

function tokenOf(inside: string): Token {
  const bar = inside.indexOf("|")
  if (bar === -1) return { target: inside, label: null }
  const label = inside.slice(bar + 1)
  return { target: inside.slice(0, bar), label: label === "" ? null : unescaped(label) }
}

/** The id a token mentions a person by, where it is of Slack's form; null for any other token. */
function mentioned({ target }: Token): string | null {
  const id = target.slice(1)
  return target.startsWith("@") && USER_ID.test(id) ? id : null
}

/** Who a text mentions, by id, once each in the order of their first mention: only an id of Slack's form, since each is asked of Slack. */
export function mentionedUsers(text: string): string[] {
  const tokens = text.split(TOKEN).filter((_, index) => index % 2 === 1)
  return [...new Set(tokens.map((inside) => mentioned(tokenOf(inside))).filter((id) => id !== null))]
}

function tokenText(token: Token, names: Names): string {
  const { target, label } = token
  if (target.startsWith("@U") || target.startsWith("@W")) {
    const id = mentioned(token)
    return `@${(id === null ? null : names.user(id)) ?? label ?? "someone"}`
  }
  // A private channel made before March 2021 keeps the id it had then, which begins with `G`.
  if (target.startsWith("#C") || target.startsWith("#G")) return `#${label ?? names.conversation(target.slice(1)) ?? "channel"}`
  if (target.startsWith("!subteam^")) return label ?? "@group"
  if (target === "!here" || target === "!channel" || target === "!everyone") return `@${target.slice(1)}`
  // A date's label is the text Slack shows where it cannot write the date; any other command reads as its label, or as nothing.
  if (target.startsWith("!")) return label ?? ""
  // The address stays beside its label, since an issue's key often lives in it.
  const url = unescaped(target.startsWith("mailto:") ? target.slice("mailto:".length) : target)
  return label === null || label === url ? url : `${label} (${url})`
}

function fileLine(file: NonNullable<SlackMessage["files"]>[number]): string {
  const name = [file.title, file.name].find((named) => named !== undefined && named !== "")
  return name === undefined ? "[file]" : `[file: ${name}]`
}

/** A message's text as a reader sees it: Slack's tokens written out with the names given, then a line for each of its files. */
export function textOf(message: SlackMessage, names: Names): string {
  // Split at its tokens, a text alternates between Slack's escaped text and the inside of a token.
  const text = message.text
    .split(TOKEN)
    .map((piece, index) => (index % 2 === 0 ? unescaped(piece) : tokenText(tokenOf(piece), names)))
    .join("")
  return [text, ...(message.files ?? []).map(fileLine)].filter((line) => line !== "").join("\n")
}
