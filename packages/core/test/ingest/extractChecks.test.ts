import { EXTRACTION_DROP_REASONS, type ExtractionDropReason } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import type { ExtractContext, ExtractLine, FactEntry, ItemEntry, PersonEntry } from "../../src/ingest/extractContext"
import {
  checkStatements,
  MIN_QUOTE_CHARS,
  MOST_TOPIC_WORDS,
  type CheckedReply,
  type RecordedState,
  type StatementLookups
} from "../../src/ingest/extractChecks"
import type { ExtractedStatement } from "../../src/ingest/extractPrompt"
import { resolveDatePhrase, type DateReading } from "../../src/ledger/dates"
import { foldName } from "../../src/store/aliases"

// The Mac's time zone: a line written at 15:00 UTC on 2026-11-04 was written on a Wednesday there.
const ZONE = "America/New_York"
const WEDNESDAY = "2026-11-04"
const UNIT = { accountId: "acct-chat", source: "slack", unitKey: "thread:m1" }
const RAVI: PersonEntry = { id: "P1", principalId: "principal-ravi", name: "Ravi Menon", names: ["Ravi Menon", "Ravi", "ravi.m"] }
const INGRID: PersonEntry = { id: "P2", principalId: "principal-ingrid", name: "Ingrid Solberg", names: ["Ingrid Solberg", "Ingrid"] }
const KEYS_ITEM: ItemEntry = {
  id: "S1",
  entityId: "entity-ops-88",
  type: "issue",
  key: "OPS-88",
  title: "Rotate the signing keys",
  object: { accountId: "acct-tracker", source: "linear", objectId: "issue-88" }
}
const PULL: ItemEntry = {
  id: "S2",
  entityId: "entity-pr-41",
  type: "pull_request",
  key: "#41",
  title: null,
  object: { accountId: "acct-code", source: "github", objectId: "pr-41" }
}
// An item whose team ends its work in two states, neither of them named "done".
const RELEASE_ITEM: ItemEntry = {
  id: "S3",
  entityId: "entity-ops-90",
  type: "issue",
  key: "OPS-90",
  title: "Publish the client library",
  object: { accountId: "acct-tracker", source: "linear", objectId: "issue-90" }
}
const FACTS: FactEntry[] = [
  { id: "F1", item: "S1", predicate: "owner", text: "Ingrid Solberg", since: "2026-10-01" },
  { id: "F2", item: "S1", predicate: "status", text: "In Progress", since: "2026-10-02" },
  { id: "F3", item: "S2", predicate: "status", text: "open", since: "2026-10-03" }
]
const STATES: ReadonlyMap<string, RecordedState[]> = new Map([
  [
    KEYS_ITEM.entityId,
    [
      { key: "state-todo", name: "Todo", category: "todo" },
      { key: "state-progress", name: "In Progress", category: "started" },
      { key: "state-review", name: "In Review", category: "started" },
      { key: "state-done", name: "Done", category: "done" },
      { key: "state-canceled", name: "Canceled", category: "canceled" },
      { key: "state-triage", name: "Triage", category: "backlog" }
    ]
  ],
  [
    PULL.entityId,
    [
      { key: "open", name: "open", category: "started" },
      { key: "merged", name: "merged", category: "done" },
      { key: "closed", name: "closed", category: "canceled" }
    ]
  ],
  [
    RELEASE_ITEM.entityId,
    [
      { key: "state-released", name: "Released", category: "done" },
      { key: "state-verified", name: "Verified", category: "done" }
    ]
  ]
])
// Who each identity is now, and each person's one identity in an account and source.
const PEOPLE_OF: ReadonlyMap<string, string> = new Map([
  ["identity-ravi-chat", "principal-ravi"],
  ["identity-ingrid-chat", "principal-ingrid"]
])
const IDENTITIES: ReadonlyMap<string, string> = new Map([
  ["principal-ravi acct-tracker linear", "identity-ravi-tracker"],
  ["principal-ravi acct-code github", "identity-ravi-code"],
  ["principal-ingrid acct-tracker linear", "identity-ingrid-tracker"],
  ["principal-noor acct-tracker linear", "identity-noor-tracker"],
  ["principal-sam-ortiz acct-tracker linear", "identity-sam-ortiz-tracker"],
  ["principal-sam-lee acct-tracker linear", "identity-sam-lee-tracker"]
])
const NAMES_NOW: ReadonlyMap<string, string> = new Map([
  ["principal-ravi", "Ravi Menon"],
  ["principal-ingrid", "Ingrid Solberg"],
  ["principal-noor", "Noor Haddad"]
])
// Every name the lookup of names knows, by the person it names: a given name two people go by names neither.
const NAMED: readonly (readonly [string, string])[] = [
  ["Noor Haddad", "principal-noor"],
  ["Noor", "principal-noor"],
  ["Sam Ortiz", "principal-sam-ortiz"],
  ["Sam", "principal-sam-ortiz"],
  ["Sam Lee", "principal-sam-lee"],
  ["Sam", "principal-sam-lee"]
]

const LOOKUPS: StatementLookups = {
  personNamed(name) {
    const people = new Set(NAMED.filter(([named]) => foldName(named) === foldName(name)).map(([, principalId]) => principalId))
    const [only, other] = people
    return other === undefined ? only : undefined
  },
  personName: (principalId) => NAMES_NOW.get(principalId) ?? null,
  principalOf: (identityId) => PEOPLE_OF.get(identityId),
  identityIn: (principalId, item) => IDENTITIES.get(`${principalId} ${item.object.accountId} ${item.object.source}`),
  statesOf: (item) => STATES.get(item.entityId) ?? [],
  readDate: (phrase, at) => resolveDatePhrase(phrase, { at: Date.parse(at), timeZone: ZONE, direction: "future" })
}

// What a statement holds when nothing in it is the matter of a test: OPS-88 is done, as line 1 says.
const STATEMENT: ExtractedStatement = {
  line: 1,
  quote: "OPS-88 is done",
  basis: "The key rotation is done.",
  speech_act: "states",
  subject: "S1",
  new_topic: "",
  predicate: "status",
  value: "done",
  person: "",
  date_phrase: "",
  date_iso: "",
  since_phrase: "",
  since_iso: "",
  replaces: ""
}
const NONE_DROPPED = Object.fromEntries(EXTRACTION_DROP_REASONS.map((reason) => [reason, 0]))

/** A line written on the Wednesday, by Ravi through his chat identity unless another writer is named. */
function written(n: number, text: string, authorIdentityId: string | null = "identity-ravi-chat"): ExtractLine {
  const by = authorIdentityId === "identity-ingrid-chat" ? "Ingrid Solberg" : authorIdentityId === null ? "Someone" : "Ravi Menon"
  const at = `${WEDNESDAY}T15:00:00.000Z`
  return { n, objectId: `message-${n}`, eventSeq: 100 + n, offset: 0, text, at, day: WEDNESDAY, by, authorIdentityId, spoken: false }
}

/** A line of a kept meeting said on the Wednesday, on the microphone ("You") or on system audio ("Them"). */
function spoken(n: number, text: string, by: "You" | "Them"): ExtractLine {
  return { ...written(n, text, null), objectId: `segment-${n}`, by, spoken: true }
}

/** A unit of these lines, told of the two people, the three items and their open facts. */
function contextOf(lines: readonly ExtractLine[]): ExtractContext {
  return {
    unit: UNIT,
    kind: lines.some((line) => line.spoken) ? "meeting" : "thread",
    title: "#platform: keys",
    memberEventIds: lines.map((line) => `event-${line.eventSeq}`),
    lines: [...lines],
    before: [],
    people: [RAVI, INGRID],
    items: [KEYS_ITEM, PULL, RELEASE_ITEM],
    facts: FACTS,
    sent: []
  }
}

/** The checks of these statements against a unit of these lines. */
function checked(lines: readonly ExtractLine[], statements: readonly Partial<ExtractedStatement>[]): CheckedReply {
  return checkStatements({ claims: statements.map((statement) => ({ ...STATEMENT, ...statement })) }, contextOf(lines), LOOKUPS)
}

/** Each statement checked alone on the one line: the check it was dropped by, or "passed". */
function outcomes(text: string, statements: readonly Partial<ExtractedStatement>[], line = written(1, text)): string[] {
  return statements.map((statement) => {
    const { passed, dropped } = checked([line], [statement])
    const [reason, other] = EXTRACTION_DROP_REASONS.filter((name) => dropped[name] > 0)
    if (other !== undefined || (reason !== undefined) === (passed.length === 1)) throw new Error("one statement passed and was dropped")
    return reason ?? "passed"
  })
}

/** What the one statement that passed says, as code read it. */
function passedOne(lines: readonly ExtractLine[], statement: Partial<ExtractedStatement>) {
  const { passed, dropped } = checked(lines, [statement])
  expect(dropped).toEqual(NONE_DROPPED)
  const [only] = passed
  if (only === undefined || passed.length !== 1) throw new Error(`${passed.length} statements passed`)
  return only
}

/** A decision on a question no known item covers, whose sentence is its quote. */
function decided(quote: string): Partial<ExtractedStatement> {
  return { quote, speech_act: "decides", subject: "new", new_topic: "What did the team settle?", predicate: "decision", value: quote }
}

/** A due date of OPS-88 the model read out of the line, with the day it gave. */
function due(quote: string, datePhrase: string, dateIso: string): Partial<ExtractedStatement> {
  return { quote, predicate: "due_date", value: datePhrase, date_phrase: datePhrase, date_iso: dateIso }
}

/** An owner of an item the model read out of the line. */
function owned(quote: string, person: string, value: string, subject = "S1"): Partial<ExtractedStatement> {
  return { quote, predicate: "owner", person, value, subject }
}

describe("checkStatements, the quote", () => {
  test(`keeps a quote of ${MIN_QUOTE_CHARS} characters and drops one of ${MIN_QUOTE_CHARS - 1}`, () => {
    expect("all done".length).toBe(MIN_QUOTE_CHARS)
    expect(outcomes("OPS-88: all done", [{ quote: "all done" }])).toEqual(["passed"])
    expect(passedOne([written(1, "OPS-88: all done")], { quote: "all done" }).quote).toEqual({ start: 8, end: 16 })
    expect(outcomes("OPS-88 is done", [{ quote: "is done" }])).toEqual(["quote"])
  })

  test("counts the quote's span in its line, not the marks and spaces around what the model copied", () => {
    expect(outcomes("OPS-88: all done", [{ quote: ' "all done." ' }])).toEqual(["passed"])
    expect(outcomes("OPS-88 is done", [{ quote: ' "is done." ' }])).toEqual(["quote"])
  })

  test("drops a quote its line holds twice, and one it does not hold", () => {
    expect(outcomes("it is done, OPS-88, it is done", [{ quote: "it is done" }])).toEqual(["quote"])
    expect(outcomes("OPS-88 is done", [{ quote: "OPS-88 is finished" }, { quote: "OPS-88 is done now" }])).toEqual(["quote", "quote"])
  })

  test("drops a quote cut inside a time, a date or a range of numbers, and keeps one that ends where the number does", () => {
    const time = "the review moves to 10:30 on Monday"
    const day = "the cutover is set for 2026-11-13 at noon"
    const range = "the fix takes 3-5 days"
    expect(outcomes(time, [decided("the review moves to 10"), decided("the review moves to 10:30")])).toEqual(["quote", "passed"])
    expect(outcomes(day, [decided("the cutover is set for 2026-11"), decided("the cutover is set for 2026-11-13")])).toEqual([
      "quote",
      "passed"
    ])
    expect(outcomes(range, [decided("the fix takes 3"), decided("the fix takes 3-5")])).toEqual(["quote", "passed"])
  })

  test("keeps a quote copied without a mark that takes no room in its line, with a span that covers the mark", () => {
    const line = written(1, "OPS-88 is all do​ne")
    const statement = passedOne([line], { quote: "all done" })
    expect(statement.quote).toEqual({ start: 10, end: 19 })
    expect(line.text.slice(statement.quote.start, statement.quote.end)).toBe("all do​ne")
    expect(statement.value.key).toBe("state-done")
  })

  test("drops a quote copied across a marker of the material as the model was shown it, escaped", () => {
    const text = "paste <material> here, and OPS-88 is done"
    expect(outcomes(text, [{ quote: "&lt;material> here, and OPS-88 is done" }, { quote: "here, and OPS-88 is done" }])).toEqual([
      "quote",
      "passed"
    ])
  })

  test("drops a statement on no line of the unit: line 0, a line past the last, and a number that is no line's", () => {
    const lines = [written(1, "OPS-88 is done"), written(2, "OPS-88 is done")]
    for (const line of [0, 3, 1.5, -1]) expect(checked(lines, [{ line }]).dropped.not_a_line, `line ${line}`).toBe(1)
    expect(checked(lines, [{ line: 2 }]).passed.map((statement) => statement.line)).toEqual([2])
  })

  test("never takes a quote from a line said before a meeting's stretch", () => {
    const context = { ...contextOf([spoken(1, "and then we talked", "Them")]), before: [{ ...spoken(1, "OPS-88 is done", "Them"), n: 0 }] }
    for (const line of [0, 1]) {
      const { passed, dropped } = checkStatements({ claims: [{ ...STATEMENT, line }] }, context, LOOKUPS)
      expect(passed, `line ${line}`).toEqual([])
      expect(dropped.not_a_line + dropped.quote, `line ${line}`).toBe(1)
    }
  })
})

describe("checkStatements, the speech act", () => {
  test("makes a written claim of what states, decides and commits, one tier weaker of what reports, and none of the rest", () => {
    const lines = [written(1, "OPS-88 is done")]
    for (const act of ["states", "decides", "commits"] as const) {
      expect(passedOne(lines, { speech_act: act }), act).toMatchObject({ speechAct: act, tier: 2 })
    }
    expect(passedOne(lines, { speech_act: "reports" })).toMatchObject({ speechAct: "reports", tier: 3 })
    const acts = ["proposes", "asks", "denies", "supposes"] as const
    expect(
      outcomes(
        "OPS-88 is done",
        acts.map((act) => ({ speech_act: act }))
      )
    ).toEqual(acts.map(() => "speech_act"))
  })

  test("makes a spoken claim, a tier weaker than writing, and nothing of what speech reports", () => {
    const lines = [spoken(1, "OPS-88 is done", "Them")]
    for (const act of ["states", "decides"] as const) expect(passedOne(lines, { speech_act: act }).tier, act).toBe(3)
    expect(outcomes("OPS-88 is done", [{ speech_act: "reports" }], spoken(1, "OPS-88 is done", "You"))).toEqual(["speech_act"])
    expect(outcomes("OPS-88 is done", [{ speech_act: "reports" }], lines[0])).toEqual(["speech_act"])
  })
})

describe("checkStatements, the subject", () => {
  test("takes an item handed out by its id, and drops any other subject of an item's property", () => {
    expect(passedOne([written(1, "OPS-88 is done")], {}).subject).toEqual({ item: KEYS_ITEM })
    const subjects = ["S9", "OPS-88", "s1", "", "new"]
    expect(
      outcomes(
        "OPS-88 is done",
        subjects.map((subject) => ({ subject }))
      )
    ).toEqual(subjects.map(() => "subject"))
  })

  test("drops an owner said of a new question", () => {
    const statement = owned("Ravi owns OPS-88 now", "P1", "Ravi", "new")
    expect(outcomes("Ravi owns OPS-88 now", [{ ...statement, new_topic: "Who owns the rotation?" }])).toEqual(["subject"])
  })

  test(`keeps a decision on a new question of ${MOST_TOPIC_WORDS} words, and drops one of ${MOST_TOPIC_WORDS + 1} or of none`, () => {
    const twelve = "Which region does the team keep the backup of the index in?"
    const thirteen = "Which region does the team keep the second backup of the index in?"
    expect(twelve.split(" ")).toHaveLength(MOST_TOPIC_WORDS)
    expect(thirteen.split(" ")).toHaveLength(MOST_TOPIC_WORDS + 1)
    const quote = "we keep 4 shards in the east"
    const text = `Agreed: ${quote}`
    expect(passedOne([written(1, text)], { ...decided(quote), new_topic: twelve }).subject).toEqual({ question: twelve })
    const topics = [thirteen, "", "  ", "? !"]
    expect(
      outcomes(
        text,
        topics.map((topic) => ({ ...decided(quote), new_topic: topic }))
      )
    ).toEqual(topics.map(() => "subject"))
  })

  test("keeps the item of a decision given both an item and a question, and leaves the question", () => {
    const quote = "we keep 4 shards for OPS-88"
    const statement = passedOne([written(1, quote)], { ...decided(quote), subject: "S1", new_topic: "How many shards?" })
    expect(statement.subject).toEqual({ item: KEYS_ITEM })
  })
})

describe("checkStatements, the owner", () => {
  test("takes a person handed out whose name stands in the quote, by the words that name them and the identity in the item's account", () => {
    const statement = passedOne([written(1, "Ravi owns OPS-88 now", "identity-ingrid-chat")], owned("Ravi owns OPS-88 now", "P1", "Ravi"))
    expect(statement.value).toEqual({ kind: "identity", key: "identity-ravi-tracker", text: "Ravi", category: null, shown: "Ravi Menon" })
    const handle = passedOne([written(1, "ask ravi.m, OPS-88 is his now")], owned("ask ravi.m, OPS-88 is his now", "P1", "ravi.m"))
    expect(handle.value.text).toBe("ravi.m")
    const pull = passedOne([written(1, "#41 goes to Ravi Menon")], owned("#41 goes to Ravi Menon", "P1", "Ravi Menon", "S2"))
    expect(pull.value).toMatchObject({ key: "identity-ravi-code", text: "Ravi Menon" })
  })

  test("drops a person handed out whose names stand nowhere in the quote as whole words, and an id never handed out", () => {
    const text = "Ravioli owns OPS-88 now, he says"
    expect(outcomes(text, [owned(text, "P1", "Ravi"), owned(text, "P7", "Ravi"), owned(text, "P2", "Ingrid")])).toEqual([
      "owner",
      "owner",
      "owner"
    ])
    expect(outcomes("Noor owns OPS-88 now", [owned("Noor owns OPS-88 now", "P7", "Noor")])).toEqual(["owner"])
  })

  test("takes a person no id was given for by a name the lookup gives one person for, in the quote's own words", () => {
    const text = "NOOR owns OPS-88 from today"
    const statement = passedOne([written(1, text)], owned(text, "", "Noor"))
    expect(statement.value).toEqual({ kind: "identity", key: "identity-noor-tracker", text: "NOOR", category: null, shown: "Noor Haddad" })
  })

  test("drops a name two people go by, a name that is not in the quote, and a name no one goes by", () => {
    const text = "Sam owns OPS-88 now, not Noor"
    expect(outcomes(text, [owned(text, "", "Sam"), owned("Sam owns OPS-88 now", "", "Noor Haddad"), owned(text, "", "now")])).toEqual([
      "owner",
      "owner",
      "owner"
    ])
  })

  test("drops a person with no identity in the item's own account", () => {
    const text = "Ingrid has #41 now"
    expect(outcomes(text, [owned(text, "P2", "Ingrid", "S2"), owned(text, "P2", "Ingrid", "S1")])).toEqual(["owner", "passed"])
  })

  test("takes the writer who takes an item on, with no words of the quote, and drops a commitment of anyone else", () => {
    const text = "I'll take OPS-88 then"
    const commits = { ...owned(text, "P1", ""), speech_act: "commits" } as const
    const statement = passedOne([written(1, text)], commits)
    expect(statement.value).toEqual({ kind: "identity", key: "identity-ravi-tracker", text: "", category: null, shown: "Ravi Menon" })
    expect(statement.speechAct).toBe("commits")
    expect(
      outcomes(text, [
        { ...commits, person: "P2" },
        { ...commits, person: "" }
      ])
    ).toEqual(["owner", "owner"])
    expect(outcomes(text, [commits], written(1, text, "identity-ingrid-chat"))).toEqual(["owner"])
    expect(outcomes(text, [commits], written(1, text, null))).toEqual(["owner"])
  })

  test("drops whatever a meeting commits to, on either channel: nothing records who the user is", () => {
    const text = "I'll take OPS-88 by Friday"
    const commits = { speech_act: "commits", quote: text } as const
    for (const by of ["You", "Them"] as const) {
      const line = spoken(1, text, by)
      expect(outcomes(text, [{ ...commits, ...owned(text, "P1", "") }], line), by).toEqual(["owner"])
      expect(outcomes(text, [{ ...commits, ...due(text, "Friday", "2026-11-06") }], line), by).toEqual(["owner"])
      expect(outcomes(text, [{ ...due(text, "Friday", "2026-11-06") }], line), by).toEqual(["passed"])
    }
  })
})

describe("checkStatements, the due date", () => {
  test("keeps a day that code reads from the quote's words and the model gave too, and drops one it gave otherwise", () => {
    const text = "OPS-88 ships by Friday"
    const statement = passedOne([written(1, text)], due(text, "Friday", "2026-11-06"))
    expect(statement.value).toEqual({ kind: "date", key: "2026-11-06", text: "2026-11-06", category: null, shown: "2026-11-06" })
    expect(outcomes(text, [due(text, "Friday", "2026-11-13"), due(text, "Friday", "")])).toEqual(["due_date", "due_date"])
  })

  test("reads the words of the line, not the model's spelling of them", () => {
    const text = "OPS-88 is due 11/13"
    expect(resolveDatePhrase("11/13", { at: Date.parse(`${WEDNESDAY}T15:00:00.000Z`), timeZone: ZONE, direction: "future" })).toEqual({
      kind: "day",
      day: "2026-11-13"
    })
    expect(LOOKUPS.readDate("11 13", `${WEDNESDAY}T15:00:00.000Z`)).not.toEqual({ kind: "day", day: "2026-11-13" })
    expect(outcomes(text, [due(text, "11 13", "2026-11-13"), due(text, "11/13", "2026-11-13")])).toEqual(["passed", "passed"])
  })

  test("drops words that name no day, whatever day the model gave", () => {
    const cases: [string, string, string, DateReading["kind"]][] = [
      ["OPS-88 was due Nov 3", "Nov 3", "2026-11-03", "no-day"],
      ["OPS-88 ships 12am Friday", "12am Friday", "2026-11-06", "no-day"],
      ["OPS-88 ships Friday at 00:00", "Friday at 00:00", "2026-11-06", "no-day"],
      ["OPS-88 ships every Friday", "every Friday", "2026-11-06", "unread"],
      ["OPS-88 ships not before Friday", "not before Friday", "2026-11-06", "unread"],
      ["OPS-88 ships Feb 30", "Feb 30", "2027-03-02", "unread"]
    ]
    for (const [text, phrase, day, kind] of cases) {
      expect(LOOKUPS.readDate(phrase, `${WEDNESDAY}T15:00:00.000Z`).kind, phrase).toBe(kind)
      expect(outcomes(text, [due(text, phrase, day)]), phrase).toEqual(["due_date"])
    }
  })

  test("drops a date phrase that does not stand in the quote as whole words, and none at all", () => {
    const text = "OPS-88 ships by Friday, or Fridays after"
    expect(outcomes(text, [due("OPS-88 ships by Friday", "Monday", "2026-11-09"), due(text, "", "2026-11-06")])).toEqual([
      "due_date",
      "due_date"
    ])
    expect(outcomes("OPS-88 ships on Fridays", [due("OPS-88 ships on Fridays", "Friday", "2026-11-06")])).toEqual(["due_date"])
  })

  test("reads a date phrase the line writes with a mark that takes no room, as the model was shown it", () => {
    const text = "OPS-88 ships by Fri\u200Bday"
    const statement = passedOne([written(1, text)], due("OPS-88 ships by Friday", "Friday", "2026-11-06"))
    expect(statement.value.key).toBe("2026-11-06")
  })
})

describe("checkStatements, the decision", () => {
  test("keeps a sentence whose numbers and names all stand in the quote, and drops one that adds a number or a name", () => {
    const text = "Agreed with Noor: we keep 4 shards"
    const quote = "Agreed with Noor: we keep 4 shards"
    const kept = passedOne([written(1, text)], { ...decided(quote), value: "Noor agreed to keep 4 shards" })
    expect(kept.value).toEqual({
      kind: "text",
      key: "noor agreed to keep 4 shards",
      text: "Noor agreed to keep 4 shards",
      category: null,
      shown: "Noor agreed to keep 4 shards"
    })
    const values = ["we keep 5 shards", "we keep 4 shards, Ravi said", "", " . "]
    expect(
      outcomes(
        text,
        values.map((value) => ({ ...decided(quote), value }))
      )
    ).toEqual(values.map(() => "decision_words"))
  })

  test("holds a sentence to its quote as the model was shown it, without the marks that take no room", () => {
    const text = "Agreed with No\u200Bor: we keep 4\u200B0 shards"
    const quote = "Agreed with Noor: we keep 40 shards"
    expect(passedOne([written(1, text)], { ...decided(quote), value: "Noor agreed to keep 40 shards" }).value.text).toBe(
      "Noor agreed to keep 40 shards"
    )
  })
})

describe("checkStatements, the status", () => {
  test("maps a status the quote says to the item's own state of that name", () => {
    const text = "OPS-88 is in review"
    const statement = passedOne([written(1, text)], { quote: text, value: "In Review" })
    expect(statement.value).toEqual({ kind: "category", key: "state-review", text: "In Review", category: "started", shown: "started" })
  })

  test("maps the words of an ended state to the one state of its category, and drops them where two are recorded", () => {
    expect(passedOne([written(1, "OPS-88 is merged")], { quote: "OPS-88 is merged", value: "merged" }).value).toMatchObject({
      key: "state-done",
      text: "Done",
      category: "done"
    })
    const cancelled = passedOne([written(1, "OPS-88 was cancelled")], { quote: "OPS-88 was cancelled", value: "cancelled" })
    expect(cancelled.value.key).toBe("state-canceled")
    expect(passedOne([written(1, "#41 is done")], { quote: "#41 is done", value: "done", subject: "S2" }).value.key).toBe("merged")
    expect(outcomes("OPS-90 is done", [{ quote: "OPS-90 is done", value: "done", subject: "S3" }])).toEqual(["status"])
  })

  test("drops a state the item has no state for, a word that is no status, and a status the quote does not say", () => {
    const blocked = "OPS-88 is blocked"
    expect(outcomes(blocked, [{ quote: blocked, value: "blocked" }])).toEqual(["status"])
    expect(outcomes("OPS-88 is wrapped up", [{ quote: "OPS-88 is wrapped up", value: "wrapped up" }])).toEqual(["status"])
    expect(outcomes("OPS-88 is in triage", [{ quote: "OPS-88 is in triage", value: "triage" }])).toEqual(["status"])
    expect(outcomes("we finished OPS-88", [{ quote: "we finished OPS-88", value: "done" }])).toEqual(["status"])
    expect(outcomes("OPS-88 is undone", [{ quote: "OPS-88 is undone", value: "done" }])).toEqual(["status"])
  })
})

describe("checkStatements, what an open fact is said to give way to", () => {
  test("keeps an open fact of the same item and property, and none of another property, another item or no fact", () => {
    const lines = [written(1, "OPS-88 is done")]
    expect(passedOne(lines, { replaces: "F2" }).replaces).toEqual(FACTS[1])
    for (const replaces of ["F1", "F3", "F9", "S1", ""]) expect(passedOne(lines, { replaces }).replaces, replaces).toBeNull()
  })
})

describe("checkStatements, the reply", () => {
  test("counts a statement the reply already gave as a duplicate, and the same words of two items as two", () => {
    const text = "OPS-88 and #41 are both done"
    const { passed, dropped } = checked(
      [written(1, text)],
      [
        { quote: text, subject: "S1" },
        { quote: ` ${text}.`, subject: "S1", value: "Done", basis: "It is said again." },
        { quote: text, subject: "S2" }
      ]
    )
    expect(passed.map(({ subject, value }) => ["item" in subject ? subject.item.id : null, value.key])).toEqual([
      ["S1", "state-done"],
      ["S2", "merged"]
    ])
    expect(dropped).toEqual({ ...NONE_DROPPED, duplicate: 1 })
  })

  test("passes one owner of two items in the same words and the same identity twice", () => {
    const text = "Ravi owns OPS-88 and OPS-90 now"
    const { passed, dropped } = checked([written(1, text)], [owned(text, "P1", "Ravi", "S1"), owned(text, "P1", "Ravi", "S3")])
    expect(passed.map(({ subject, value }) => ["item" in subject ? subject.item.id : null, value.key])).toEqual([
      ["S1", "identity-ravi-tracker"],
      ["S3", "identity-ravi-tracker"]
    ])
    expect(dropped).toEqual(NONE_DROPPED)
  })

  test("counts a statement under the first check it fails", () => {
    const failing: [Partial<ExtractedStatement>, ExtractionDropReason][] = [
      [{ line: 2, quote: "nowhere", speech_act: "asks", subject: "S9" }, "not_a_line"],
      [{ quote: "nowhere", speech_act: "asks", subject: "S9" }, "quote"],
      [{ speech_act: "asks", subject: "S9", value: "blocked" }, "speech_act"],
      [{ subject: "S9", value: "blocked" }, "subject"],
      [{ predicate: "owner", person: "P7" }, "owner"],
      [{ predicate: "due_date", date_phrase: "Friday" }, "due_date"],
      [{ predicate: "decision", value: "we keep 9 shards" }, "decision_words"],
      [{ value: "blocked" }, "status"]
    ]
    expect(
      outcomes(
        "OPS-88 is done",
        failing.map(([statement]) => statement)
      )
    ).toEqual(failing.map(([, reason]) => reason))
  })

  test("keeps the reply's order, and counts every statement once, as passed or under one reason", () => {
    const lines = [written(1, "OPS-88 is done"), written(2, "Noor owns #41 now"), written(3, "OPS-88 ships by Friday")]
    const statements: Partial<ExtractedStatement>[] = [
      { line: 3, ...due("OPS-88 ships by Friday", "Friday", "2026-11-06") },
      { line: 2, quote: "maybe" },
      { line: 2, ...owned("Noor owns #41 now", "", "Noor", "S2") },
      { line: 1 },
      { line: 2, ...owned("Noor owns #41 now", "", "Noor", "S1") },
      { line: 1, speech_act: "supposes" },
      { line: 1 }
    ]
    const { passed, dropped } = checked(lines, statements)
    expect(passed.map(({ line, predicate }) => [line, predicate])).toEqual([
      [3, "due_date"],
      [1, "status"],
      [2, "owner"]
    ])
    expect(dropped).toEqual({ ...NONE_DROPPED, quote: 1, owner: 1, speech_act: 1, duplicate: 1 })
    expect(Object.values(dropped).reduce((sum, count) => sum + count, passed.length)).toBe(statements.length)
  })

  test("passes nothing of an empty reply", () => {
    expect(checkStatements({ claims: [] }, contextOf([written(1, "OPS-88 is done")]), LOOKUPS)).toEqual({
      passed: [],
      dropped: NONE_DROPPED
    })
  })
})
