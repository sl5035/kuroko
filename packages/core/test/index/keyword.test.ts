import { describe, expect, test } from "vitest"
import { keywordSnippet, namedKeys, searchKeys, searchKeyword, type KeywordHit, type KeywordQuery } from "../../src/index/keyword"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { readChunk } from "../../src/store/chunks"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  openBench,
  OTHER_ACCOUNT,
  removal,
  storedChunks,
  type Bench,
  line
} from "../ingest/support"

type Filters = Partial<Omit<KeywordQuery, "query">>

/** A made-up document of one chunk, titled and worded as given, dated so many minutes after the start. */
function note(objectId: string, title: string, text: string, minutes = 0) {
  return document(objectId, { title, text }, { occurredAt: at(minutes) })
}

/** A bench whose store holds the chunks of these events. */
async function benchWith(events: Parameters<typeof append>[1]): Promise<Bench> {
  const bench = openBench()
  append(bench, events)
  await deriveQueued(bench)
  return bench
}

/** The titles of the chunks a query finds, best first. */
function found(bench: Bench, query: string, filters: Filters = {}): string[] {
  return searchKeyword(bench.db, { query, limit: 10, ...filters }).map((hit) => readChunk(bench.db, hit.chunkId)?.title ?? "(no chunk)")
}

function rowidOf(bench: Bench, title: string): number {
  const chunk = storedChunks(bench.db).find((stored) => stored.title === title)
  if (chunk === undefined) throw new Error(`no chunk is titled ${title}`)
  return chunk.rowid
}

const KEYS = note("doc-keys", "Signing keys", "We rotate them every quarter.")
const ROLLOUT = note("doc-rollout", "Launch plan", "The rollout starts on Monday, and the deploy follows on Tuesday.")
const LUNCH = note("doc-lunch", "Team lunch", "Pizza on Friday.")

describe("searchKeyword", () => {
  test("finds the chunks that hold a word of the query, each with its row, its id and a score above zero", async () => {
    const bench = await benchWith([KEYS, ROLLOUT, LUNCH])

    const hits = searchKeyword(bench.db, { query: "rollout", limit: 10 })

    expect(hits).toEqual([
      { chunkRowid: rowidOf(bench, "Launch plan"), chunkId: expect.stringMatching(/^[0-9a-f]{64}$/), score: expect.any(Number) }
    ])
    expect(hits[0]?.score).toBeGreaterThan(0)
    expect(readChunk(bench.db, hits[0]?.chunkId ?? "")).toMatchObject({ title: "Launch plan", unitKey: "doc:doc-rollout" })
  })

  test("finds nothing in an empty store, and nothing for a word no chunk holds", async () => {
    const bench = await benchWith([KEYS, ROLLOUT])

    expect(searchKeyword(openBench().db, { query: "rollout", limit: 10 })).toEqual([])
    expect(found(bench, "zebra")).toEqual([])
  })

  test.each([
    ["another form of the word", "deploying"],
    ["capitals", "ROLLOUT"],
    ["an accent the text does not have", "rollóut"],
    ["punctuation around the word", "…(rollout)?!"]
  ])("finds a word written with %s", async (_label, query) => {
    const bench = await benchWith([KEYS, ROLLOUT, LUNCH])

    expect(found(bench, query)).toEqual(["Launch plan"])
  })

  test("finds a chunk that holds any one of the words, and puts the chunk that holds more of them first", async () => {
    const both = note("doc-both", "Friday rollout", "Pizza once the rollout is done.")
    const bench = await benchWith([KEYS, ROLLOUT, LUNCH, both])

    expect(found(bench, "pizza rollout zebra")).toEqual(["Friday rollout", "Team lunch", "Launch plan"])
  })

  test("leaves out the words a question is built with, so they find nothing by themselves", async () => {
    const bench = await benchWith([KEYS, ROLLOUT, LUNCH])

    expect(found(bench, "When is the rollout?")).toEqual(["Launch plan"])
    // Two chunks hold "the" and "on", and none is found by them.
    expect(found(bench, "the on")).toEqual([])
    expect(found(bench, "What is it that does this, and for whom?")).toEqual([])
    expect(found(bench, "we them")).toEqual(["Signing keys"])
  })

  test.each([[""], ["   "], ["?!…"], ['"" () * : ^ -'], ["the of and"]])(
    "returns nothing for %j, which holds no word to look for",
    async (query) => {
      const bench = await benchWith([KEYS, ROLLOUT, LUNCH])

      expect(searchKeyword(bench.db, { query, limit: 10 })).toEqual([])
    }
  )

  // Read as query syntax, each of these would find something else, or be refused as malformed.
  test.each([
    ["a column filter", "title:rollout", ["Launch plan"]],
    ["a prefix star", "roll*", []],
    ["a star after a whole word", "rollout*", ["Launch plan"]],
    ["NOT between two words", "pizza NOT friday", ["Team lunch"]],
    ["a minus before a word", "pizza -friday", ["Team lunch"]],
    ["AND between two words", "pizza AND rollout", ["Team lunch", "Launch plan"]],
    ["NEAR around two words", "NEAR(pizza monday, 2)", ["Team lunch", "Launch plan"]],
    ["a caret before a word", "^monday", ["Launch plan"]],
    ["a quote that is never closed", 'pizza "rollout', ["Team lunch", "Launch plan"]],
    ["a quoted phrase the text does not hold", '"starts on Friday"', ["Team lunch", "Launch plan"]],
    ["brackets that do not match", "((pizza) OR", ["Team lunch"]],
    ["a column that does not exist", "nosuchcolumn:pizza", ["Team lunch"]]
  ])("reads %s as words, never as query syntax", async (_label, query, titles) => {
    const bench = await benchWith([KEYS, ROLLOUT, LUNCH])

    expect(found(bench, query).sort()).toEqual([...titles].sort())
  })

  test("ranks a word in a title above the same word in a text, even when the text holds it twice", async () => {
    const inTitle = note("doc-title", "Signing keys", "We rotate them every quarter, without fail.")
    const inText = note("doc-text", "Quarterly chores", "The keys come first, and the old keys go last.")
    const bench = await benchWith([inText, inTitle, LUNCH, ROLLOUT])

    expect(found(bench, "keys")).toEqual(["Signing keys", "Quarterly chores"])
  })

  test("returns the best hits only, up to the limit", async () => {
    const twice = note("doc-twice", "Rollout", "The rollout, again the rollout.")
    const bench = await benchWith([ROLLOUT, twice, note("doc-third", "Notes", "A rollout was mentioned.")])

    expect(found(bench, "rollout", { limit: 2 })).toEqual(found(bench, "rollout").slice(0, 2))
    expect(found(bench, "rollout", { limit: 1 })).toEqual(["Rollout"])
    expect(found(bench, "rollout")).toHaveLength(3)
  })

  test("puts chunks that match equally well in the order they were stored, so the same query always gives the same list", async () => {
    const bench = await benchWith([
      note("doc-a", "Notes", "The rollout."),
      note("doc-b", "Notes", "The rollout."),
      note("doc-c", "Notes", "The rollout.")
    ])

    const rows = searchKeyword(bench.db, { query: "rollout", limit: 10 }).map((hit) => hit.chunkRowid)

    expect(rows).toEqual([...rows].sort((a, b) => a - b))
    expect(rows).toHaveLength(3)
  })

  test("finds the same chunks in the same order whether it may keep its best matches alone or has a filter to hold each against", async () => {
    // Ten notes that match equally well, more than are asked for, among others that match better and worse.
    const equal = Array.from({ length: 10 }, (_, n) => note(`doc-equal-${n}`, "Notes", "The rollout."))
    const better = note("doc-better", "Rollout", "The rollout, the whole rollout.")
    const worse = note("doc-worse", "Minutes", `The rollout came up. ${"Much else was said. ".repeat(20)}`)
    const bench = await benchWith([...equal.slice(0, 5), better, worse, ...equal.slice(5), LUNCH])
    const rows = (filters: Filters): number[] =>
      searchKeyword(bench.db, { query: "rollout", limit: 4, ...filters }).map((hit) => hit.chunkRowid)

    const unfiltered = rows({})

    // The filters leave no chunk out: every chunk here is of that source, and none is dated before the start.
    expect(rows({ sources: ["gdrive"] })).toEqual(unfiltered)
    expect(rows({ since: at(0) })).toEqual(unfiltered)
    expect(unfiltered[0]).toBe(rowidOf(bench, "Rollout"))
    expect(unfiltered.slice(1)).toEqual([...unfiltered.slice(1)].sort((a, b) => a - b))
    expect(searchKeyword(bench.db, { query: "rollout", limit: 50 })).toEqual(
      searchKeyword(bench.db, { query: "rollout", limit: 50, until: at(1) })
    )
  })

  test("gives every hit the score it has by its words, whichever way it was found", async () => {
    const bench = await benchWith([KEYS, ROLLOUT, LUNCH, note("doc-both", "Friday rollout", "Pizza once the rollout is done.")])
    const scores = (filters: Filters): number[] =>
      searchKeyword(bench.db, { query: "pizza rollout", limit: 10, ...filters }).map((hit) => hit.score)

    expect(scores({})).toEqual(scores({ sources: ["gdrive"] }))
    expect(scores({})).toEqual([...scores({})].sort((a, b) => b - a))
    expect(scores({}).every((score) => score > 0)).toBe(true)
  })

  describe("filters", () => {
    const CHAT = message("m-rollout", { text: "The rollout is on Monday.", createdAt: at(10) })
    const TICKET = issue("issue-rollout", {
      key: "ENG-7",
      title: "Rollout checklist",
      text: "Everything the rollout needs.",
      createdAt: at(20)
    })
    const PLAN = note("doc-plan", "Rollout plan", "How the rollout goes.", 30)

    test("keeps only the chunks of the sources it is given", async () => {
      const bench = await benchWith([CHAT, TICKET, PLAN])

      expect(found(bench, "rollout").sort()).toEqual(["#launch, 2026-10-10 09:00", "ENG-7 Rollout checklist", "Rollout plan"])
      expect(found(bench, "rollout", { sources: ["linear"] })).toEqual(["ENG-7 Rollout checklist"])
      expect(found(bench, "rollout", { sources: ["gdrive", "slack"] }).sort()).toEqual(["#launch, 2026-10-10 09:00", "Rollout plan"])
      expect(found(bench, "rollout", { sources: ["notion"] })).toEqual([])
      expect(found(bench, "rollout", { sources: [] })).toEqual([])
    })

    test("keeps only the chunks dated at or after since and at or before until", async () => {
      const bench = await benchWith([CHAT, TICKET, PLAN])

      expect(found(bench, "rollout", { since: at(20) }).sort()).toEqual(["ENG-7 Rollout checklist", "Rollout plan"])
      expect(found(bench, "rollout", { since: at(20, 1) })).toEqual(["Rollout plan"])
      expect(found(bench, "rollout", { until: at(20) }).sort()).toEqual(["#launch, 2026-10-10 09:00", "ENG-7 Rollout checklist"])
      expect(found(bench, "rollout", { until: at(19, 59) })).toEqual(["#launch, 2026-10-10 09:00"])
      expect(found(bench, "rollout", { since: at(20), until: at(20) })).toEqual(["ENG-7 Rollout checklist"])
      expect(found(bench, "rollout", { since: at(31) })).toEqual([])
    })

    test("applies the filters before the limit, so a hit that is filtered out makes room for the next", async () => {
      const bench = await benchWith([CHAT, TICKET, PLAN])

      expect(found(bench, "rollout", { limit: 1, sources: ["slack"] })).toEqual(["#launch, 2026-10-10 09:00"])
      expect(found(bench, "rollout", { limit: 1, until: at(10) })).toEqual(["#launch, 2026-10-10 09:00"])
    })
  })

  describe("a meeting whose own lines are left out", () => {
    const said = (meetingId: string, seq: number, text: string) => line(seq, { meetingId, meetingTitle: `Of ${meetingId}`, text })
    const PLAN = note("doc-plan", "Rollout plan", "How the rollout goes.")
    const EVENTS = [
      said("meeting-1", 0, "The rollout slipped: its checklist was late, and a checklist is a checklist."),
      // The line numbered nine lies in the meeting's second stretch, a unit of its own.
      said("meeting-1", 9, "So the rollout is on the ninth."),
      said("meeting-12", 0, "The rollout needs a checklist."),
      // An id that reads as a stretch of the first meeting.
      said("meeting-1:0", 3, "Nobody owns the rollout."),
      PLAN
    ]

    test("are found by no search that leaves it out, in whichever stretch of it, while every other meeting's are", async () => {
      const bench = await benchWith(EVENTS)

      expect(found(bench, "rollout").sort()).toEqual([
        "Of meeting-1, 2026-10-10",
        "Of meeting-1, 2026-10-10",
        "Of meeting-12, 2026-10-10",
        "Of meeting-1:0, 2026-10-10",
        "Rollout plan"
      ])
      expect(found(bench, "rollout", { exceptMeeting: "meeting-1" }).sort()).toEqual([
        "Of meeting-12, 2026-10-10",
        "Of meeting-1:0, 2026-10-10",
        "Rollout plan"
      ])
      expect(found(bench, "rollout", { exceptMeeting: "meeting-1:0" })).toHaveLength(4)
      expect(found(bench, "rollout", { exceptMeeting: "meeting" })).toHaveLength(5)
    })

    test("make room before the limit: the best of the others is found, though a line of that meeting matches better", async () => {
      const bench = await benchWith(EVENTS)

      expect(found(bench, "checklist", { limit: 1 })).toEqual(["Of meeting-1, 2026-10-10"])
      expect(found(bench, "checklist", { limit: 1, exceptMeeting: "meeting-1" })).toEqual(["Of meeting-12, 2026-10-10"])
      // The same with a filter beside it, which is another query.
      expect(found(bench, "checklist", { limit: 1, sources: ["meeting"] })).toEqual(["Of meeting-1, 2026-10-10"])
      expect(found(bench, "checklist", { limit: 1, exceptMeeting: "meeting-1", sources: ["meeting"] })).toEqual([
        "Of meeting-12, 2026-10-10"
      ])
      expect(found(bench, "rollout", { limit: 5, exceptMeeting: "meeting-1", sources: ["meeting"] }).sort()).toEqual([
        "Of meeting-12, 2026-10-10",
        "Of meeting-1:0, 2026-10-10"
      ])
    })
  })

  describe("an account that is being removed", () => {
    const TICKET = issue("issue-rollout", { key: "ENG-7", title: "Rollout checklist", text: "Everything the rollout needs." })

    /** A bench whose two accounts hold the same ticket and a note each, all of which a search for the rollout finds. */
    async function twoAccounts(): Promise<Bench> {
      const bench = openBench()
      connect(bench.db, OTHER_ACCOUNT)
      append(bench, [TICKET, note("doc-plan", "Rollout plan", "How the rollout goes.")])
      append(bench, [TICKET, note("doc-retro", "Rollout retro", "How the rollout went.")], { accountId: OTHER_ACCOUNT })
      await deriveQueued(bench)
      return bench
    }

    test("is searched no more from the moment its removal is asked for, though its chunks are still in the index", async () => {
      const bench = await twoAccounts()
      const before = found(bench, "rollout").sort()

      disconnectAccount(bench, OTHER_ACCOUNT)

      expect(before).toEqual(["ENG-7 Rollout checklist", "ENG-7 Rollout checklist", "Rollout plan", "Rollout retro"])
      expect(found(bench, "rollout").sort()).toEqual(["ENG-7 Rollout checklist", "Rollout plan"])
      expect(storedChunks(bench.db)).toHaveLength(4)
    })

    test("with two accounts on their way out at once, neither is searched by words, by a key among them or by the key alone", async () => {
      const bench = await twoAccounts()
      // A statement of its own answers each: the best matches, the matches among a named key's chunks, and a key's chunks.
      const hits = (): number[] => [
        searchKeyword(bench.db, { query: "rollout", limit: 10 }).length,
        searchKeyword(bench.db, { query: "rollout ENG-7", limit: 10 }).length,
        searchKeys(bench.db, { query: "ENG-7", limit: 10 }).length
      ]
      const before = hits()

      disconnectAccount(bench, OTHER_ACCOUNT)
      disconnectAccount(bench, ACCOUNT)

      expect(before).toEqual([4, 4, 2])
      expect(hits()).toEqual([0, 0, 0])
      expect(storedChunks(bench.db)).toHaveLength(4)
    })

    test("makes room under the limit for the hits of the other accounts, and its key puts none of its own chunks first", async () => {
      const bench = await twoAccounts()
      const hits = (limit: number): KeywordHit[] => searchKeyword(bench.db, { query: "rollout went ENG-7", limit })
      const accountOf = (hit: KeywordHit): unknown =>
        bench.db.get<{ account: string }>("SELECT account_id AS account FROM chunk WHERE id = ?", hit.chunkId)?.account
      const before = hits(2).map(accountOf)

      disconnectAccount(bench, OTHER_ACCOUNT)

      // Both tickets carry the key and come first while both accounts are in use; the retro is the best match of all in words.
      expect(before.sort()).toEqual([OTHER_ACCOUNT, ACCOUNT].sort())
      expect(hits(2).map(accountOf)).toEqual([ACCOUNT, ACCOUNT])
      expect(hits(50)).toHaveLength(2)
    })
  })

  describe("a key in the query", () => {
    const PULL_REQUEST = {
      ...issue("pr-7", { key: "#7", title: "Add retries", text: "Retries with backoff." }),
      source: "github",
      kind: "pull_request" as const
    }
    const TICKET = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon." })
    const LOUD = note(
      "doc-loud",
      "Rollout at 7",
      "The rollout, the whole rollout, starts at 7 and ends at 7. ENG-142 can wait for the rollout."
    )

    test("puts the chunks of the object it names first, above chunks that match the words better", async () => {
      const bench = await benchWith([PULL_REQUEST, TICKET, LOUD, LUNCH])

      // Without the sign the number is a word like any other, and the document that repeats it wins.
      expect(found(bench, "rollout 7")).toEqual(["Rollout at 7", "#7 Add retries"])
      expect(found(bench, "rollout #7")).toEqual(["#7 Add retries", "Rollout at 7"])
      expect(found(bench, "rollout ENG-142")).toEqual(["ENG-142 Rotate the signing keys", "Rollout at 7"])
    })

    test("is found however it is cased and whatever stands around it", async () => {
      const bench = await benchWith([PULL_REQUEST, TICKET, LOUD])

      for (const query of ["rollout eng-142", "rollout Eng-142?", "(ENG-142) rollout", "rollout, ENG-142."]) {
        expect(found(bench, query), query).toEqual(["ENG-142 Rotate the signing keys", "Rollout at 7"])
      }
      expect(found(bench, "what about #7?")).toEqual(["#7 Add retries", "Rollout at 7"])
    })

    test.each([
      ["a key with more after its number", "rollout ENG-142-b"],
      ["a key inside a longer word", "rollout xENG-1420"],
      ["a key at the end of a longer word", "rollout pre-ENG-142"],
      ["a key that follows a digit", "rollout 5ENG-142"],
      ["a number without its sign", "rollout 142"],
      ["a key that names nothing", "rollout ENG-999 #999"]
    ])("is not %s: such a query is ranked by its words alone", async (_label, query) => {
      const bench = await benchWith([PULL_REQUEST, TICKET, LOUD])

      expect(found(bench, query)[0]).toBe("Rollout at 7")
    })

    test("puts every chunk of a long object first, and the object's comments only where their words put them", async () => {
      const long = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon. ".repeat(150) })
      const remark = comment("comment-1", { parentId: "issue-142", text: "A remark." })
      const bench = await benchWith([long, remark, LOUD])

      const titles = found(bench, "rollout ENG-142")

      expect(titles).toEqual([
        "ENG-142 Rotate the signing keys",
        "ENG-142 Rotate the signing keys",
        "Rollout at 7",
        "Comment on ENG-142 Rotate the signing keys"
      ])
    })

    test("names every object that has it, in whichever account", async () => {
      const bench = openBench()
      connect(bench.db, OTHER_ACCOUNT)
      append(bench, [TICKET, LOUD])
      append(bench, [issue("issue-elsewhere", { key: "ENG-142", title: "Another team's ticket", text: "Unrelated." })], {
        accountId: OTHER_ACCOUNT
      })
      await deriveQueued(bench)

      expect(found(bench, "rollout ENG-142").slice(0, 2).sort()).toEqual([
        "ENG-142 Another team's ticket",
        "ENG-142 Rotate the signing keys"
      ])
      expect(found(bench, "rollout ENG-142")[2]).toBe("Rollout at 7")
    })

    test("does not bring back an object that a filter leaves out, or one that was deleted", async () => {
      const bench = await benchWith([TICKET, LOUD])

      expect(found(bench, "rollout ENG-142")).toEqual(["ENG-142 Rotate the signing keys", "Rollout at 7"])
      expect(found(bench, "rollout ENG-142", { sources: ["gdrive"] })).toEqual(["Rollout at 7"])
      append(bench, [removal("tombstone", TICKET, at(5))])
      // Its chunk went as the deletion was stored: neither its key nor its words find it, before its unit is cut again as after.
      expect(found(bench, "rollout ENG-142")).toEqual(["Rollout at 7"])
      await deriveQueued(bench)
      expect(found(bench, "rollout ENG-142")).toEqual(["Rollout at 7"])
    })
  })
})

describe("searchKeys", () => {
  const TICKET = issue("issue-142", { key: "ENG-142", title: "Rotate the signing keys", text: "They expire soon.", createdAt: at(20) })
  const PULL_REQUEST = {
    ...issue("pr-7", { key: "#7", title: "Add retries", text: "Retries with backoff." }),
    source: "github",
    kind: "pull_request" as const
  }

  test("finds the chunks of every object the query names by its key, in the order of their rows, each with the score 1", async () => {
    const bench = await benchWith([TICKET, ROLLOUT, PULL_REQUEST])

    const hits = searchKeys(bench.db, { query: "does eng-142 wait for #7?", limit: 10 })

    expect(hits).toEqual([
      { chunkRowid: rowidOf(bench, "ENG-142 Rotate the signing keys"), chunkId: expect.stringMatching(/^[0-9a-f]{64}$/), score: 1 },
      { chunkRowid: rowidOf(bench, "#7 Add retries"), chunkId: expect.stringMatching(/^[0-9a-f]{64}$/), score: 1 }
    ])
  })

  test("finds nothing for a query that names no key, or a key no object has", async () => {
    const bench = await benchWith([TICKET, ROLLOUT])

    expect(searchKeys(bench.db, { query: "rotate the signing keys 142", limit: 10 })).toEqual([])
    expect(searchKeys(bench.db, { query: "ENG-999 and #999", limit: 10 })).toEqual([])
  })

  test("keeps to the limit, the sources and the times it is given, and leaves out an object that was deleted", async () => {
    const long = issue("issue-long", { key: "ENG-7", title: "A long ticket", text: "It goes on. ".repeat(300) })
    const bench = await benchWith([TICKET, long])
    const titles = (filters: Filters): string[] =>
      searchKeys(bench.db, { query: "ENG-142 ENG-7", limit: 10, ...filters }).map((hit) => readChunk(bench.db, hit.chunkId)?.title ?? "")

    expect(titles({}).filter((title) => title === "ENG-7 A long ticket").length).toBeGreaterThan(1)
    expect(titles({ limit: 1 })).toHaveLength(1)
    expect(titles({ sources: ["github"] })).toEqual([])
    expect(titles({ since: at(20) })).toEqual(["ENG-142 Rotate the signing keys"])
    expect(titles({ until: at(19) })).not.toContain("ENG-142 Rotate the signing keys")
    append(bench, [removal("tombstone", TICKET, at(30))])
    expect(titles({})).not.toContain("ENG-142 Rotate the signing keys")
  })

  test("finds nothing of an account that is being removed", async () => {
    const bench = await benchWith([TICKET])

    disconnectAccount(bench, ACCOUNT)

    expect(searchKeys(bench.db, { query: "ENG-142", limit: 10 })).toEqual([])
  })
})

describe("namedKeys", () => {
  test("gives the keys a text names, each as it is written there, and none for a text that names none", () => {
    expect(namedKeys("Does eng-142 wait for #7, or for ENG-9?")).toEqual(["eng-142", "#7", "ENG-9"])
    expect(namedKeys("The rollout starts at 7, on 2026-10-10.")).toEqual([])
    expect(namedKeys("")).toEqual([])
  })

  test("takes for a key only what stands as a word by itself", () => {
    expect(namedKeys("pre-ENG-142 ENG-142-b 5ENG-142 #7a")).toEqual([])
    // A longer word that ends in a number is a key of its own, and not the shorter one inside it.
    expect(namedKeys("xENG-1420")).toEqual(["xENG-1420"])
  })
})

describe("keywordSnippet", () => {
  const LONG = [
    "The first paragraph is about nothing in particular and goes on for a while, so that what matters lies far from the start.",
    "It is followed by a second paragraph that is no more to the point than the first one was, and just as long as that.",
    "Only here, well into the text, does the rollout come up: it starts on Monday at nine.",
    "And then the text goes on again, about other things, for longer than a snippet has room for, until it finally ends."
  ].join("\n\n")

  test("gives the stretch of a chunk's text around what the query matched, on one line, marked where it was cut", async () => {
    const bench = await benchWith([note("doc-long", "Notes", LONG)])

    const snippet = keywordSnippet(bench.db, "when is the rollout", rowidOf(bench, "Notes"))

    expect(snippet).toContain("does the rollout come up: it starts on Monday at nine.")
    expect(snippet).toMatch(/^….*…$/)
    expect(snippet).not.toMatch(/\s{2,}|\n/)
    expect(snippet.length).toBeLessThan(LONG.length / 2)
  })

  test("gives a short text whole", async () => {
    const bench = await benchWith([ROLLOUT])

    expect(keywordSnippet(bench.db, "rollout", rowidOf(bench, "Launch plan"))).toBe(
      "The rollout starts on Monday, and the deploy follows on Tuesday."
    )
  })

  test("is cut from the chunk it is asked for, not from another that matches the same query", async () => {
    const bench = await benchWith([ROLLOUT, note("doc-other", "Notes", "Nobody mentioned a rollout on Friday.")])

    expect(keywordSnippet(bench.db, "rollout", rowidOf(bench, "Launch plan"))).toBe(
      "The rollout starts on Monday, and the deploy follows on Tuesday."
    )
    expect(keywordSnippet(bench.db, "rollout", rowidOf(bench, "Notes"))).toBe("Nobody mentioned a rollout on Friday.")
  })

  test("gives the start of the text when only the title matched", async () => {
    const bench = await benchWith([note("doc-long", "Signing keys", LONG)])

    const snippet = keywordSnippet(bench.db, "keys", rowidOf(bench, "Signing keys"))

    expect(snippet).toMatch(/^The first paragraph is about nothing in particular .*…$/)
  })

  test("is empty when the query matches nothing in the chunk, or holds no word to look for", async () => {
    const bench = await benchWith([ROLLOUT])
    const rowid = rowidOf(bench, "Launch plan")

    expect(keywordSnippet(bench.db, "zebra", rowid)).toBe("")
    expect(keywordSnippet(bench.db, "the of", rowid)).toBe("")
    expect(keywordSnippet(bench.db, '"rollout', rowid + 1)).toBe("")
  })
})
