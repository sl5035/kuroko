import { EXTRACTION_DROP_REASONS, type ExtractionDropReason } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import {
  paragraphsOf,
  type DecisionEntry,
  type ExtractContext,
  type ExtractLine,
  type FactEntry,
  type ItemEntry,
  type PersonEntry
} from "../../src/ingest/extractContext"
import {
  checkStatements,
  claimsOf,
  MIN_QUOTE_CHARS,
  MOST_TOPIC_WORDS,
  STORED_PREDICATES,
  type CheckedReply,
  type PassedStatement,
  type RecordedState,
  type StatementLookups
} from "../../src/ingest/extractChecks"
import type { ExtractedStatement, SpeechAct } from "../../src/ingest/extractPrompt"
import { resolveDatePhrase, type DateReading } from "../../src/ledger/dates"
import { extractedClaimIdOf, extractionDerivationIdOf } from "../../src/ledger/ids"
import { foldName } from "../../src/store/aliases"
import { insertClaim, objectClaims, type NewClaim } from "../../src/store/claims"
import { upsertEntity } from "../../src/store/entities"
import { connect, openBench } from "./support"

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
const SHARDS: DecisionEntry = {
  id: "D1",
  topicId: "topic-shards",
  question: "How many shards does the index keep?",
  text: "we keep 4 shards",
  state: "decided",
  since: "2026-10-05",
  object: { accountId: "acct-docs", source: "notion", objectId: "page-index" }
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
  ["Sam", "principal-sam-lee"],
  ["noor.h", "principal-noor"]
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

/** A unit of these lines, told of the two people, the three items, their open facts and, where they were looked up, the decisions on record. */
function contextOf(lines: readonly ExtractLine[], decisions: DecisionEntry[] | null = null): ExtractContext {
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
    sent: [],
    decisions
  }
}

/** The checks of these statements against a unit of these lines, shown these decisions on record. */
function checked(
  lines: readonly ExtractLine[],
  statements: readonly Partial<ExtractedStatement>[],
  decisions: DecisionEntry[] | null = null
): CheckedReply {
  return checkStatements({ claims: statements.map((statement) => ({ ...STATEMENT, ...statement })) }, contextOf(lines, decisions), LOOKUPS)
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

  test("takes a decision on record handed out by its id as the subject of a decision, and leaves the question it was given", () => {
    const quote = "let's go to 8 shards"
    const { passed, dropped } = checked([written(1, quote)], [{ ...decided(quote), subject: "D1" }], [SHARDS])

    expect(dropped).toEqual(NONE_DROPPED)
    expect(passed.map(({ subject }) => subject)).toEqual([{ decision: SHARDS }])
  })

  test("drops a decision on record as the subject of an item's property, and an id of one never handed out", () => {
    const quote = "OPS-88 is done"
    const statements = [{ subject: "D1" }, { ...decided("go to 8 shards"), subject: "D2", new_topic: "" }]
    const { passed, dropped } = checked([written(1, `${quote}, and we go to 8 shards`)], statements, [SHARDS])

    expect(passed).toEqual([])
    expect(dropped).toEqual({ ...NONE_DROPPED, subject: 2 })
  })

  test("counts two decisions with the same words on one decision on record once", () => {
    const quote = "let's go to 8 shards"
    const { passed, dropped } = checked(
      [written(1, quote)],
      [
        { ...decided(quote), subject: "D1" },
        { ...decided(quote), subject: "D1" }
      ],
      [SHARDS]
    )

    expect(passed).toHaveLength(1)
    expect(Object.values(dropped).reduce((sum, n) => sum + n, 0)).toBe(1)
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

  test("takes, of two of the person's names as long as each other in the quote, the earlier for the words that name them", () => {
    const quote = "Ravs, that is Ravi, owns OPS-88"
    const raviAlsoRavs: PersonEntry = { ...RAVI, names: ["Ravi Menon", "Ravi", "Ravs"] }
    const context = { ...contextOf([written(1, quote)]), people: [raviAlsoRavs, INGRID] }
    const { passed, dropped } = checkStatements({ claims: [{ ...STATEMENT, ...owned(quote, "P1", "Ravi") }] }, context, LOOKUPS)
    expect(dropped).toEqual(NONE_DROPPED)
    expect(passed.map(({ value }) => value.text)).toEqual(["Ravs"])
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

  test("passes two owners of one item in the same words as two statements", () => {
    const text = "Ravi and Ingrid own OPS-88 now"
    const { passed, dropped } = checked([written(1, text)], [owned(text, "P1", "Ravi"), owned(text, "P2", "Ingrid")])
    expect(passed.map(({ value }) => value.key)).toEqual(["identity-ravi-tracker", "identity-ingrid-tracker"])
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

// The name the tests give the reading their claims are made in, and a unit of a document in a workspace of notes.
const DERIVATION = "derivation-of-the-reading"
const DOCUMENT_UNIT = { accountId: "acct-notes", source: "notion", unitKey: "doc:doc-keys" }
// A paragraph of 118 characters, so that the paragraph after it begins at the 120th character of the document's text.
const FIRST_PARAGRAPH =
  "Keys of the payments service rotate first, then the rest in the order the platform team publishes before each quarter."

/** What passes the checks of these statements in a unit. */
function passedIn(context: ExtractContext, statements: readonly Partial<ExtractedStatement>[]): PassedStatement[] {
  return checkStatements({ claims: statements.map((statement) => ({ ...STATEMENT, ...statement })) }, context, LOOKUPS).passed
}

/** The claims made of what passes the checks of these statements in a unit, each owner's held first to the words of its quote. */
function claimed(context: ExtractContext, statements: readonly Partial<ExtractedStatement>[], derivationId = DERIVATION): NewClaim[] {
  const claims = claimsOf(passedIn(context, statements), context, derivationId)
  for (const claim of claims.filter(({ predicate }) => predicate === "owner")) {
    expect(claim.valueText === "" || quoteOf(context, claim)?.includes(claim.valueText), claim.valueText).toBe(true)
  }
  return claims
}

/** A claim's quote as its line writes it: the words of its version's text it stands at. */
function quoteOf(context: ExtractContext, { objectId, eventSeq, quote }: NewClaim): string | undefined {
  if (quote === null) return undefined
  const line = context.lines.find(
    (each) =>
      each.objectId === objectId && each.eventSeq === eventSeq && each.offset <= quote.start && quote.end <= each.offset + each.text.length
  )
  return line?.text.slice(quote.start - line.offset, quote.end - line.offset)
}

/** The lines of a document's text, as the extraction model numbers them, in its one stored version. */
function documentLines(text: string): ExtractLine[] {
  return paragraphsOf(text).map((paragraph, index) => ({
    ...written(index + 1, paragraph.text, null),
    objectId: "doc-keys",
    eventSeq: 300,
    offset: paragraph.offset
  }))
}

describe("claimsOf", () => {
  test("makes an owner's claim of the message it was read from, naming the identity in the item's own account by the quote's words", () => {
    const line = written(1, "Update: ask ravi.m, OPS-88 is his now", "identity-ingrid-chat")
    const quote = "ask ravi.m, OPS-88 is his now"
    const name = { ...UNIT, objectId: "message-1", subjectId: "entity-ops-88", predicate: "owner", valueKey: "identity-ravi-tracker" }
    expect(claimed(contextOf([line]), [owned(quote, "P1", "ravi.m")])).toEqual([
      {
        id: extractedClaimIdOf({ ...name, effectiveFrom: line.at, quoteStart: 8, quoteEnd: 37 }),
        accountId: "acct-chat",
        source: "slack",
        objectId: "message-1",
        eventSeq: 101,
        ordinal: 8,
        subjectId: "entity-ops-88",
        predicate: "owner",
        op: "set",
        valueKind: "identity",
        valueKey: "identity-ravi-tracker",
        valueText: "ravi.m",
        valueCategory: null,
        effectiveFrom: line.at,
        effectiveBasis: "stated",
        assertedAt: line.at,
        actorIdentityId: "identity-ingrid-chat",
        tier: 2,
        method: "llm",
        quote: { speechAct: "states", start: 8, end: 8 + quote.length },
        derivationId: DERIVATION
      }
    ])
  })

  test("holds an owner the quote names by words that are not their name now to exactly those words", () => {
    // The lookup of names knows the handle; no line tells of its person, whose name now is the one another account gives her.
    const text = "noor.h owns OPS-88 now"
    const context = contextOf([written(1, text)])
    const passed = passedIn(context, [owned(text, "", "noor.h")])
    expect(context.people.map(({ principalId }) => principalId)).not.toContain("principal-noor")
    expect(passed.map(({ value }) => value.shown)).toEqual(["Noor Haddad"])
    expect(claimsOf(passed, context, DERIVATION).map(({ valueKey, valueText }) => [valueKey, valueText])).toEqual([
      ["identity-noor-tracker", "noor.h"]
    ])
  })

  test("stores as an owner's words none, or words its quote holds as the line writes them, however the person was named", () => {
    const lines = [
      written(1, "Ravi owns OPS-88 now", "identity-ingrid-chat"),
      written(2, "ask RAVI.M, #41 is his now"),
      written(3, "I'll take OPS-90 then"),
      written(4, "NOOR owns OPS-88 from today"),
      written(5, "noor.h owns OPS-90 now"),
      written(6, "Ingrid  Solberg has OPS-88")
    ]
    const context = contextOf(lines)
    const claims = claimed(context, [
      { line: 1, ...owned("Ravi owns OPS-88 now", "P1", "Ravi") },
      { line: 2, ...owned("ask RAVI.M, #41 is his now", "P1", "ravi.m", "S2") },
      { line: 3, ...owned("I'll take OPS-90 then", "P1", "Ravi Menon", "S3"), speech_act: "commits" },
      { line: 4, ...owned("NOOR owns OPS-88 from today", "", "Noor") },
      { line: 5, ...owned("noor.h owns OPS-90 now", "", "noor.h", "S3") },
      { line: 6, ...owned("Ingrid Solberg has OPS-88", "P2", "Ingrid Solberg") }
    ])
    expect(claims.map(({ valueKey, valueText }) => [valueKey, valueText])).toEqual([
      ["identity-ravi-tracker", "Ravi"],
      ["identity-ravi-code", "RAVI.M"],
      ["identity-ravi-tracker", ""],
      ["identity-noor-tracker", "NOOR"],
      ["identity-noor-tracker", "noor.h"],
      ["identity-ingrid-tracker", "Ingrid  Solberg"]
    ])
    expect(claims.map((claim) => claim.valueText === "" || quoteOf(context, claim)?.includes(claim.valueText))).toEqual(
      lines.map(() => true)
    )
  })

  test("makes a status's claim of the item's own state: its key, its name and its category", () => {
    const lines = [written(1, "OPS-88 is in review now"), written(2, "#41 was merged this morning")]
    expect(
      claimed(contextOf(lines), [
        { line: 1, quote: "OPS-88 is in review now", value: "in review" },
        { line: 2, quote: "#41 was merged this morning", subject: "S2", value: "merged" }
      ])
    ).toMatchObject([
      {
        subjectId: "entity-ops-88",
        predicate: "status",
        valueKind: "category",
        valueKey: "state-review",
        valueText: "In Review",
        valueCategory: "started"
      },
      {
        subjectId: "entity-pr-41",
        predicate: "status",
        valueKind: "category",
        valueKey: "merged",
        valueText: "merged",
        valueCategory: "done"
      }
    ])
  })

  test("makes a due date's claim of the day code read, as its key and its words", () => {
    const text = "OPS-88 ships by Friday"
    expect(claimed(contextOf([written(1, text)]), [due(text, "Friday", "2026-11-06")])).toMatchObject([
      { predicate: "due_date", valueKind: "date", valueKey: "2026-11-06", valueText: "2026-11-06", valueCategory: null }
    ])
  })

  test("makes what is written stated at tier 2, a written report stated at tier 3, and what is said said at tier 3", () => {
    const text = "OPS-88 is done"
    const tiers = (line: ExtractLine, act: SpeechAct) =>
      claimed(contextOf([line]), [{ speech_act: act }]).map(({ tier, effectiveBasis, quote }) => [tier, effectiveBasis, quote?.speechAct])
    expect(tiers(written(1, text), "states")).toEqual([[2, "stated", "states"]])
    expect(tiers(written(1, text), "decides")).toEqual([[2, "stated", "decides"]])
    expect(tiers(written(1, text), "reports")).toEqual([[3, "stated", "reports"]])
    expect(tiers(spoken(1, text, "Them"), "states")).toEqual([[3, "said", "states"]])
    expect(tiers(spoken(1, text, "You"), "decides")).toEqual([[3, "said", "decides"]])
  })

  test("places the quote in the text of the version it was read from: a paragraph at 120 adds 120 to the span, its order too", () => {
    const text = `${FIRST_PARAGRAPH}\n\nStatus: OPS-88 is in review until the audit ends.`
    const lines = documentLines(text)
    expect(lines.map(({ offset }) => offset)).toEqual([0, 120])
    const claims = claimed({ ...contextOf(lines), unit: DOCUMENT_UNIT, kind: "document" }, [
      { line: 2, quote: "OPS-88 is in review", value: "in review" }
    ])
    expect(claims).toMatchObject([
      { accountId: "acct-notes", source: "notion", objectId: "doc-keys", eventSeq: 300, ordinal: 128, quote: { start: 128, end: 147 } }
    ])
    expect(text.slice(128, 147)).toBe("OPS-88 is in review")
  })

  test("dates a claim from its own line: when that line's version was written or said", () => {
    const lines = [written(1, "OPS-88 is in review"), { ...written(2, "OPS-88 is done now"), at: `${WEDNESDAY}T16:30:00.000Z` }]
    const claims = claimed(contextOf(lines), [
      { line: 1, quote: "OPS-88 is in review", value: "in review" },
      { line: 2, quote: "OPS-88 is done now" }
    ])
    expect(claims.map(({ effectiveFrom, assertedAt }) => [effectiveFrom, assertedAt])).toEqual([
      [`${WEDNESDAY}T15:00:00.000Z`, `${WEDNESDAY}T15:00:00.000Z`],
      [`${WEDNESDAY}T16:30:00.000Z`, `${WEDNESDAY}T16:30:00.000Z`]
    ])
  })

  test("names the line's writer as the claim's actor, and nobody for a line no person the log knows wrote, or for speech", () => {
    const text = "OPS-88 is done"
    const actors = (line: ExtractLine) => claimed(contextOf([line]), [{}]).map(({ actorIdentityId }) => actorIdentityId)
    expect(actors(written(1, text))).toEqual(["identity-ravi-chat"])
    expect(actors(written(1, text, "identity-ingrid-chat"))).toEqual(["identity-ingrid-chat"])
    expect(actors(written(1, text, null))).toEqual([null])
    expect(actors(spoken(1, text, "You"))).toEqual([null])
    expect(claimed({ ...contextOf(documentLines(text)), unit: DOCUMENT_UNIT, kind: "document" }, [{}])).toMatchObject([
      { actorIdentityId: null }
    ])
  })

  test("keeps a statement's id when its unit is read again in a new state, under the new reading's name", () => {
    const line = written(1, "OPS-88 is done")
    const [before, after] = [contextOf([line]), contextOf([line, written(2, "Thanks, closing the incident")])]
    const readingOf = (context: ExtractContext) => extractionDerivationIdOf("rules-1", "prompt-1", "model-1", context.memberEventIds)
    const [first, again] = [claimed(before, [{}], readingOf(before)), claimed(after, [{}], readingOf(after))]
    expect(first).toHaveLength(1)
    expect(again.map(({ id }) => id)).toEqual(first.map(({ id }) => id))
    expect([...first, ...again].map(({ derivationId }) => derivationId)).toEqual([readingOf(before), readingOf(after)])
    expect(readingOf(after)).not.toBe(readingOf(before))
  })

  test("gives the same statement of the same version another id in another unit: a stretch of its channel, then its thread", () => {
    const line = written(1, "OPS-88 is done")
    const window = { ...contextOf([line]), unit: { ...UNIT, unitKey: "window:C1:2026-11-04T15:00:00.000Z" }, kind: "window" as const }
    const [inWindow] = claimed(window, [{}])
    const [inThread] = claimed(contextOf([line]), [{}])
    expect(inThread?.id).not.toBe(inWindow?.id)
    expect({ ...inThread, id: "" }).toEqual({ ...inWindow, id: "" })
  })

  test("gives a new version of the line a new id: an edit is dated when it was made, and moves the quote where it adds words before it", () => {
    const line = written(1, "OPS-88 is done")
    const later = { ...line, eventSeq: 140, at: `${WEDNESDAY}T16:30:00.000Z` }
    const [first] = claimed(contextOf([line]), [{}])
    const [edited] = claimed(contextOf([later]), [{}])
    const [longer] = claimed(contextOf([{ ...later, text: "Update: OPS-88 is done" }]), [{}])
    expect(new Set([first?.id, edited?.id, longer?.id]).size).toBe(3)
    expect([edited?.eventSeq, edited?.effectiveFrom, longer?.quote?.start]).toEqual([140, later.at, 8])
  })

  test("leaves a decision out, on an item or on a question, and keeps the order of the rest", () => {
    expect(STORED_PREDICATES).toEqual(["owner", "status", "due_date"])
    const decision = "We keep the old keys for a week"
    const lines = [
      written(1, "OPS-88 is done"),
      written(2, decision),
      written(3, "Ravi owns OPS-90 now"),
      written(4, "OPS-88 ships by Friday")
    ]
    const context = contextOf(lines)
    const statements: Partial<ExtractedStatement>[] = [
      { line: 4, ...due("OPS-88 ships by Friday", "Friday", "2026-11-06") },
      { line: 2, ...decided(decision) },
      { line: 2, ...decided(decision), subject: "S1" },
      { line: 1 },
      { line: 3, ...owned("Ravi owns OPS-90 now", "P1", "Ravi", "S3") }
    ]
    expect(passedIn(context, statements).map(({ predicate }) => predicate)).toEqual(["due_date", "decision", "decision", "status", "owner"])
    expect(claimed(context, statements).map(({ predicate, subjectId }) => [predicate, subjectId])).toEqual([
      ["due_date", "entity-ops-88"],
      ["status", "entity-ops-88"],
      ["owner", "entity-ops-90"]
    ])
  })

  test("makes claims the store takes as a model's, each with its quote and speech act, and gives back as they were made", () => {
    const { db } = openBench()
    for (const accountId of [UNIT.accountId, DOCUMENT_UNIT.accountId, "acct-tracker", "acct-code"]) connect(db, accountId)
    for (const item of [KEYS_ITEM, PULL, RELEASE_ITEM]) {
      upsertEntity(db, { id: item.entityId, type: item.type, ...item.object, label: item.key, createdAt: "2026-10-01T09:00:00.000Z" })
    }
    const lines = [
      written(1, "OPS-88 and #41 are both done", "identity-ingrid-chat"),
      written(2, "Ravi said OPS-88 is in review"),
      written(3, "I'll take OPS-90 then"),
      written(4, "OPS-88 ships by Friday"),
      spoken(5, "OPS-88 is in progress again", "Them")
    ]
    const reading = claimed(contextOf(lines), [
      { line: 1, quote: "OPS-88 and #41 are both done" },
      { line: 1, quote: "OPS-88 and #41 are both done" },
      { line: 1, quote: "OPS-88 and #41 are both done", subject: "S2" },
      { line: 2, quote: "OPS-88 is in review", value: "in review", speech_act: "reports" },
      { line: 3, ...owned("I'll take OPS-90 then", "P1", "", "S3"), speech_act: "commits" },
      { line: 4, ...due("OPS-88 ships by Friday", "Friday", "2026-11-06") },
      { line: 5, quote: "OPS-88 is in progress", value: "in progress" }
    ])
    const document = claimed(
      { ...contextOf(documentLines(`${FIRST_PARAGRAPH}\n\nOPS-88 is done.`)), unit: DOCUMENT_UNIT, kind: "document" },
      [{ line: 2, quote: "OPS-88 is done" }]
    )
    const claims = [...reading, ...document]
    expect(claims.map(({ predicate, valueKey }) => [predicate, valueKey])).toEqual([
      ["status", "state-done"],
      ["status", "merged"],
      ["status", "state-review"],
      ["owner", "identity-ravi-tracker"],
      ["due_date", "2026-11-06"],
      ["status", "state-progress"],
      ["status", "state-done"]
    ])
    for (const claim of claims) insertClaim(db, claim)
    const objects = new Map(
      claims.map(({ accountId, source, objectId }) => [`${accountId} ${source} ${objectId}`, { accountId, source, objectId }])
    )
    expect([...objects.values()].flatMap((object) => objectClaims(db, object)).toSorted(byId)).toEqual(claims.toSorted(byId))
    expect(db.get<{ models: number }>("SELECT count(*) AS models FROM claim WHERE method = 'llm' AND speech_act IS NOT NULL")?.models).toBe(
      7
    )
  })
})

/** Claims in the order of their ids. */
function byId(a: NewClaim, b: NewClaim): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}
