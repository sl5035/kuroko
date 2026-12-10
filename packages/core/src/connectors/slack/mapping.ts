import { createHash } from "node:crypto"
import { personRef, type PayloadOf, type SourceEvent, type Visibility } from "../contract"
import type { SlackMessage, SlackUser } from "./schemas"
import { SLACKBOT, textOf, type Names } from "./text"

type Via = SourceEvent["via"]

/** The `source` of every event this connector yields. */
export const SOURCE = "slack"
/** The name of a message's deletion: it sorts after every name of a version, each of which begins with a digit. */
export const DELETED = "deleted"
/** What memory holds as the version of a first message that was left out and never stored, and whose thread is read. */
export const LEFT = "left"

/** A conversation as it was last looked up: what the event of a message read in it takes of it. */
export interface Place {
  /** Slack's id of the conversation. */
  id: string
  /** A channel's name without its `#`, the other person's for a direct message, and null for a group direct message. */
  name: string | null
  visibility: Visibility
  /** The workspace's own address, which ends in `/`: a message's link opens there. */
  workspaceUrl: string
}

// A ts is ten digits, a dot and six digits, and every name of a message's version begins with one.
const TS_LENGTH = 17
const EDITED = "+edited"
// A further content's counter after its base name: `#` sorts before `+`, so one under a post's name stays behind an edit in its second.
const COUNTER = /^#(\d{2})$/
const LAST_COUNTER = 99
// Enough to tell one message's contents apart, in a memory that is written whole at every batch.
const HASH_DIGITS = 16

/** A ts as a time of the form every time has, cut to the millisecond: it is split on its dot, since a float loses its microseconds. */
export function tsTime(ts: string): string {
  const dot = ts.indexOf(".")
  return new Date(Number(ts.slice(0, dot)) * 1_000 + Number(ts.slice(dot + 1, dot + 4))).toISOString()
}

/** A time of the form every time has as a ts of ten digits and six, whose first three decimals are the time's milliseconds. */
export function timeTs(time: string): string {
  const ms = Date.parse(time)
  const millis = ms % 1_000
  return `${String((ms - millis) / 1_000).padStart(10, "0")}.${String(millis).padStart(3, "0")}000`
}

/** A message's object id: a ts is unique only within its conversation. */
export function messageId(conversation: string, ts: string): string {
  return `${conversation}:${ts}`
}

/**
 * The name of a message's version as Slack shows it: its ts, or for an edited one the later of the edit's time and the ts. Slack
 * writes an edit's time as a whole second, which for an edit in the second of its post lies before the post's ts.
 */
export function baseVersion(message: SlackMessage): string {
  if (message.edited === undefined) return message.ts
  return `${message.edited.ts > message.ts ? message.edited.ts : message.ts}${EDITED}`
}

/**
 * The name of a message's version under the base name `base`, given the name memory holds of the last one yielded: the base where
 * memory holds no name of that base, else its next counter, `#02` after the base itself; null past `#99`.
 */
export function nextVersion(base: string, remembered: string | null): string | null {
  const counter = counterOf(remembered, base)
  if (counter === null) return base
  return counter < LAST_COUNTER ? `${base}#${String(counter + 1).padStart(2, "0")}` : null
}

/**
 * Sixteen hex digits of a hash of what a message's version carries and can change under one name. A first message takes its
 * own ts as its thread's with its first reply, which changes nothing it says, so only another message's thread counts.
 */
export function contentHash(message: SlackMessage, visibility: Visibility): string {
  const files = (message.files ?? []).map(({ id, name, title }) => [id ?? null, name ?? null, title ?? null])
  const carried = [message.text, message.subtype ?? null, message.user ?? null, parentOf(message), files, visibility]
  return createHash("sha256").update(JSON.stringify(carried)).digest("hex").slice(0, HASH_DIGITS)
}

/**
 * A message as the event of the version `version` names, a name `baseVersion` or `nextVersion` gave: it is timed by the ts the
 * name begins with, so a further content under a name keeps that name's time and sorts after it by the name alone.
 */
export function messageEvent(
  place: Place,
  message: SlackMessage,
  { version, names, via }: { version: string; names: Names; via: Via }
): SourceEvent {
  const parent = parentOf(message)
  const actor = message.edited?.user ?? message.user
  // Slack's own link to a message: a reply's opens its thread beside it.
  const link = `${place.workspaceUrl}archives/${place.id}/p${message.ts.replace(".", "")}`
  const payload: PayloadOf<"message"> = {
    url: parent === null ? link : `${link}?thread_ts=${parent}&cid=${place.id}`,
    createdAt: tsTime(message.ts),
    authorName: message.user === undefined ? null : names.user(message.user),
    containerId: place.id,
    containerName: place.name,
    parentId: parent === null ? null : messageId(place.id, parent),
    text: textOf(message, names)
  }
  return {
    source: SOURCE,
    objectId: messageId(place.id, message.ts),
    kind: "message",
    op: "upsert",
    sourceVersion: version,
    via,
    occurredAt: tsTime(version.slice(0, TS_LENGTH)),
    actorRef: actor === undefined ? null : personRef(SOURCE, actor),
    visibility: place.visibility,
    payload
  }
}

/** The deletion of the message `ts` names, timed by Slack's own clock: `at` is the `date` of the reply that showed it gone. */
export function tombstoneEvent(place: Place, ts: string, { at, via }: { at: string; via: Via }): SourceEvent {
  return {
    source: SOURCE,
    objectId: messageId(place.id, ts),
    kind: "message",
    op: "tombstone",
    sourceVersion: DELETED,
    via,
    occurredAt: at,
    actorRef: null,
    visibility: place.visibility,
    payload: null
  }
}

/** The name Slack shows a person by: the one they chose, else their full name, else their handle; null where it gives none. */
export function personName(user: SlackUser): string | null {
  // Slack's pages on people say that a name not given may be left out, null or empty.
  return [user.profile?.display_name, user.profile?.real_name, user.name].find((name) => typeof name === "string" && name !== "") ?? null
}

/** A person of the workspace as an event, under the id every other event names them by. */
export function personEvent(user: SlackUser, via: Via): SourceEvent {
  // Slack shows Slackbot updated at nought: a person it gives no time for counts as never updated.
  const updated = user.updated ?? 0
  const payload: PayloadOf<"person"> = {
    url: null,
    createdAt: null,
    displayName: personName(user) ?? user.id,
    handle: user.name === undefined || user.name === "" ? null : user.name,
    // The app is granted no `users:read.email`, so Slack sends no address.
    email: null,
    bot: user.is_bot === true || user.id === SLACKBOT
  }
  return {
    source: SOURCE,
    objectId: personRef(SOURCE, user.id),
    kind: "person",
    op: "upsert",
    // Ten digits, as a ts's seconds are, so that the names sort as the times do.
    sourceVersion: String(updated).padStart(10, "0"),
    via,
    occurredAt: new Date(updated * 1_000).toISOString(),
    actorRef: null,
    // Who is in a workspace is shown to everyone in it.
    visibility: "public",
    payload
  }
}

/** The counter of a name made of `base`, the base itself being the first; null for a name of another base, and for none. */
function counterOf(name: string | null, base: string): number | null {
  if (name === base) return 1
  const counter = name?.startsWith(base) === true ? COUNTER.exec(name.slice(base.length))?.[1] : undefined
  return counter === undefined ? null : Number(counter)
}

/** The ts of the first message of a reply's thread; null for a message that is no reply, a thread's first message included. */
function parentOf(message: SlackMessage): string | null {
  return message.thread_ts === undefined || message.thread_ts === message.ts ? null : message.thread_ts
}
