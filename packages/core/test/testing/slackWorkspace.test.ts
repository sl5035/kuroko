import { describe, expect, test } from "vitest"
import { CHANNEL_SCOPES, DIRECT_MESSAGE_SCOPES } from "../../src/connectors/slack/manifest"
import { CONVERSATION_ID, tsSchema, USER_ID } from "../../src/connectors/slack/schemas"
import { SLACK_WORKSPACE, type SlackWorkspaceMessage } from "../../src/testing/slackWorkspace"

/** The made-up word the workspace plants for a recorded file, which no log record may hold. */
const PLANTED = "cinder-wharf"
// The two moments a recorded file reads the workspace at: a day and an hour apart, so that the people's daily reading at the
// later one comes round again.
const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-09T09:00:00.000Z"
/** How far back from its end a reading leaves what is newest unread, in milliseconds. */
const NEWEST_UNREAD_MS = 5_000
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** One thing that happened in the workspace, and when, in milliseconds since 1970. */
interface Change {
  kind: "first message" | "reply" | "edit" | "deletion" | "made private" | "profile"
  at: number
}

/** The moment a ts names, cut to the millisecond: split on its dot, since its six digits do not survive a float. */
function momentOf(ts: string): number {
  const [seconds = "", digits = ""] = ts.split(".")
  return Number(seconds) * 1_000 + Number(digits.slice(0, 3))
}

/** Every change the workspace holds: each post, edit and deletion, each channel made private, and each profile's last change. */
function changesOf(): Change[] {
  const { users, conversations, messages } = SLACK_WORKSPACE
  const posts = messages.map(({ ts, threadTs }): Change => ({ kind: threadTs === undefined ? "first message" : "reply", at: momentOf(ts) }))
  const edits = messages.flatMap(({ edits = [] }) => edits.map(({ at }): Change => ({ kind: "edit", at: Date.parse(at) })))
  const deletions = messages.flatMap(({ deletedAt }): Change[] =>
    deletedAt === undefined ? [] : [{ kind: "deletion", at: Date.parse(deletedAt) }]
  )
  const madePrivate = conversations.flatMap(({ madePrivateAt }): Change[] =>
    madePrivateAt === undefined ? [] : [{ kind: "made private", at: Date.parse(madePrivateAt) }]
  )
  const profiles = users.map(({ updated }): Change => ({ kind: "profile", at: updated * 1_000 }))
  return [...posts, ...edits, ...deletions, ...madePrivate, ...profiles]
}

/** The id of the conversation a recorded file reads: the private channel. */
function readChannel(): string {
  const found = SLACK_WORKSPACE.conversations.find(({ kind }) => kind === "private")
  if (found === undefined) throw new Error("the workspace holds no private channel")
  return found.id
}

/** The first messages of a conversation, in the order the workspace lists them. */
function firstMessagesOf(conversation: string): SlackWorkspaceMessage[] {
  return SLACK_WORKSPACE.messages.filter((message) => message.conversation === conversation && message.threadTs === undefined)
}

/** The replies of a first message: in its conversation and its thread. */
function repliesOf(first: SlackWorkspaceMessage): SlackWorkspaceMessage[] {
  return SLACK_WORKSPACE.messages.filter(({ conversation, threadTs }) => conversation === first.conversation && threadTs === first.ts)
}

/** Whether `first` is the thread's first message of `reply`: posted before it in its conversation, and not deleted until after it. */
function isThreadOf(first: SlackWorkspaceMessage, reply: SlackWorkspaceMessage): boolean {
  const deleted = first.deletedAt === undefined ? Infinity : Date.parse(first.deletedAt)
  const posted = momentOf(reply.ts)
  return (
    first.conversation === reply.conversation &&
    first.threadTs === undefined &&
    first.ts === reply.threadTs &&
    momentOf(first.ts) < posted &&
    posted < deleted
  )
}

/** The text a message shows once its every edit is made. */
function shownText({ text, edits = [] }: SlackWorkspaceMessage): string {
  return edits.at(-1)?.text ?? text
}

/** The ids of the people and the conversations a text names in Slack's markup, as `<@U…>` and `<#C…|name>`. */
function namedIn(text: string): string[] {
  return [...text.matchAll(/<[@#]([A-Z0-9]+)(?:\|[^>]*)?>/g)].map((match) => match[1] ?? "")
}

/** Whether a text is a time in the form a moment is written in here, naming a moment that exists. */
function readsBack(time: string): boolean {
  const moment = Date.parse(time)
  return TIME.test(time) && !Number.isNaN(moment) && new Date(moment).toISOString() === time
}

describe("the made-up Slack workspace", () => {
  test("is one team of three people and a bot, two channels, a direct message and a channel shared with another company", () => {
    const { url, self, users, conversations } = SLACK_WORKSPACE

    expect(url).toBe("https://tallybrook.slack.com/")
    expect(users.map(({ realName, bot, deleted }) => [realName, bot, deleted])).toEqual([
      ["Maya Okafor", false, false],
      ["Jonas Linde", false, false],
      ["Theo Brandt", false, false],
      ["Tallybot", true, false]
    ])
    const kinds = conversations.map(({ name, kind, archived, extShared, madePrivateAt }) => [
      name,
      kind,
      archived,
      extShared ?? false,
      madePrivateAt
    ])
    expect(kinds).toEqual([
      ["general", "public", false, false, undefined],
      ["cinder-wharf", "private", false, false, undefined],
      [null, "im", false, false, undefined],
      ["quayside-shared", "public", false, true, undefined]
    ])
    // The token is the first person's, and the direct message is between that person and the second.
    expect(self).toBe(users[0]?.id)
    expect(conversations.flatMap(({ kind, otherUser }) => (otherUser === undefined ? [] : [[kind, otherUser]]))).toEqual([
      ["im", users[1]?.id]
    ])
  })

  // A user who reads direct messages makes the app from the manifest that asks for them: so a check can be tried either way.
  test("was granted every scope of the app's manifest, those for direct messages too", () => {
    expect(SLACK_WORKSPACE.scopes).toEqual([...CHANNEL_SCOPES, ...DIRECT_MESSAGE_SCOPES])
  })

  test("gives every id Slack's form, and every message an author, a conversation and a thread that the workspace holds", () => {
    const { teamId, self, users, conversations, messages } = SLACK_WORKSPACE
    const files = messages.flatMap(({ files = [] }) => files)
    const people = new Set(users.map(({ id }) => id))
    const places = new Set(conversations.map(({ id }) => id))
    const ids = [teamId, ...users.map(({ id }) => id), ...conversations.map(({ id }) => id), ...files.map(({ id }) => id)]
    // A message is told by its conversation and its ts together, as the connector names it.
    const names = messages.map(({ conversation, ts }) => `${conversation}:${ts}`)
    const bots = new Set(users.filter(({ bot }) => bot).map(({ id }) => id))
    const named = messages.flatMap((message) => [message.text, ...(message.edits ?? []).map(({ text }) => text)]).flatMap(namedIn)

    expect([new Set(ids).size, new Set(names).size]).toEqual([ids.length, names.length])
    expect(teamId).toMatch(/^T[A-Z0-9]{8,}$/)
    expect(users.filter(({ id }) => !USER_ID.test(id))).toEqual([])
    expect(conversations.filter(({ id }) => !CONVERSATION_ID.test(id))).toEqual([])
    expect(files.filter(({ id }) => !/^F[A-Z0-9]{8,}$/.test(id))).toEqual([])
    expect(messages.filter(({ ts }) => !tsSchema.safeParse(ts).success)).toEqual([])
    expect(messages.filter(({ user, conversation }) => !people.has(user) || !places.has(conversation))).toEqual([])
    expect([self, ...conversations.flatMap(({ otherUser }) => otherUser ?? [])].filter((id) => !people.has(id))).toEqual([])
    expect(messages.filter((reply) => reply.threadTs !== undefined && !messages.some((first) => isThreadOf(first, reply)))).toEqual([])
    // A bot's user posts every message marked as a bot's, and nothing else.
    expect(messages.filter(({ user, bot = false }) => bots.has(user) !== bot)).toEqual([])
    expect(named.filter((id) => !people.has(id) && !places.has(id))).toEqual([])
    expect(named.length).toBeGreaterThan(0)
  })

  test("holds threads where a recorded file reads: one that lost a reply, one of a deleted first message, one on a bot's post", () => {
    const threads = firstMessagesOf(readChannel()).flatMap((first) => {
      const replies = repliesOf(first)
      const gone = replies.filter(({ deletedAt }) => deletedAt !== undefined).length
      return replies.length === 0
        ? []
        : [{ deleted: first.deletedAt !== undefined, bot: first.bot ?? false, live: replies.length - gone, gone }]
    })

    expect(threads).toEqual([
      { deleted: false, bot: false, live: 2, gone: 1 },
      { deleted: true, bot: false, live: 1, gone: 0 },
      { deleted: false, bot: true, live: 1, gone: 0 },
      { deleted: false, bot: false, live: 1, gone: 0 }
    ])
  })

  // Slack shows an edit by its whole second: an edit inside its post's second shows a time before the post's own ts.
  test("holds two edits, one made minutes after its post and one inside the second it was posted in", () => {
    const edits = SLACK_WORKSPACE.messages.flatMap(({ ts, edits = [] }) =>
      edits.map(({ at }) => ({ ts, posted: momentOf(ts), made: Date.parse(at) }))
    )

    expect(
      edits.map(({ posted, made }) => [Math.floor(made / 1_000) === Math.floor(posted / 1_000), made > posted, made - posted >= 60_000])
    ).toEqual([
      [true, true, false],
      [false, true, true]
    ])
    expect(edits.map(({ ts, made }) => `${Math.floor(made / 1_000)}.000000` < ts)).toEqual([true, false])
  })

  test("holds a file with a name and a title, on a message that shares it in the channel a recorded file reads", () => {
    const sharing = SLACK_WORKSPACE.messages.filter(({ files }) => files !== undefined)

    expect(sharing.map(({ conversation, subtype, deletedAt, files }) => [conversation, subtype, deletedAt, files])).toEqual([
      [
        readChannel(),
        "file_share",
        undefined,
        [{ id: "F0123ABCD", name: "floor-plan-2.pdf", title: "Floor plan for cinder-wharf, second draft" }]
      ]
    ])
  })

  // A log record written in a hurry holds a name, a title or the first words of a text: a word planted deep in one text would miss it.
  test("holds one made-up word in a person's and a channel's name, a file's title, and at the start and in the middle of a text", () => {
    const { users, conversations, messages } = SLACK_WORKSPACE
    const channel = readChannel()
    // What a reading of the channel stores: no message of a bot's, and none deleted.
    const stored = messages.filter(
      ({ conversation, bot, deletedAt }) => conversation === channel && bot !== true && deletedAt === undefined
    )
    const placeIn = (text: string | null): number => (text === null ? -1 : text.indexOf(PLANTED))
    const named = users.filter(({ displayName }) => placeIn(displayName) !== -1)

    expect(named.map(({ realName }) => realName)).toEqual(["Jonas Linde"])
    expect(stored.filter(({ user }) => named.some(({ id }) => id === user)).length).toBeGreaterThan(0)
    expect(conversations.filter(({ name }) => placeIn(name) !== -1).map(({ id }) => id)).toEqual([channel])
    expect(stored.flatMap(({ files = [] }) => files).filter(({ title }) => placeIn(title) !== -1).length).toBe(1)
    expect(stored.filter((message) => placeIn(shownText(message)) === 0).length).toBe(1)
    expect(stored.filter((message) => placeIn(shownText(message)) > 0).length).toBe(1)
  })

  // A reading leaves its newest five seconds to the next, and the suite plays one recorded answer to every request that names no
  // time: so what a reading at the earlier moment saw must read the same at the later one, but for what was new since.
  test("edits and deletes nothing from five seconds before the first moment on, and changes nothing in the five before the second", () => {
    const changes = changesOf()
    const first = Date.parse(DURING) - NEWEST_UNREAD_MS

    expect(changes.filter(({ kind, at }) => ["edit", "deletion", "made private"].includes(kind) && at >= first)).toEqual([])
    expect(changes.filter(({ at }) => at >= Date.parse(AT) - NEWEST_UNREAD_MS)).toEqual([])
  })

  test("between the moments gains only new posts and one profile's change, a reply two seconds before the first among them", () => {
    const during = Date.parse(DURING)
    const late = changesOf()
      .filter(({ at }) => at >= during - NEWEST_UNREAD_MS)
      .sort((one, other) => one.at - other.at)

    expect(late.map(({ kind }) => kind)).toEqual(["reply", "reply", "profile", "first message"])
    expect(late.map(({ at }) => at - during >= 0)).toEqual([false, true, true, true])
    expect(late[0]?.at).toBe(during - 2_000)
  })

  // Read a page of two at a time, the channel then spans three pages at each moment.
  test("holds five first messages in the channel a recorded file reads before the first moment, and one more before the second", () => {
    const during = Date.parse(DURING)

    expect(firstMessagesOf(readChannel()).map(({ ts }) => momentOf(ts) < during)).toEqual([true, true, true, true, true, false])
  })

  test("gives every time in the form it is written in, and each edit and deletion after what it changes", () => {
    const { users, conversations, messages } = SLACK_WORKSPACE
    const times = [
      ...messages.flatMap(({ edits = [], deletedAt }) => [...edits.map(({ at }) => at), ...(deletedAt === undefined ? [] : [deletedAt])]),
      ...conversations.flatMap(({ madePrivateAt }) => madePrivateAt ?? [])
    ]
    // Each message's moments in the order they came: its post, its edits oldest first, and its deletion.
    const disordered = messages.filter(({ ts, edits = [], deletedAt }) => {
      const moments = [momentOf(ts), ...edits.map(({ at }) => Date.parse(at)), ...(deletedAt === undefined ? [] : [Date.parse(deletedAt)])]
      return moments.some((moment, index) => index > 0 && moment <= (moments[index - 1] ?? Infinity))
    })

    expect(times.filter((time) => !readsBack(time))).toEqual([])
    expect(times.length).toBeGreaterThan(0)
    // Slack tells a profile's last change in whole seconds, ten digits of them.
    expect(users.filter(({ updated }) => !Number.isInteger(updated) || updated < 1_000_000_000 || updated > 9_999_999_999)).toEqual([])
    expect(disordered).toEqual([])
  })
})
