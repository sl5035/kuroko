import { describe, expect, test } from "vitest"
import { insertAccount, setAccountStatus } from "../../src/store/accounts"
import {
  addAlias,
  deleteAliasesReadFromRuns,
  foldName,
  hasAliases,
  personNames,
  resolveName,
  type NameMatch
} from "../../src/store/aliases"
import { insertClaim, type NewClaim } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readEntity } from "../../src/store/entities"
import { foundTopic, keepQuestions } from "../../src/store/topics"
import { insert } from "./migrations/support"
import { planOf } from "./support"
import { ACCOUNT, CREATED, ISSUE, timelineDatabase } from "./timelineTables/support"

/** A code host's account, beside the tracker's. */
const CODE = "acct-code"
/** What a lookup gives for the tracker's issue. */
const ISSUE_MATCH: NameMatch = { kind: "entity", entityId: ISSUE, type: "issue" }

/** The database with the code host's account in it. */
function twoAccounts(): Db {
  const db = timelineDatabase()
  insertAccount(db, { id: CODE, source: "github", label: "A made-up code host", config: {}, status: "connected", createdAt: CREATED })
  return db
}

/** Stores a person as an account knows them, and the person too when no account knew them yet. */
function person(db: Db, principalId: string, identityId: string, accountId = ACCOUNT): void {
  if (db.get("SELECT 1 AS found FROM principal WHERE id = ?", principalId) === undefined) {
    insert(db, "principal", { id: principalId, display_name: null, created_at: CREATED })
  }
  insert(db, "identity", {
    id: identityId,
    account_id: accountId,
    source: accountId === CODE ? "github" : "linear",
    external_id: `user:${identityId}`,
    kind: "person",
    principal_id: principalId,
    link_method: "alone",
    first_seen_at: CREATED,
    last_seen_at: CREATED
  })
}

/** Stores a name of one word that the user gave a person: no function writes such a name yet. */
function nameByUser(db: Db, principalId: string, alias: string): void {
  insert(db, "alias", {
    target_kind: "principal",
    target_id: principalId,
    alias,
    alias_norm: alias.toLowerCase(),
    kind: "name",
    origin: "user"
  })
}

/** A decision that a model read from a message of an account, about a subject. */
function decision(id: string, accountId: string, subjectId: string): NewClaim {
  return {
    id,
    accountId,
    source: accountId === CODE ? "github" : "linear",
    objectId: `message:${id}`,
    eventSeq: 1,
    ordinal: 0,
    subjectId,
    predicate: "decision",
    op: "set",
    valueKind: "text",
    valueKey: "three",
    valueText: "three",
    valueCategory: null,
    effectiveFrom: CREATED,
    effectiveBasis: "said",
    assertedAt: CREATED,
    actorIdentityId: null,
    tier: 2,
    method: "llm",
    quote: { speechAct: "states", start: 0, end: 10 },
    derivationId: "derivation-1"
  }
}

describe("a folded name", () => {
  test.each([
    ["Maya Okafor", "maya okafor"],
    ["ENG-101", "eng 101"],
    ["eng 101", "eng 101"],
    ["tallybrook/ledger-service", "tallybrook ledger service"],
    ["  Inès   Çalder ", "ines calder"],
    ["#214", "#214"],
    ["O'Brien", "o brien"],
    ["ＥＮＧ‑７", "eng 7"],
    ["—", ""],
    ["", ""]
  ])("of %j is %j", (name, folded) => {
    expect(foldName(name)).toBe(folded)
  })
})

describe("a name that code read", () => {
  test("is stored as written beside its folded form, by code, and is in the index of three letters", () => {
    const db = timelineDatabase()

    expect(addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })).toBe(true)

    expect(db.all("SELECT target_kind, target_id, alias, alias_norm, kind, origin, claim_id FROM alias")).toEqual([
      { target_kind: "entity", target_id: ISSUE, alias: "ENG-101", alias_norm: "eng 101", kind: "key", origin: "code", claim_id: null }
    ])
    expect(db.all("SELECT rowid FROM alias_tri WHERE alias_tri MATCH ?", '"g 1"')).toHaveLength(1)
  })

  test("is stored once for a target however it is written and of whatever kind, and the first writing stays", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "eng 101", kind: "title" })).toBe(false)

    expect(db.all("SELECT alias, kind FROM alias")).toEqual([{ alias: "ENG-101", kind: "key" }])
  })

  test("is not stored when nothing is left of it once folded", () => {
    const db = timelineDatabase()

    expect(addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: " — ", kind: "title" })).toBe(false)

    expect(db.get("SELECT count(*) AS names FROM alias")).toEqual({ names: 0 })
  })

  test("is known of its own target alone: a target of another kind under the same id goes by none", () => {
    const db = timelineDatabase()
    expect(hasAliases(db, "entity", ISSUE)).toBe(false)

    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(hasAliases(db, "entity", ISSUE)).toBe(true)
    expect(hasAliases(db, "identity", ISSUE)).toBe(false)
    expect(hasAliases(db, "entity", "entity-other")).toBe(false)
  })
})

describe("looking a name up", () => {
  test("finds the thing a key names, however the key is written", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "eng 101")).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "Eng-101.")).toEqual([ISSUE_MATCH])
  })

  test("finds nothing for a name nobody goes by, for part of a name, and for a name of which folding leaves nothing", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(resolveName(db, "ENG-102")).toEqual([])
    expect(resolveName(db, "ENG")).toEqual([])
    expect(resolveName(db, " ?! ")).toEqual([])
    // Such a name is not looked up at all: the connection is handed no statement for it, and one for a name that folds to something.
    expect(planOf(db, (noting) => resolveName(noting, " ?! "))).toBe("")
    expect(planOf(db, (noting) => resolveName(noting, "ENG-102"))).not.toBe("")
  })

  test("finds a person once through however many of their identities carry the name", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya-tracker")
    person(db, "p-maya", "i-maya-code", CODE)
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-code", alias: "maya", kind: "handle" })

    expect(resolveName(db, "Maya")).toEqual([{ kind: "person", principalId: "p-maya" }])
  })

  test("gives both when a name names two people, and both when it names a person and a thing: people first, each by id", () => {
    const db = timelineDatabase()
    person(db, "p-sam-w", "i-sam-w")
    person(db, "p-sam-a", "i-sam-a")
    addAlias(db, { targetKind: "identity", targetId: "i-sam-w", alias: "Sam", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-sam-a", alias: "Sam", kind: "given" })
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "sam", kind: "title" })

    expect(resolveName(db, "sam")).toEqual([
      { kind: "person", principalId: "p-sam-a" },
      { kind: "person", principalId: "p-sam-w" },
      ISSUE_MATCH
    ])
  })

  test("keeps a person, an identity and a thing under one id apart: each is found by its own name alone", () => {
    const db = timelineDatabase()
    // The issue's id is also the id of an identity of Theo's, and of a person, Maya, whom the user has named.
    person(db, "p-theo", ISSUE)
    person(db, ISSUE, "i-maya")
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
    addAlias(db, { targetKind: "identity", targetId: ISSUE, alias: "Theo", kind: "given" })
    nameByUser(db, ISSUE, "Mo")

    expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "Theo")).toEqual([{ kind: "person", principalId: "p-theo" }])
    expect(resolveName(db, "Mo")).toEqual([{ kind: "person", principalId: ISSUE }])
  })

  test("leaves out the names an account on its way out gave, at once, and keeps the person their other account still names", () => {
    const db = twoAccounts()
    const pullRequest = "entity-pr-214"
    insert(db, "entity", {
      id: pullRequest,
      type: "pull_request",
      account_id: CODE,
      source: "github",
      object_id: "pull_request:tallybrook/ledger-service#214",
      label: "#214",
      created_at: CREATED
    })
    person(db, "p-theo", "i-theo-tracker")
    person(db, "p-theo", "i-theo-code", CODE)
    addAlias(db, { targetKind: "identity", targetId: "i-theo-tracker", alias: "Theo Brandt", kind: "name" })
    addAlias(db, { targetKind: "identity", targetId: "i-theo-code", alias: "tbrandt", kind: "handle" })
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
    addAlias(db, { targetKind: "entity", targetId: pullRequest, alias: "#214", kind: "key" })
    const theo = { kind: "person", principalId: "p-theo" }
    const found = () => ["Theo Brandt", "ENG-101", "tbrandt", "#214"].map((name) => resolveName(db, name))
    // A thing's name is left out exactly while the thing itself is read no more.
    const read = () => [ISSUE, pullRequest].map((id) => readEntity(db, id)?.label)

    expect(found()).toEqual([[theo], [ISSUE_MATCH], [theo], [{ kind: "entity", entityId: pullRequest, type: "pull_request" }]])
    expect(read()).toEqual(["ENG-101", "#214"])

    setAccountStatus(db, CODE, "disconnected")

    expect(found()).toEqual([[theo], [ISSUE_MATCH], [], []])
    expect(read()).toEqual(["ENG-101", undefined])

    // With both accounts on their way out at once, nothing of either is found.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(found()).toEqual([[], [], [], []])
    expect(read()).toEqual([undefined, undefined])
  })

  test.each(["paused", "error"] as const)(
    "finds the names of an account that is %s: only a removal that was asked for stops the lookup",
    (status) => {
      const db = timelineDatabase()
      person(db, "p-maya", "i-maya")
      addAlias(db, { targetKind: "identity", targetId: "i-maya", alias: "Maya Okafor", kind: "name" })
      addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
      nameByUser(db, "p-maya", "Mo")

      setAccountStatus(db, ACCOUNT, status)

      expect(resolveName(db, "Maya Okafor")).toEqual([{ kind: "person", principalId: "p-maya" }])
      expect(resolveName(db, "Mo")).toEqual([{ kind: "person", principalId: "p-maya" }])
      expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
    }
  )

  test("finds a person by a name the user gave them, while an account in use still knows them", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya")
    person(db, "p-theo", "i-theo", CODE)
    nameByUser(db, "p-maya", "Mo")

    // No source has given her a name here: the user's is the one name she goes by.
    expect(resolveName(db, "mo")).toEqual([{ kind: "person", principalId: "p-maya" }])
    expect(resolveName(db, "Maya")).toEqual([])

    // The code host stays in use and knows Theo alone: the tracker was the one account that knew Maya.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(resolveName(db, "mo")).toEqual([])
  })

  test("still finds a person by a name the user gave them while one of the two accounts that know them is on its way out", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya-tracker")
    person(db, "p-maya", "i-maya-code", CODE)
    nameByUser(db, "p-maya", "Mo")

    setAccountStatus(db, CODE, "disconnected")

    expect(resolveName(db, "mo")).toEqual([{ kind: "person", principalId: "p-maya" }])
  })

  test("finds a thing that belongs to no account", () => {
    const db = timelineDatabase()
    insert(db, "entity", { id: "topic-1", type: "topic", label: "What is the retry cap?", created_at: CREATED })
    addAlias(db, { targetKind: "entity", targetId: "topic-1", alias: "retry cap", kind: "title" })
    const topic = [{ kind: "entity", entityId: "topic-1", type: "topic" }]

    expect(resolveName(db, "Retry cap")).toEqual(topic)

    // No account is the topic's: an account on its way out does not take it along.
    setAccountStatus(db, ACCOUNT, "disconnected")

    expect(resolveName(db, "Retry cap")).toEqual(topic)
  })

  test("leaves out a topic's name while accounts on their way out alone speak of the topic, exactly as the read of the topic does", () => {
    const db = twoAccounts()
    insert(db, "entity", { id: "topic-1", type: "topic", label: "What is the retry cap?", created_at: CREATED })
    addAlias(db, { targetKind: "entity", targetId: "topic-1", alias: "retry cap", kind: "phrase" })
    insertClaim(db, decision("claim-code", CODE, "topic-1"))
    const topic = [{ kind: "entity", entityId: "topic-1", type: "topic" }]
    const asked = () => ({ read: readEntity(db, "topic-1")?.id, found: resolveName(db, "retry cap") })
    const before = asked()

    setAccountStatus(db, CODE, "disconnected")

    expect(before).toEqual({ read: "topic-1", found: topic })
    expect(asked()).toEqual({ read: undefined, found: [] })
    // Once the tracker, which stays in use, speaks of it too, it is read and found again.
    insertClaim(db, decision("claim-tracker", ACCOUNT, "topic-1"))
    expect(asked()).toEqual({ read: "topic-1", found: topic })
  })

  test("leaves out a name read from a claim while that claim's account is on its way out, also where the thing is of an account in use", () => {
    const db = twoAccounts()
    insertClaim(db, decision("claim-code", CODE, ISSUE))
    insert(db, "alias", {
      target_kind: "entity",
      target_id: ISSUE,
      alias: "the retry issue",
      alias_norm: "the retry issue",
      kind: "phrase",
      origin: "llm",
      claim_id: "claim-code"
    })
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
    const before = resolveName(db, "the retry issue")

    setAccountStatus(db, CODE, "disconnected")

    expect(before).toEqual([ISSUE_MATCH])
    expect(resolveName(db, "the retry issue")).toEqual([])
    // The issue is the tracker's, and the name that code read still finds it.
    expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH])
  })

  test("searches the index on the folded name in each of its three parts of names and the index of questions in its fourth, and scans no table", () => {
    const steps = planOf(timelineDatabase(), (noting) => resolveName(noting, "ENG-101"))

    expect(steps.match(/alias_norm \(alias_norm=\?\)/g)).toHaveLength(3)
    // A question's row holds its claim's id, which the claim is then found by.
    expect(steps).toContain(
      "SEARCH q USING COVERING INDEX decision_question_name (question_norm=?) | SEARCH c USING INDEX sqlite_autoindex_claim_1 (id=?)"
    )
    expect(steps).not.toContain("SCAN")
  })
})

describe("looking a topic up by the questions its decisions were read with", () => {
  const TOPIC_MATCH: NameMatch = { kind: "entity", entityId: "topic-1", type: "topic" }
  const QUESTION = "What is the webhook retry cap?"

  /** A topic, and decisions about it each read with the question given, from messages of the accounts given. */
  function decidedWith(db: Db, asked: { claimId: string; accountId: string; question: string; names?: boolean }[]): void {
    foundTopic(db, { id: "topic-1", createdAt: CREATED })
    for (const { claimId, accountId } of asked) insertClaim(db, decision(claimId, accountId, "topic-1"))
    keepQuestions(
      db,
      asked.map(({ claimId, question, names = true }) => ({ claimId, question, names }))
    )
  }

  test("finds the topic by a question in other capitals and marks, once where two claims share it, and not by part of it", () => {
    const db = timelineDatabase()
    decidedWith(db, [
      { claimId: "claim-a", accountId: ACCOUNT, question: QUESTION },
      { claimId: "claim-b", accountId: ACCOUNT, question: QUESTION }
    ])

    expect(resolveName(db, QUESTION)).toEqual([TOPIC_MATCH])
    expect(resolveName(db, "what is the WEBHOOK retry-cap")).toEqual([TOPIC_MATCH])
    expect(resolveName(db, "webhook retry cap")).toEqual([])
  })

  test("does not find the topic by a question kept for a claim filed on it while another topic went by that question", () => {
    const db = timelineDatabase()
    decidedWith(db, [{ claimId: "claim-a", accountId: ACCOUNT, question: QUESTION, names: false }])

    expect(resolveName(db, QUESTION)).toEqual([])
  })

  test("leaves out a question while its claim's account is on its way out, and still finds the topic by another account's", () => {
    const db = twoAccounts()
    decidedWith(db, [
      { claimId: "claim-code", accountId: CODE, question: QUESTION },
      { claimId: "claim-tracker", accountId: ACCOUNT, question: "What do we cap retries at?" }
    ])
    const before = resolveName(db, QUESTION)

    setAccountStatus(db, CODE, "disconnected")

    expect(before).toEqual([TOPIC_MATCH])
    expect(resolveName(db, QUESTION)).toEqual([])
    expect(resolveName(db, "What do we cap retries at?")).toEqual([TOPIC_MATCH])
  })

  test("finds no topic by its questions while accounts on their way out alone speak of it, exactly as the read of the topic does", () => {
    const db = twoAccounts()
    decidedWith(db, [{ claimId: "claim-code", accountId: CODE, question: QUESTION }])
    const asked = () => ({ read: readEntity(db, "topic-1")?.id, found: resolveName(db, QUESTION) })
    const before = asked()

    setAccountStatus(db, CODE, "disconnected")

    expect(before).toEqual({ read: "topic-1", found: [TOPIC_MATCH] })
    expect(asked()).toEqual({ read: undefined, found: [] })
    setAccountStatus(db, CODE, "paused")
    expect(asked()).toEqual({ read: "topic-1", found: [TOPIC_MATCH] })
  })

  test("finds nothing but a topic by a question, though a decision about another thing kept one", () => {
    const db = timelineDatabase()
    insertClaim(db, decision("claim-a", ACCOUNT, ISSUE))
    keepQuestions(db, [{ claimId: "claim-a", question: QUESTION, names: true }])

    expect(resolveName(db, QUESTION)).toEqual([])
  })

  test("gives a thing and a topic both where a question folds to the thing's name, which then resolves to neither", () => {
    const db = timelineDatabase()
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })
    decidedWith(db, [{ claimId: "claim-a", accountId: ACCOUNT, question: "ENG-101?" }])

    expect(resolveName(db, "ENG-101")).toEqual([ISSUE_MATCH, TOPIC_MATCH])
  })

  test("asks the store nothing for a name of which folding leaves nothing", () => {
    const db = timelineDatabase()
    decidedWith(db, [{ claimId: "claim-a", accountId: ACCOUNT, question: QUESTION }])

    expect(resolveName(db, " ?! ")).toEqual([])
    expect(planOf(db, (noting) => resolveName(noting, " ?! "))).toBe("")
  })
})

describe("the names a person goes by", () => {
  test("are their identities' names, given names and handles and the names the user gave, and none of an account on its way out", () => {
    const db = twoAccounts()
    person(db, "p-maya", "i-maya-code", CODE)
    person(db, "p-maya", "i-maya-tracker")
    person(db, "p-theo", "i-theo")
    addAlias(db, { targetKind: "identity", targetId: "i-maya-code", alias: "mokafor", kind: "handle" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya Okafor", kind: "name" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "maya.o", kind: "handle" })
    addAlias(db, { targetKind: "identity", targetId: "i-theo", alias: "Theo Brandt", kind: "name" })
    nameByUser(db, "p-maya", "Mo")
    const before = personNames(db, "p-maya")

    setAccountStatus(db, CODE, "disconnected")

    expect(before).toEqual(["mokafor", "Maya Okafor", "Maya", "maya.o", "Mo"])
    expect(personNames(db, "p-maya")).toEqual(["Maya Okafor", "Maya", "maya.o", "Mo"])
    // With no account in use that knows her, the name the user gave her goes too, as the lookup of names leaves it out.
    setAccountStatus(db, ACCOUNT, "disconnected")
    expect(personNames(db, "p-maya")).toEqual([])
  })

  test("are each given once, however each identity writes them, as the one seen first writes it", () => {
    const db = twoAccounts()
    insert(db, "principal", { id: "p-maya", display_name: null, created_at: CREATED })
    for (const [identityId, accountId, seen] of [
      ["i-maya-tracker", ACCOUNT, "2026-10-02T09:00:00.000Z"],
      ["i-maya-code", CODE, "2026-10-01T09:00:00.000Z"]
    ] as const) {
      insert(db, "identity", {
        id: identityId,
        account_id: accountId,
        source: accountId === CODE ? "github" : "linear",
        external_id: `user:${identityId}`,
        kind: "person",
        principal_id: "p-maya",
        link_method: "alone",
        first_seen_at: seen,
        last_seen_at: seen
      })
    }
    addAlias(db, { targetKind: "identity", targetId: "i-maya-tracker", alias: "Maya", kind: "given" })
    addAlias(db, { targetKind: "identity", targetId: "i-maya-code", alias: "maya", kind: "handle" })
    nameByUser(db, "p-maya", "MAYA")

    expect(personNames(db, "p-maya")).toEqual(["maya"])
  })

  test("are found through the index of a person's identities and the one of each target's names, and scan no table", () => {
    const steps = planOf(timelineDatabase(), (noting) => personNames(noting, "p-maya"))

    expect(steps).toContain("SEARCH i USING INDEX identity_principal (principal_id=?)")
    expect(steps).not.toContain("SCAN")
  })
})

describe("the names a model read from the claims of readings", () => {
  /** Stores a name of the issue that a model read from a claim: no function writes such a name yet. */
  function readFrom(db: Db, alias: string, claimId: string): void {
    insert(db, "alias", {
      target_kind: "entity",
      target_id: ISSUE,
      alias,
      alias_norm: alias,
      kind: "phrase",
      origin: "llm",
      claim_id: claimId
    })
  }

  test("go for the readings named, whatever account their claims were read in, and a name of no claim and one of another reading's stay", () => {
    const db = twoAccounts()
    insertClaim(db, { ...decision("claim-1", ACCOUNT, ISSUE), derivationId: "derivation-1" })
    insertClaim(db, { ...decision("claim-2", CODE, ISSUE), derivationId: "derivation-2" })
    insertClaim(db, { ...decision("claim-3", ACCOUNT, ISSUE), derivationId: "derivation-3" })
    readFrom(db, "the cap", "claim-1")
    readFrom(db, "the limit", "claim-2")
    readFrom(db, "the retry issue", "claim-3")
    addAlias(db, { targetKind: "entity", targetId: ISSUE, alias: "ENG-101", kind: "key" })

    expect(deleteAliasesReadFromRuns(db, ["derivation-2", "derivation-1"])).toBe(2)

    expect(db.all<{ alias: string }>("SELECT alias FROM alias ORDER BY alias").map((row) => row.alias)).toEqual([
      "ENG-101",
      "the retry issue"
    ])
    expect(resolveName(db, "the cap")).toEqual([])
    expect(deleteAliasesReadFromRuns(db, [])).toBe(0)
    expect(deleteAliasesReadFromRuns(db, ["derivation-1"])).toBe(0)
  })

  test("are found through the index of the names read from claims, and the claims through the index of their derivations", () => {
    const steps = planOf(timelineDatabase(), (noting) => deleteAliasesReadFromRuns(noting, ["derivation-1", "derivation-2"]))

    expect(steps).toContain("SEARCH alias USING COVERING INDEX alias_claim (claim_id=?)")
    expect(steps).toContain("SEARCH claim USING INDEX claim_derivation (derivation_id=?)")
    expect(steps).not.toMatch(/SCAN (?!json_each)/)
  })
})
