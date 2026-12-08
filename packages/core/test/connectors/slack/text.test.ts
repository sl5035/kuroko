import { describe, expect, test } from "vitest"
import { messageSchema, type SlackMessage } from "../../../src/connectors/slack/schemas"
import { mentionedUsers, messageKind, textOf, type LeftReason, type MessageKind, type Names } from "../../../src/connectors/slack/text"

// Made up: Maya and Theo of the workspace at tallybrook.slack.com, and its private channel `ledger`, where the messages are read.
const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
const LEDGER = "C0123ABCD"
const POSTED = "1733400000.123456"
const THREAD = "1733399000.000100"

const PEOPLE = new Map([
  [MAYA, "Maya Okafor"],
  [THEO, "Theo Brandt"]
])
/** The names a read of the ledger channel found: Maya's, Theo's, and the channel's own. */
const NAMES: Names = { user: (id) => PEOPLE.get(id) ?? null, conversation: (id) => (id === LEDGER ? "ledger" : null) }
/** A read that found no name at all. */
const NO_NAMES: Names = { user: () => null, conversation: () => null }

/** A message of Maya's, with the members given. */
function message(members: Partial<SlackMessage>): SlackMessage {
  return { ts: POSTED, user: MAYA, text: "", ...members }
}

/** What a message of Maya's with this text reads as, with the names given. */
function read(text: string, names: Names = NAMES): string {
  return textOf(message({ text }), names)
}

const KEPT: MessageKind = { kind: "kept" }
const DELETED_PARENT: MessageKind = { kind: "deletedParent" }

describe("what a read does with a Slack message", () => {
  test("keeps a person's message, plain or of the three subtypes that hold a person's words", () => {
    const kept = [
      message({ text: "The ledger write moves to Monday." }),
      message({ subtype: "me_message", text: "is out today" }),
      message({ subtype: "file_share", text: "The plan.", files: [{ id: "F0123ABCD", name: "ledger-write.pdf" }] }),
      // A reply also sent to the channel, as history shows it.
      message({ subtype: "thread_broadcast", text: "Agreed, Monday.", thread_ts: THREAD })
    ]

    expect(kept.map(messageKind)).toEqual([KEPT, KEPT, KEPT, KEPT])
  })

  test("leaves out a bot's message, one no person wrote and one of any other subtype, each for its reason", () => {
    const left: [SlackMessage, LeftReason][] = [
      [message({ text: "Build passed.", bot_id: "B0123ABCD" }), "bot"],
      [{ ts: POSTED, text: "Deploy finished.", subtype: "bot_message", bot_id: "B0123ABCD" }, "bot"],
      [{ ts: POSTED, text: "Deploy finished.", subtype: "bot_message" }, "bot"],
      [message({ user: "USLACKBOT", text: "Reminder: send the ledger plan." }), "bot"],
      [{ ts: POSTED, text: "Nobody wrote this." }, "system"],
      [message({ subtype: "channel_join", text: `<@${MAYA}> has joined the channel` }), "subtype"],
      [message({ subtype: "channel_topic", text: "set the channel topic: Ledger" }), "subtype"],
      // Slack adds subtypes: one not known to hold a person's words is left out.
      [message({ subtype: "a_subtype_slack_adds", text: "Something new." }), "subtype"],
      // The first reason that holds, in this order, is the one a message is counted under.
      [message({ subtype: "channel_join", bot_id: "B0123ABCD" }), "bot"],
      [{ ts: POSTED, text: "set the channel topic: Ledger", subtype: "channel_topic" }, "system"]
    ]

    expect(left.map(([leftOut]) => messageKind(leftOut))).toEqual(left.map(([, reason]) => ({ kind: "left", reason })))
  })

  test("takes Slack's placeholder of a deleted first message for a deletion, in either form reported of it", () => {
    // As reported, not documented: Slackbot's, of the subtype `tombstone`, where a first message with replies was.
    const placeholder = {
      ts: POSTED,
      user: "USLACKBOT",
      text: "This message was deleted.",
      subtype: "tombstone",
      thread_ts: POSTED,
      reply_count: 2,
      latest_reply: "1733400100.000200"
    } satisfies SlackMessage
    const { subtype: _subtype, ...unmarked } = placeholder
    const deleted: SlackMessage[] = [placeholder, { ts: POSTED, text: "This message was deleted.", subtype: "tombstone" }, unmarked]

    expect(deleted.map(messageKind)).toEqual([DELETED_PARENT, DELETED_PARENT, DELETED_PARENT])
  })

  test("takes Slackbot's own post, and its reply in a thread, for a bot's", () => {
    const posts = [message({ user: "USLACKBOT", text: "Reminder." }), message({ user: "USLACKBOT", text: "Reminder.", thread_ts: THREAD })]

    expect(posts.map(messageKind)).toEqual([
      { kind: "left", reason: "bot" },
      { kind: "left", reason: "bot" }
    ])
  })
})

describe("a Slack message as text", () => {
  test("writes Slack's tokens out with the names of the people and the channel the read found", () => {
    const text = `<@${MAYA}> moved <https://tracker.tallybrook.test/LED-42|LED-42> to <#${LEDGER}> for <!subteam^S0123ABCD|@ledger-team>`

    expect(read(text)).toBe("@Maya Okafor moved LED-42 (https://tracker.tallybrook.test/LED-42) to #ledger for @ledger-team")
  })

  test("writes each form of token with a name and with none, and with a label and with none", () => {
    // Each token; what it reads as where the read found the names of Maya, Theo and the ledger channel; and where it found none.
    const forms: [string, string, string][] = [
      [`<@${MAYA}>`, "@Maya Okafor", "@someone"],
      [`<@${MAYA}|mokafor>`, "@Maya Okafor", "@mokafor"],
      [`<@${THEO}>`, "@Theo Brandt", "@someone"],
      [`<@${THEO}|tbrandt>`, "@Theo Brandt", "@tbrandt"],
      [`<#${LEDGER}>`, "#ledger", "#channel"],
      [`<#${LEDGER}|ledger-old>`, "#ledger-old", "#ledger-old"],
      ["<#C0456EFGH>", "#channel", "#channel"],
      ["<#C0456EFGH|design>", "#design", "#design"],
      // A private channel made before March 2021 has an id that begins with G.
      ["<#G0123ABCD|old-plans>", "#old-plans", "#old-plans"],
      ["<#G0123ABCD>", "#channel", "#channel"],
      ["<!subteam^S0123ABCD|@ledger-team>", "@ledger-team", "@ledger-team"],
      ["<!subteam^S0123ABCD>", "@group", "@group"],
      ["<!here>", "@here", "@here"],
      ["<!here|@here>", "@here", "@here"],
      ["<!channel>", "@channel", "@channel"],
      ["<!everyone>", "@everyone", "@everyone"],
      ["<!date^1733400000^{date_short} at {time}|Dec 5, 2024 at 12:00>", "Dec 5, 2024 at 12:00", "Dec 5, 2024 at 12:00"],
      ["<!date^1733400000^{date_short}>", "", ""],
      ["<!a_command_slack_adds|its label>", "its label", "its label"],
      ["<!a_command_slack_adds>", "", ""],
      ["<https://tracker.tallybrook.test/LED-42>", "https://tracker.tallybrook.test/LED-42", "https://tracker.tallybrook.test/LED-42"],
      [
        "<https://tracker.tallybrook.test/LED-42|LED-42>",
        "LED-42 (https://tracker.tallybrook.test/LED-42)",
        "LED-42 (https://tracker.tallybrook.test/LED-42)"
      ],
      [
        "<https://tracker.tallybrook.test/LED-42|https://tracker.tallybrook.test/LED-42>",
        "https://tracker.tallybrook.test/LED-42",
        "https://tracker.tallybrook.test/LED-42"
      ],
      ["<mailto:maya@tallybrook.test>", "maya@tallybrook.test", "maya@tallybrook.test"],
      ["<mailto:maya@tallybrook.test|maya@tallybrook.test>", "maya@tallybrook.test", "maya@tallybrook.test"],
      ["<mailto:maya@tallybrook.test|Maya>", "Maya (maya@tallybrook.test)", "Maya (maya@tallybrook.test)"]
    ]

    expect(forms.map(([token]) => read(`(${token})`))).toEqual(forms.map(([, named]) => `(${named})`))
    expect(forms.map(([token]) => read(`(${token})`, NO_NAMES))).toEqual(forms.map(([, , unnamed]) => `(${unnamed})`))
  })

  test("splits a token at its first bar, and takes an empty label for none", () => {
    expect(read("<https://tracker.tallybrook.test/LED-42|LED-42 | Ledger write>")).toBe(
      "LED-42 | Ledger write (https://tracker.tallybrook.test/LED-42)"
    )
    expect(read(`<@${THEO}|t|b>`, NO_NAMES)).toBe("@t|b")
    expect(read("<https://tracker.tallybrook.test/LED-42|>")).toBe("https://tracker.tallybrook.test/LED-42")
    expect([read(`<@${THEO}|>`, NO_NAMES), read(`<#${LEDGER}|>`, NO_NAMES), read("<!subteam^S0123ABCD|>")]).toEqual([
      "@someone",
      "#channel",
      "@group"
    ])
  })

  test("turns &lt;, &gt; and &amp; back once every token is read, and &amp; last, so that no escaped text becomes a token", () => {
    expect(read("&amp;lt;")).toBe("&lt;")
    expect(read("&lt;@U1&gt;")).toBe("<@U1>")
    expect(read(`&lt;@${MAYA}&gt; is how Slack writes a mention`)).toBe(`<@${MAYA}> is how Slack writes a mention`)
    expect(read("Q&amp;A: is 3 &lt; 5 &amp;&amp; 5 &gt; 3?")).toBe("Q&A: is 3 < 5 && 5 > 3?")
    // A label and an address are Slack's text as well.
    expect(read("<https://tracker.tallybrook.test/search?q=ledger&amp;team=core|ledger &amp; core>")).toBe(
      "ledger & core (https://tracker.tallybrook.test/search?q=ledger&team=core)"
    )
    expect(read("<https://tracker.tallybrook.test/search?q=ledger&amp;team=core>")).toBe(
      "https://tracker.tallybrook.test/search?q=ledger&team=core"
    )
  })

  test("takes a name as the read found it, since only Slack's own text is escaped", () => {
    const names: Names = { user: () => "Tom &amp; Jerry", conversation: () => "r&amp;d" }

    expect(read(`<@${MAYA}> in <#${LEDGER}>`, names)).toBe("@Tom &amp; Jerry in #r&amp;d")
  })

  test("leaves emoji and Slack's marks as they are written", () => {
    expect(read(":white_check_mark: *Shipped* _the_ ~old~ `ledger` fix\n&gt; quoted\n• a point")).toBe(
      ":white_check_mark: *Shipped* _the_ ~old~ `ledger` fix\n> quoted\n• a point"
    )
  })

  test("adds a line after the text for each file, by its title, else its name", () => {
    const files = [
      { id: "F0123ABCD", name: "ledger-write.pdf", title: "Ledger write plan" },
      { id: "F0456EFGH", name: "rollback.md" }
    ]

    expect(textOf(message({ subtype: "file_share", text: "Both plans.", files }), NAMES)).toBe(
      "Both plans.\n[file: Ledger write plan]\n[file: rollback.md]"
    )
  })

  test("writes a file named in no way as a file, and a message of files alone as their lines", () => {
    const files = [
      { id: "F0123ABCD", name: "numbers.csv", title: "" },
      { id: "F0456EFGH", name: "", title: "" },
      // Slack's page on channels shared with another company shows a file with nothing but its id.
      { id: "F0789IJKL" }
    ]

    expect(textOf(message({ subtype: "file_share", files }), NAMES)).toBe("[file: numbers.csv]\n[file]\n[file]")
  })

  test("reads neither an attachment nor a block, so a preview Slack adds later changes nothing", () => {
    const sent = messageSchema.parse({
      type: "message",
      user: MAYA,
      ts: POSTED,
      text: "The plan: <https://tracker.tallybrook.test/LED-42>",
      attachments: [{ fallback: "LED-42 Ledger write", title: "LED-42 Ledger write", text: "Move the ledger write to Monday." }],
      blocks: [
        {
          type: "rich_text",
          block_id: "Hb3Fw",
          elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "What only a block says." }] }]
        }
      ]
    })

    expect(textOf(sent, NAMES)).toBe("The plan: https://tracker.tallybrook.test/LED-42")
  })
})

describe("the people a Slack message mentions", () => {
  test("are named by id in the order of their first mention, each once", () => {
    expect(mentionedUsers(`<@${MAYA}> <@${THEO}|tbrandt> <@${MAYA}>`)).toEqual([MAYA, THEO])
    expect(mentionedUsers("The ledger write moves to Monday.")).toEqual([])
  })

  test("are only those a token mentions by an id of Slack's form", () => {
    expect(mentionedUsers(`&lt;@${MAYA}&gt; is how Slack writes a mention`)).toEqual([])
    expect(
      mentionedUsers(`<#${LEDGER}> <!subteam^S0123ABCD> <!here> <mailto:maya@tallybrook.test> <https://tracker.tallybrook.test/LED-42>`)
    ).toEqual([])
    expect(mentionedUsers("<@U1> <@U2|b> <@u0123abcd> <@B0123ABCD>")).toEqual([])
  })

  test("are the only people whose names a message's text asks for", () => {
    const asked: string[] = []
    const names: Names = {
      user: (id) => {
        asked.push(id)
        return null
      },
      conversation: () => null
    }
    const text = `<@${MAYA}> <@U1|bob> <@${THEO}|tbrandt> <@${MAYA}>`

    expect(textOf(message({ text }), names)).toBe("@someone @bob @tbrandt @someone")
    expect([...new Set(asked)]).toEqual(mentionedUsers(text))
  })
})
