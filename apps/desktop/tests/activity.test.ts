import { METHODS, SECRET_NAMES, SETTINGS, type MethodResult, type SecretName } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { readRows, sentRows, type ReadRow, type SentRow } from "../src/renderer/lib/activity"

type Read = MethodResult<"audit.reads">["reads"][number]
type Excerpt = Read["excerpts"][number]
type Sends = MethodResult<"audit.sends">
type Calls = Sends["models"][number]
type Streams = Sends["speech"][number]

const NOW = new Date(2026, 11, 8, 15, 30)
const ANSWER = "01JE0ANSWER000000000000001"
/** An excerpt as the core lists one that is gone, or whose account is being removed. */
const GONE: Excerpt = { source: null, title: null }

/** What a call of each role carries, as its row says it. */
const QUESTIONS =
  "Questions to answer, with numbered excerpts from your sources, your notes, a meeting's last lines when asked in one, the meeting's brief when it is matched to an event of your Google calendar while the brief is on, and a picture of your screen when you asked about it"
const CHECKS = "Lines of answers, with their excerpts, to check them, and lines of meetings, to tell a question"
const EMBEDDINGS = "The text of your sources' items and meetings, and questions, to search by meaning"
const READING = "Excerpts of what people write and say, to list what each settles for search"
const NOTHING_SENT = "Nothing sent in the last seven days."
/** The settings while every provider's requests go to its own address. */
const OWN_ADDRESSES = { "models.endpoints": {}, "stt.endpoints": {} }
/** When the last of a row was sent, as the row says it of 2:03 PM today, the moment `calls` and `streams` give. */
const SENT_TODAY = /^Last sent: Today, 2:03\sPM$/

/** A moment of December 2026 by this machine's clock, as the core writes one: the words read the day and the hour by that clock. */
function at(day: number, hour: number, minute = 0): string {
  return new Date(2026, 11, day, hour, minute).toISOString()
}

/** The reads the core lists, which have to be ones the protocol takes. */
function listed(...reads: Read[]): Read[] {
  return METHODS["audit.reads"].result.parse({ reads }).reads
}

/** An answer's reads: one excerpt of GitHub's, read once, for the question asked, unless the test says more. */
function read(more: Partial<Read> = {}): Read {
  return {
    at: at(8, 14, 3),
    actor: "answer",
    purposeRef: ANSWER,
    question: "Who owns the release?",
    reads: 1,
    excerpts: [{ source: "github", title: "Release checklist" }],
    ...more
  }
}

/** What Activity shows of one entry. */
function row(more: Partial<Read> = {}): ReadRow {
  const [shown] = readRows(listed(read(more)), NOW)
  return shown
}

/** What the core says was sent, which has to be what the protocol takes. */
function sent(models: Calls[], speech: Streams[] = []): Sends {
  return METHODS["audit.sends"].result.parse({ models, speech })
}

/** The calls of one role to OpenAI: one, made at 2:03 PM today, that ended well, unless the test says more. */
function calls(more: Partial<Calls> = {}): Calls {
  return { provider: "openai", role: "answer.fast", calls: 1, failed: 0, lastAt: at(8, 14, 3), ...more }
}

/** The streams of a meeting's microphone to Deepgram: two, the last opened at 2:03 PM today, with a minute and a half of audio. */
function streams(more: Partial<Streams> = {}): Streams {
  return { provider: "deepgram", channel: "microphone", streams: 2, audioMs: 90_000, keyterms: 0, lastAt: at(8, 14, 3), ...more }
}

/** The keys the core says it holds: those named, and none of the others. */
function holding(...names: SecretName[]): MethodResult<"secrets.status">["secrets"] {
  return METHODS["secrets.status"].result.parse({ secrets: SECRET_NAMES.map((name) => ({ name, set: names.includes(name) })) }).secrets
}

/** The settings with addresses set in place of providers' own, which have to be addresses the settings take. */
function addresses(models: Record<string, string>, speech: Record<string, string>) {
  return {
    "models.endpoints": SETTINGS["models.endpoints"].schema.parse(models),
    "stt.endpoints": SETTINGS["stt.endpoints"].schema.parse(speech)
  }
}

/** What Activity shows of the calls of one role, or of the streams of one channel, while no key is saved and no address set. */
function sentRow(sends: Sends): SentRow {
  const [shown] = sentRows(sends, holding(), OWN_ADDRESSES, NOW, null)
  return shown
}

describe("what Activity says was read from the memory", () => {
  it("is nothing when nothing was read", () => {
    expect(readRows(listed(), NOW)).toEqual([])
  })

  it("is a row for each entry, in the order the core lists them, newest first", () => {
    const rows = readRows(listed(read({ question: "Who owns the release?" }), read({ question: "When is the freeze?" })), NOW)
    expect(rows.map(({ why }) => why)).toEqual(["“Who owns the release?”", "“When is the freeze?”"])
  })

  it("says when the first excerpt was read as Meetings words a time: the day, then the time of day, by this machine's clock", () => {
    expect(row({ at: at(8, 14, 3) }).when).toMatch(/^Today, 2:03\sPM$/)
    expect(row({ at: at(7, 9, 0) }).when).toMatch(/^Yesterday, 9:00\sAM$/)
    expect(row({ at: at(3, 16, 40) }).when).toMatch(/^Thursday, December 3, 4:40\sPM$/)
  })

  it("says that an answer read, and the question it was asked", () => {
    const { who, why } = row()
    expect({ who, why }).toEqual({ who: "An answer", why: "“Who owns the release?”" })
  })

  it("says of an answer that is no longer kept that it was deleted, with no question", () => {
    const { who, why } = row({ purposeRef: ANSWER, question: null })
    expect({ who, why }).toEqual({ who: "An answer", why: "An answer since deleted" })
  })

  it("says that a line checked from the command line read, for no answer it named", () => {
    const { who, why } = row({ actor: "dev.checkLine", purposeRef: null, question: null })
    expect({ who, why }).toEqual({ who: "A line checked from the command line", why: "No answer named" })
  })

  it("names a reader it has no words for as the core names it, a name every object has among them", () => {
    expect(["mcp:notes", "toString", "constructor"].map((actor) => row({ actor }).who)).toEqual(["mcp:notes", "toString", "constructor"])
  })

  it("counts the excerpts by source in the order first read, then those since deleted, and lists each as it is now", () => {
    const excerpts = [
      { source: "linear", title: "ENG-12 Ship the release" },
      { source: "github", title: "Release checklist" },
      { source: "linear", title: "ENG-14 Freeze the branch" },
      GONE
    ]
    expect(row({ reads: 4, excerpts })).toMatchObject({
      count: "4 excerpts: 2 from Linear, 1 from GitHub, 1 since deleted",
      excerpts: ["Linear: ENG-12 Ship the release", "GitHub: Release checklist", "Linear: ENG-14 Freeze the branch", "Deleted since"]
    })
  })

  it("counts an excerpt read again among the reads and lists it once", () => {
    const excerpts = [
      { source: "github", title: "Release checklist" },
      { source: "github", title: "Release notes" }
    ]
    expect(row({ reads: 3, excerpts })).toMatchObject({
      count: "3 excerpts: 2 from GitHub, 1 read again",
      excerpts: ["GitHub: Release checklist", "GitHub: Release notes"]
    })
  })

  it("says one excerpt in the singular", () => {
    expect(row({ reads: 1, excerpts: [{ source: "github", title: "Release checklist" }] }).count).toBe("1 excerpt: 1 from GitHub")
  })

  it("says of an entry whose every excerpt is gone that each was deleted", () => {
    expect(row({ reads: 2, excerpts: [GONE, GONE] })).toMatchObject({
      count: "2 excerpts: 2 since deleted",
      excerpts: ["Deleted since", "Deleted since"]
    })
  })

  it("names a source as Sources does, the meetings as Meetings, and one it has no words for as the core names it", () => {
    const excerpts = [
      { source: "meeting", title: "Weekly sync" },
      { source: "fixture", title: "Made-up event" },
      { source: "jira", title: "Roadmap" }
    ]
    expect(row({ reads: 3, excerpts })).toMatchObject({
      count: "3 excerpts: 1 from Meetings, 1 from Fixture, 1 from jira",
      excerpts: ["Meetings: Weekly sync", "Fixture: Made-up event", "jira: Roadmap"]
    })
  })
})

describe("what Activity says was sent from this Mac", () => {
  // One answer over its excerpts: one call of the answer model, one check of each of its two lines, and its question's embedding.
  it("is a row to OpenAI for each kind of call one answer made, with what each carries and how many there were", () => {
    const sends = sent([calls({ role: "answer.fast" }), calls({ role: "classify", calls: 2 }), calls({ role: "embed" })])
    expect(sentRows(sends, holding("openai.apiKey"), OWN_ADDRESSES, NOW, null)).toEqual([
      { to: "OpenAI", what: QUESTIONS, count: "1 call", last: expect.stringMatching(SENT_TODAY), note: null },
      { to: "OpenAI", what: CHECKS, count: "2 calls", last: expect.stringMatching(SENT_TODAY), note: null },
      { to: "OpenAI", what: EMBEDDINGS, count: "1 call", last: expect.stringMatching(SENT_TODAY), note: null }
    ])
  })

  it("says what a call of each other role the settings have carries, and lists the rows as the core lists them", () => {
    const rows = sentRows(
      sent([calls({ provider: "anthropic", role: "answer.deep" }), calls({ role: "extract" })]),
      holding(),
      OWN_ADDRESSES,
      NOW,
      null
    )
    expect(rows.map(({ to, what }) => ({ to, what }))).toEqual([
      {
        to: "Anthropic",
        what: "Questions for a deeper answer, with numbered excerpts from your sources, your notes, a meeting's last lines when asked in one, and a picture of your screen when you asked about it"
      },
      { to: "OpenAI", what: READING }
    ])
  })

  it("notes on the row of what was sent to be read for search how many excerpts are read and how many are left, once the core said", () => {
    const sends = sent([calls({ role: "extract" }), calls({ role: "embed" })])
    const reading = METHODS.health.result.shape.notes.parse({ read: 1_380, waiting: 7, failing: 0, failure: null, unembedded: 2 })

    const told = sentRows(sends, holding(), OWN_ADDRESSES, NOW, reading).map(({ note }) => note)
    const untold = sentRows(sends, holding(), OWN_ADDRESSES, NOW, null).map(({ note }) => note)

    expect(told).toEqual(["Excerpts read for search so far: 1,380. Left to read: 7.", null])
    expect(untold).toEqual([null, null])
  })

  it("counts the calls that failed among them, and one call in the singular", () => {
    const counted = [
      [1, 0],
      [1, 1],
      [3, 0],
      [3, 1],
      [1_200, 12]
    ].map(([made, failed]) => sentRow(sent([calls({ calls: made, failed })])).count)
    expect(counted).toEqual(["1 call", "1 call, which failed", "3 calls", "3 calls, 1 of them failed", "1,200 calls, 12 of them failed"])
  })

  it("names a provider and a role it has no words for as the core names them, names every object has among them", () => {
    const sends = sent([calls({ provider: "mistral", role: "summarize" }), calls({ provider: "toString", role: "constructor" })])
    expect(sentRows(sends, holding(), OWN_ADDRESSES, NOW, null).map(({ to, what }) => ({ to, what }))).toEqual([
      { to: "mistral", what: "summarize" },
      { to: "toString", what: "constructor" }
    ])
  })

  it("says how much of a meeting's audio each channel sent, in digits as Usage says it, and in how many streams", () => {
    const sends = sent([], [streams({ channel: "microphone" }), streams({ channel: "system", streams: 1, audioMs: 3_723_000 })])
    expect(sentRows(sends, holding("deepgram.apiKey"), OWN_ADDRESSES, NOW, null)).toEqual([
      {
        to: "Deepgram",
        what: "Meeting audio from your microphone: 1:30",
        count: "2 streams",
        last: expect.stringMatching(SENT_TODAY),
        note: null
      },
      {
        to: "Deepgram",
        what: "Meeting audio from the other side: 1:02:03",
        count: "1 stream",
        last: expect.stringMatching(SENT_TODAY),
        note: null
      }
    ])
  })

  it("notes how many of a channel's streams were also sent names to listen for, and nothing of them where none was", () => {
    const notes = [1, 2, 0].map((keyterms) => sentRow(sent([], [streams({ streams: 2, keyterms })])).note)
    expect(notes).toEqual([
      "1 of these streams was also sent names to listen for, from your own terms and your sources.",
      "2 of these streams were also sent names to listen for, from your own terms and your sources.",
      null
    ])
  })

  it("is a row saying that nothing was sent for each provider whose key is saved and that was sent nothing, after the others", () => {
    const rows = sentRows(sent([calls()]), holding("openai.apiKey", "anthropic.apiKey", "deepgram.apiKey"), OWN_ADDRESSES, NOW, null)
    expect(rows.slice(1)).toEqual([
      { to: "Anthropic", what: NOTHING_SENT, count: null, last: null, note: null },
      { to: "Deepgram", what: NOTHING_SENT, count: null, last: null, note: null }
    ])
  })

  it("is no row for a provider that was sent nothing and whose key is not saved, and none at all while that is every provider", () => {
    expect(sentRows(sent([calls()]), holding(), OWN_ADDRESSES, NOW, null).map(({ to }) => to)).toEqual(["OpenAI"])
    expect(sentRows(sent([]), holding(), OWN_ADDRESSES, NOW, null)).toEqual([])
  })

  // The core records no address with a call or a stream, and the settings may have named another when those of a row went.
  it("notes on each row of a provider the host the settings now send its requests to, never its path, nor that those counted went there", () => {
    const settings = addresses(
      { openai: "https://llm-proxy.example.com/v1/openai", anthropic: "http://localhost:4000/anthropic" },
      { deepgram: "wss://stt-proxy.example.com/deepgram/stream" }
    )
    const sends = sent([calls({ role: "answer.fast", lastAt: at(2, 10) }), calls({ role: "embed" })], [streams({ keyterms: 1 })])
    const notes = sentRows(sends, holding("anthropic.apiKey"), settings, NOW, null).map(({ note }) => note)
    expect(notes).toEqual([
      "Kuroko's settings now send its requests to llm-proxy.example.com, not to OpenAI's own address. Those counted here may have gone to either.",
      "Kuroko's settings now send its requests to llm-proxy.example.com, not to OpenAI's own address. Those counted here may have gone to either.",
      "1 of these streams was also sent names to listen for, from your own terms and your sources. Kuroko's settings now send its requests to stt-proxy.example.com, not to Deepgram's own address. Those counted here may have gone to either.",
      "Kuroko's settings now send its requests to localhost:4000, not to Anthropic's own address."
    ])
    expect(notes.join("\n")).not.toMatch(/\/v1|\/openai|\/anthropic|\/deepgram|\/stream/)
  })

  it("says when the last of a row was sent as Meetings words a time: the day, then the time of day, by this machine's clock", () => {
    const lasts = [at(8, 14, 3), at(7, 9, 0), at(3, 16, 40)].map((lastAt) => sentRow(sent([calls({ lastAt })])).last)
    expect(lasts[0]).toMatch(SENT_TODAY)
    expect(lasts[1]).toMatch(/^Last sent: Yesterday, 9:00\sAM$/)
    expect(lasts[2]).toMatch(/^Last sent: Thursday, December 3, 4:40\sPM$/)
  })
})
