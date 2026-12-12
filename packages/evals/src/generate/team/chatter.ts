import type { MessagePosted } from "../../world/timeline"
import type { Person } from "../../world/world"
import { type Calendar, weekdaysIn } from "../calendar"
import type { Draw } from "../draw"
import type { TeamTopic } from "./topics"
import { type LineWords, placesOf, POOLS, type PoolName, type TeamSet } from "./pools"
import type { Rendered } from "./tell"

/** How many lines of chatter a workspace may have: none, the default, or ten thousand. */
export const CHATTER_LEVELS = [0, 2_000, 10_000] as const
export type ChatterLevel = (typeof CHATTER_LEVELS)[number]
export const DEFAULT_CHATTER: ChatterLevel = 2_000

/** A project's channel, people and topics, which its chatter is about. */
export interface ChatterProject {
  slug: string
  channel: string
  people: readonly Person[]
  topics: readonly TeamTopic[]
}

const REPLY_SHARE = 0.22
const OPENED_SHARE = 0.25
const CLOSED_SHARE = 0.3
const TEAM_CHANNEL_SHARE = 0.12
const LAST_WORKDAY = 81
const DAY_STARTS = 8 * 60
const DAY_MINUTES = 10 * 60
const MINUTE_MS = 60_000
const EMPTY_WORDS: LineWords = { topic: "", statement: "", restatement: "", value: "", old: "", narrower: "", name: "" }

/**
 * Lines that use a topic's words and state no value, some answered in a thread; drawn from a source of their own, so that the rest
 * of a workspace is the same at every level, at moments between whole and half minutes, which no other message has.
 */
export function chatterOf(
  draw: Draw,
  calendar: Calendar,
  set: TeamSet,
  count: number,
  projects: readonly ChatterProject[],
  teamChannel: string
): { messages: MessagePosted[]; rendered: Rendered[] } {
  const messages: MessagePosted[] = []
  const rendered: Rendered[] = []
  const taken = new Set<string>()
  const days = weekdaysIn(1, LAST_WORKDAY)
  const opened = new Map<string, MessagePosted[]>()
  // The forms each question was answered with, so that no thread hears the same reply twice.
  const answered = new Map<string, Set<number>>()
  // Each project's pairs of a form and a topic, all used once before any is used again.
  const decks = new Map<string, { place: number; topic: TeamTopic }[]>()

  const made = (pool: PoolName, words: Partial<LineWords>, place = draw.pick(placesOf(pool, set))) => {
    const full = { ...EMPTY_WORDS, ...words }
    const form = POOLS[pool][place]
    if (form === undefined) throw new Error(`the pool ${pool} has no form ${place}`)
    return { place, words: full, text: form(full), pool }
  }
  const nextBody = (project: ChatterProject): { place: number; topic: TeamTopic } => {
    const deck = decks.get(project.slug) ?? []
    if (deck.length === 0)
      deck.push(...draw.shuffled(placesOf("chatter", set).flatMap((place) => project.topics.map((topic) => ({ place, topic })))))
    decks.set(project.slug, deck)
    const next = deck.pop()
    if (next === undefined) throw new Error(`the project ${project.slug} has no topics to chat about`)
    return next
  }
  /** A moment in a channel no other message of that channel has: within a minute, never on its whole or half. */
  const momentIn = (channel: string, day: number, minutes: number): string => {
    let ms =
      Date.parse(calendar.moment(day, minutes)) + draw.between(1, 29) * 1_000 + (draw.chance(0.5) ? 30_000 : 0) + draw.between(1, 999)
    while (taken.has(`${channel} ${ms}`)) ms += 1
    taken.add(`${channel} ${ms}`)
    return new Date(ms).toISOString()
  }

  for (let index = 0; index < count; index++) {
    const project = draw.pick(projects)
    const id = `${project.slug}-chatter-${index + 1}`
    const parents = opened.get(project.channel) ?? []
    const parent = parents.length > 0 && draw.chance(REPLY_SHARE) ? draw.pick(parents) : undefined
    const unused = placesOf("chatterAnswered", set).filter((place) => parent !== undefined && !answered.get(parent.id)?.has(place))
    const author = draw.pick(project.people.filter((one) => one.id !== parent?.by))
    const other = draw.pick(project.people.filter((one) => one !== author && one.id !== parent?.by))
    const name = other.aliases[0] ?? other.name
    if (parent !== undefined && unused.length > 0) {
      const day = calendar.dayOf(parent.at)
      const minutes = Math.min(
        Math.floor((Date.parse(parent.at) - Date.parse(calendar.moment(day, 0))) / MINUTE_MS) + draw.between(2, 90),
        23 * 60
      )
      const reply = made("chatterAnswered", { name }, draw.pick(unused))
      answered.set(parent.id, new Set([...(answered.get(parent.id) ?? []), reply.place]))
      const message: MessagePosted = {
        type: "message.posted",
        at: momentIn(parent.channel, day, minutes),
        by: author.id,
        channel: parent.channel,
        id,
        thread: parent.id,
        text: reply.text
      }
      messages.push(message)
      rendered.push({ where: id, ...reply })
      continue
    }
    const { place, topic } = nextBody(project)
    const channel = draw.chance(TEAM_CHANNEL_SHARE) ? teamChannel : project.channel
    const body = made("chatter", { topic: topic.name, name }, place)
    const asks = body.text.endsWith("?")
    const opener = draw.chance(OPENED_SHARE) ? made("chatterOpened", {}) : undefined
    const closer = asks && draw.chance(CLOSED_SHARE) ? made("chatterClosed", {}) : undefined
    const pieces = [opener, body, closer].flatMap((piece) => (piece === undefined ? [] : [piece]))
    const text = pieces.map((piece) => piece.text).join("")
    const day = draw.pick(days)
    const message: MessagePosted = {
      type: "message.posted",
      at: momentIn(channel, day, DAY_STARTS + draw.between(0, DAY_MINUTES - 1)),
      by: author.id,
      channel,
      id,
      text
    }
    messages.push(message)
    for (const piece of pieces) rendered.push({ where: id, ...piece })
    // Only a question of the project's channel is answered in a thread.
    if (channel === project.channel && asks) opened.set(channel, [...parents, message])
  }
  return { messages, rendered }
}
