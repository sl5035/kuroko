import { describe, expect, test } from "vitest"
import type { Place } from "../../../src/connectors/slack/mapping"
import { askName, createNames, type ReadNames } from "../../../src/connectors/slack/names"
import type { SlackMessage } from "../../../src/connectors/slack/schemas"
import { mentionedUsers, textOf } from "../../../src/connectors/slack/text"
import { KurokoError } from "../../../src/platform/errors"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { askedOf, clientOf, failureOf, get, json, NEVER, neverWaits, platformOn, turns, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: users.info and the page on people.
// Made up: the people of the workspace at tallybrook.slack.com, and its private channel `ledger`, where the messages are read.

const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
/** A person Slack has no record of, and one it shows to nobody the token acts for. */
const GONE = "U0789IJKL"
const UNSEEN = "W0999MNOP"
const LEDGER: Place = { id: "C0123ABCD", name: "ledger", visibility: "private", workspaceUrl: "https://tallybrook.slack.com/" }

/** What users.info answers of Maya, with members of its page that no name is made of. */
const MAYA_INFO = {
  ok: true,
  user: {
    id: MAYA,
    team_id: "T0123ABCD",
    name: "mokafor",
    deleted: false,
    real_name: "Maya Okafor",
    tz: "Europe/London",
    profile: { real_name: "Maya Okafor", display_name: "Maya Okafor", status_text: "Ledger week", team: "T0123ABCD" },
    is_bot: false,
    updated: 1733400000
  }
}
/** What it answers of Theo, who chose no name to be shown by: his full name is shown. */
const THEO_INFO = {
  ok: true,
  user: {
    id: THEO,
    name: "tbrandt",
    deleted: false,
    profile: { real_name: "Theo Brandt", display_name: "" },
    is_bot: false,
    updated: 1733400100
  }
}
const NOT_FOUND = json({ ok: false, error: "user_not_found" })
const NOT_VISIBLE = json({ ok: false, error: "user_not_visible" })

/** users.info of one person, and the reply played back for it. */
function info(id: string, response: RecordedResponse): RecordedExchange {
  return get(`users.info?user=${id}`, response)
}

interface Reading {
  platform: TestPlatform
  names: ReadNames
  /** How many requests had gone each time the read was asked to count one in its pace. */
  counted: number[]
}

/**
 * The names of one read of `place`, on a platform that plays `recordings` back, whose pace never asks a wait unless `wouldWait`
 * says, of a walk that asked none before unless `known` says.
 */
function readOn(
  recordings: RecordedExchange[],
  place = LEDGER,
  signal = NEVER,
  wouldWait: (more: number) => boolean = neverWaits,
  known: Record<string, string | null> = {}
): Reading {
  const platform = platformOn(recordings)
  const counted: number[] = []
  const names = createNames(clientOf(platform), place, signal, () => counted.push(platform.http.requests.length), wouldWait, known)
  return { platform, names, counted }
}

/** A message of `user`'s, as history shows it. */
function message(user: string, text: string): SlackMessage {
  return { ts: "1733400000.123456", user, text }
}

/** A message's text as a read writes it: its author and the people it mentions are asked for first. */
async function written(names: ReadNames, sent: SlackMessage): Promise<string> {
  await names.prepare([...(sent.user === undefined ? [] : [sent.user]), ...mentionedUsers(sent.text)])
  return textOf(sent, names)
}

/** What a call throws, or undefined when it returns. */
function thrownBy(call: () => unknown): unknown {
  try {
    call()
    return undefined
  } catch (err) {
    return err
  }
}

describe("the names a read of Slack meets", () => {
  test("asks Slack once a read for each person, whatever the number of messages naming them", async () => {
    const { platform, names } = readOn([info(MAYA, json(MAYA_INFO)), info(THEO, json(THEO_INFO))])
    const read = [
      message(MAYA, `<@${THEO}> can you check the ledger write?`),
      message(THEO, `<@${MAYA}> yes: <@${MAYA}>, <@${THEO}> and I are on it.`),
      message(MAYA, "Thanks.")
    ]

    const texts: string[] = []
    for (const sent of read) texts.push(await written(names, sent))

    expect(texts).toEqual([
      "@Theo Brandt can you check the ledger write?",
      "@Maya Okafor yes: @Maya Okafor, @Theo Brandt and I are on it.",
      "Thanks."
    ])
    // Each person in the order the read first met them, by the id alone.
    expect(askedOf(platform)).toEqual([`users.info?user=${MAYA}`, `users.info?user=${THEO}`])
    expect([names.user(MAYA), names.user(THEO)]).toEqual(["Maya Okafor", "Theo Brandt"])
    // A walk of its own asks again: a name may have changed since the last.
    const next = readOn([info(MAYA, json(MAYA_INFO))])
    await next.names.prepare([MAYA, MAYA])
    expect(askedOf(next.platform)).toEqual([`users.info?user=${MAYA}`])
  })

  test("goes on from the names its walk asked in an earlier run, asks none of them again, and holds every name asked", async () => {
    const known = { [MAYA]: "Maya Okafor", [GONE]: null }
    // The pace would hold any request back: a name the walk holds asks none.
    const held = readOn([], LEDGER, NEVER, () => true, known)
    const { platform, names } = readOn([info(THEO, json(THEO_INFO))], LEDGER, NEVER, neverWaits, known)

    expect(await held.names.prepare([MAYA, GONE], true)).toBe(true)
    await names.prepare([MAYA, GONE, THEO])

    expect(askedOf(held.platform)).toEqual([])
    expect(askedOf(platform)).toEqual([`users.info?user=${THEO}`])
    expect([names.user(MAYA), names.user(GONE), names.user(THEO)]).toEqual(["Maya Okafor", null, "Theo Brandt"])
    expect(names.held()).toEqual({ [MAYA]: "Maya Okafor", [GONE]: null, [THEO]: "Theo Brandt" })
  })

  test("gives no name for a person Slack has no record of or shows to nobody here, and asks no more of them", async () => {
    const { platform, names } = readOn([info(GONE, NOT_FOUND), info(UNSEEN, NOT_VISIBLE)])

    const text = await written(names, message(GONE, `<@${UNSEEN}> and <@${GONE}|old-handle> agreed.`))
    await names.prepare([UNSEEN, GONE])

    expect([names.user(GONE), names.user(UNSEEN)]).toEqual([null, null])
    // Such a mention says what its label says, or names nobody.
    expect(text).toBe("@someone and @old-handle agreed.")
    expect(askedOf(platform)).toEqual([`users.info?user=${GONE}`, `users.info?user=${UNSEEN}`])
  })

  test("takes a person's name as the people's read does: the one chosen, else the full name, else the handle, else none", async () => {
    const people = [
      { id: "U0123ABCD", name: "mokafor", profile: { display_name: "Maya", real_name: "Maya Okafor" } },
      { id: "W0456EFGH", name: "tbrandt", profile: { display_name: "", real_name: "Theo Brandt" } },
      { id: "U0789IJKL", name: "jlinde", profile: { display_name: null, real_name: null } },
      { id: "W0999MNOP", profile: {} },
      { id: "U0555QRST", name: "" }
    ]
    const { names } = readOn(people.map((user) => info(user.id, json({ ok: true, user }))))

    await names.prepare(people.map(({ id }) => id))

    // A person Slack gives no name is named by nobody: never by an id in a message's text.
    expect(people.map(({ id }) => names.user(id))).toEqual(["Maya", "Theo Brandt", "jlinde", null, null])
  })

  test("rejects the read for any other failure of users.info, and takes nobody for a person with no name", async () => {
    const failing: RecordedResponse[] = [
      { status: 500, body: "<html>Slack is down</html>" },
      { status: 429, headers: { "retry-after": "30" } },
      json({ ok: false, error: "ratelimited" }),
      json({ ok: false, error: "invalid_auth" }),
      json({ ok: false, error: "missing_scope", needed: "users:read" }),
      json({ ok: false, error: "channel_not_found" }),
      json({ ok: true }),
      json({ ok: true, user: { id: MAYA, profile: { display_name: 7 } } }),
      { status: 200, body: "<html>" }
    ]

    const ends: unknown[] = []
    const after: unknown[] = []
    for (const response of failing) {
      const { names } = readOn([info(MAYA, response)])
      ends.push(await failureOf(names.prepare([MAYA])).then(wordOf))
      // No name is put in place of the one that could not be asked for: a message is not written without it.
      after.push(thrownBy(() => names.user(MAYA)))
    }

    expect(ends).toEqual([
      "unavailable",
      "rate_limited",
      "rate_limited",
      "auth_failed",
      "forbidden",
      "schema_drift at error",
      "schema_drift at user",
      "schema_drift at user.profile.display_name",
      "schema_drift at (root)"
    ])
    expect(after.map((failure) => failure instanceof KurokoError)).toEqual(failing.map(() => true))
  })

  test("names the conversation read by its own name, and no other conversation, asking nothing for either", async () => {
    const im: Place = { id: "D0123ABCD", name: "Theo Brandt", visibility: "dm", workspaceUrl: LEDGER.workspaceUrl }
    const group: Place = { id: "G0123ABCD", name: null, visibility: "dm", workspaceUrl: LEDGER.workspaceUrl }
    const { platform, names } = readOn([info(MAYA, json(MAYA_INFO))])

    const text = await written(names, message(MAYA, "Moved from <#C0123ABCD> to <#C0456EFGH>, then <#C0456EFGH|general> and <#G0123ABCD>."))

    expect(text).toBe("Moved from #ledger to #channel, then #general and #channel.")
    expect([names.conversation(LEDGER.id), names.conversation("C0456EFGH"), names.conversation("ledger")]).toEqual(["ledger", null, null])
    // A direct message is named by the other person, and one among several by nothing.
    expect(createNames(clientOf(platform), im, NEVER, () => undefined, neverWaits).conversation(im.id)).toBe("Theo Brandt")
    expect(createNames(clientOf(platform), group, NEVER, () => undefined, neverWaits).conversation(group.id)).toBeNull()
    // Only the author was asked for.
    expect(askedOf(platform)).toEqual([`users.info?user=${MAYA}`])
  })

  test("counts each request in the read's pace as it goes, and none for a person already asked or for no one", async () => {
    const { platform, names, counted } = readOn([
      info(MAYA, json(MAYA_INFO)),
      info(THEO, json(THEO_INFO)),
      info(GONE, NOT_FOUND),
      info(UNSEEN, { status: 500 })
    ])

    await names.prepare([])
    await names.prepare([MAYA, THEO, MAYA])
    await names.prepare([THEO, MAYA])
    await names.prepare([GONE])
    await failureOf(names.prepare([UNSEEN]))

    // Each request is counted before it is sent, a failing one too: so many had gone at each count.
    expect(counted).toEqual([0, 1, 2, 3])
    expect(platform.http.requests).toHaveLength(4)
  })

  test("where it may stop, asks no one and answers false when the last of those not yet asked would wait for the pace", async () => {
    const more: number[] = []
    const wouldWait = (count: number): boolean => {
      more.push(count)
      return count > 1
    }
    const { platform, names, counted } = readOn([info(MAYA, json(MAYA_INFO)), info(THEO, json(THEO_INFO))], LEDGER, NEVER, wouldWait)

    expect(await names.prepare([MAYA, THEO, MAYA], true)).toBe(false)
    expect(askedOf(platform)).toEqual([])
    expect(await names.prepare([MAYA], true)).toBe(true)
    expect(await names.prepare([THEO, MAYA], true)).toBe(true)
    expect(await names.prepare([MAYA, THEO], true)).toBe(true)
    // The pace is asked of the people not yet asked alone, each counted once, and of none where there are none.
    expect(more).toEqual([2, 1, 1])
    expect(askedOf(platform)).toEqual([`users.info?user=${MAYA}`, `users.info?user=${THEO}`])
    expect(counted).toEqual([0, 1])

    // Where it may not stop, it asks whatever the pace says.
    const always = readOn([info(MAYA, json(MAYA_INFO)), info(THEO, json(THEO_INFO))], LEDGER, NEVER, () => true)
    expect(await always.names.prepare([MAYA, THEO])).toBe(true)
    expect(askedOf(always.platform)).toEqual([`users.info?user=${MAYA}`, `users.info?user=${THEO}`])
  })

  test("asks one person after another, and is called off by the read's signal", async () => {
    const late = (response: RecordedResponse): RecordedResponse => ({ ...response, afterMs: 1_000 })
    const { platform, names } = readOn([info(MAYA, late(json(MAYA_INFO))), info(THEO, json(THEO_INFO))])

    const preparing = names.prepare([MAYA, THEO])
    await turns(platform)
    const first = askedOf(platform)
    platform.clock.advance(1_000)
    await preparing

    expect(first).toEqual([`users.info?user=${MAYA}`])
    expect(askedOf(platform)).toEqual([`users.info?user=${MAYA}`, `users.info?user=${THEO}`])

    const read = new AbortController()
    const reason = new Error("the account was paused")
    const called = readOn([info(MAYA, late(json(MAYA_INFO))), info(THEO, json(THEO_INFO))], LEDGER, read.signal)
    const asking = failureOf(called.names.prepare([MAYA, THEO]))
    await turns(called.platform)
    read.abort(reason)

    expect(await asking).toBe(reason)
    expect(await failureOf(called.names.prepare([THEO]))).toBe(reason)
    // Nothing more is asked once the read is called off, and the person it was asking for is not taken for one with no name.
    expect(askedOf(called.platform)).toEqual([`users.info?user=${MAYA}`])
    expect(() => called.names.user(MAYA)).toThrow(KurokoError)
  })

  test("throws for a person the read never asked for, rather than write a message without their name", async () => {
    const { platform, names } = readOn([info(MAYA, json(MAYA_INFO))])
    await names.prepare([MAYA])

    expect(() => names.user(THEO)).toThrow(KurokoError)
    expect(() => textOf(message(MAYA, `<@${THEO}> agreed.`), names)).toThrow(KurokoError)
    // A mention of no id of Slack's form is never asked for, and needs no name.
    expect(textOf(message(MAYA, "<@U1|bob> agreed."), names)).toBe("@bob agreed.")
    expect(askedOf(platform)).toEqual([`users.info?user=${MAYA}`])
  })

  test("logs no name and no person's id: the client's line for each request alone", async () => {
    const { platform, names } = readOn([info(MAYA, json(MAYA_INFO)), info(GONE, NOT_FOUND)])

    await written(names, message(MAYA, `<@${GONE}> left the ledger work to <@${GONE}|old-handle>.`))

    expect(platform.logger.records.map(({ scope, event, fields }) => [scope, event, fields])).toEqual([
      ["slack", "request", { method: "users.info", status: 200 }],
      ["slack", "request", { method: "users.info", status: 200 }]
    ])
    platform.logger.assertNoContent([MAYA, GONE, "Maya Okafor", "mokafor", "Ledger week", "old-handle"])
  })
})

describe("one person's name, asked by itself", () => {
  test("is what users.info gives, none for a person Slack does not show, and a rejection for any other failure", async () => {
    const platform = platformOn([
      info(THEO, json(THEO_INFO)),
      info(GONE, NOT_FOUND),
      info(UNSEEN, NOT_VISIBLE),
      info(MAYA, { status: 503 })
    ])
    const client = clientOf(platform)

    const named = [await askName(client, THEO, NEVER), await askName(client, GONE, NEVER), await askName(client, UNSEEN, NEVER)]
    const failed = await failureOf(askName(client, MAYA, NEVER)).then(wordOf)

    // A look-up that has no read's names yet, such as the other person of a direct message, asks every time it is called.
    expect(named).toEqual(["Theo Brandt", null, null])
    expect(failed).toBe("unavailable")
    expect(askedOf(platform)).toEqual([THEO, GONE, UNSEEN, MAYA].map((id) => `users.info?user=${id}`))
  })
})
