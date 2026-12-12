import type { StoredDecisionClaim } from "@kuroko/core/bench"
import { describe, expect, test } from "vitest"
import { pooledScore, scoreReading } from "../../src/reading/score"
import type { ClaimOrigin, ReadingTruth, TrueLookAlike, TrueStatement } from "../../src/reading/truth"
import { wilsonInterval } from "../../src/scoring/stats"

const EARLY = "2026-07-01T10:00:00.000Z"
const LATE = "2026-08-03T10:40:00.000Z"

/** Two lines that decide the loader's retry cap, the design's two versions of the warehouse's target, and a cutoff changed by reference. */
const CAP_IN_CHAT = statement("pipeline/the retry cap", "chat", "first", "slack", "message:C01/1")
const CAP_AT_SYNC = statement("pipeline/the retry cap", "meeting", "same", "meeting", "transcript_segment:pipeline-sync/4")
const TARGET_FIRST = { ...statement("pipeline/the freshness target", "document", "first", "gdrive", "document:plan"), inLastVersion: false }
const TARGET_NOW = { ...statement("pipeline/the freshness target", "document", "other", "gdrive", "document:plan"), at: LATE }
const CUTOFF = statement("pipeline/the cutoff", "chat", "reference", "slack", "message:C01/2")
/** An echo of the cap, a proposal for the cutoff and a narrower case of the target. */
const ECHO = lookAlike("pipeline/the retry cap", "echo", "chat", "slack", "message:C01/3")
const PROPOSAL = lookAlike("pipeline/the cutoff", "proposal", "meeting", "meeting", "transcript_segment:pipeline-sync/9")
const NARROWER = lookAlike("pipeline/the freshness target", "narrower", "chat", "slack", "message:C01/4")

const TRUTH: ReadingTruth = {
  statements: [CAP_IN_CHAT, CAP_AT_SYNC, TARGET_FIRST, TARGET_NOW, CUTOFF],
  lookAlikes: [ECHO, PROPOSAL, NARROWER],
  originOf({ source, objectId }): ClaimOrigin {
    // The document's last version holds the target as it now stands; every other line is the one object it went to.
    if (source === "gdrive") return { statement: TARGET_NOW }
    const statement = [CAP_IN_CHAT, CAP_AT_SYNC, CUTOFF].find(({ object }) => object.objectId === objectId)
    if (statement !== undefined) return { statement }
    const lookAlike = [ECHO, PROPOSAL, NARROWER].find(({ object }) => object.objectId === objectId)
    return lookAlike === undefined ? undefined : { lookAlike }
  }
}

/** The claims a reading kept: the cap on one topic from chat and the meeting, and again on a second topic, which the target shares. */
const CLAIMS: StoredDecisionClaim[] = [
  claim("c1", "topic-cap", CAP_IN_CHAT.object, "decides"),
  claim("c2", "topic-cap", CAP_AT_SYNC.object, "states"),
  claim("c3", "topic-other", CAP_AT_SYNC.object, "decides"),
  claim("c4", "topic-other", TARGET_NOW.object, "states"),
  claim("c5", "topic-cap", ECHO.object, "states"),
  claim("c6", "topic-chatter", { source: "slack", objectId: "message:C01/5" }, "decides")
]

function statement(
  decision: string,
  place: TrueStatement["place"],
  wording: TrueStatement["wording"],
  source: TrueStatement["object"]["source"],
  objectId: string
): TrueStatement {
  return { decision, value: "3", place, wording, object: { source, objectId }, at: EARLY, inLastVersion: true }
}

function lookAlike(
  decision: string,
  kind: TrueLookAlike["kind"],
  place: TrueLookAlike["place"],
  source: TrueLookAlike["object"]["source"],
  objectId: string
): TrueLookAlike {
  return { decision, kind, place, object: { source, objectId } }
}

function claim(id: string, topicId: string, object: { source: string; objectId: string }, speechAct: string): StoredDecisionClaim {
  return { id, topicId, ...object, occurredAt: LATE, quoteStart: 0, quoteEnd: 12, quote: "the cap is 3", speechAct, tier: 2 }
}

describe("a home's reading scored against the generator's truth", () => {
  test("counts a statement read where a claim was read from its line, leaving out what the document's last version no longer holds", () => {
    const { statements } = scoreReading(TRUTH, CLAIMS)

    expect(statements).toEqual({
      all: { hits: 3, n: 4, share: 0.75 },
      byPlace: { chat: { hits: 1, n: 2, share: 0.5 }, meeting: { hits: 1, n: 1, share: 1 }, document: { hits: 1, n: 1, share: 1 } },
      byWording: {
        first: { hits: 1, n: 1, share: 1 },
        same: { hits: 1, n: 1, share: 1 },
        other: { hits: 1, n: 1, share: 1 },
        reference: { hits: 0, n: 1, share: 0 }
      },
      notInLastVersion: 1
    })
  })

  test("counts a look-alike line read as a decision where a claim was read from it, with the speech acts of those claims", () => {
    const { lookAlikes } = scoreReading(TRUTH, CLAIMS)

    expect(lookAlikes).toEqual({
      all: { lines: { hits: 1, n: 3, share: 1 / 3 }, speechActs: { states: 1 } },
      byKind: {
        echo: { lines: { hits: 1, n: 1, share: 1 }, speechActs: { states: 1 } },
        proposal: { lines: { hits: 0, n: 1, share: 0 }, speechActs: {} },
        narrower: { lines: { hits: 0, n: 1, share: 0 }, speechActs: {} }
      }
    })
  })

  test("links over the pairs of claims read from statements: one topic for one decision, and one decision on one topic", () => {
    const { claims, linking, otherClaims } = scoreReading(TRUTH, CLAIMS)

    // c1-c2 share a topic and a decision; c3-c4 a topic alone; c1-c3 and c2-c3 a decision alone.
    expect(linking).toEqual({
      claims: 4,
      precision: { hits: 1, n: 2, share: 0.5 },
      recall: { hits: 1, n: 3, share: 1 / 3 },
      topicsPerDecision: { "1": 1, "2": 1 },
      decisionsPerTopic: { "1": 1, "2": 1 }
    })
    expect({ claims, otherClaims }).toEqual({ claims: 6, otherClaims: 1 })
  })

  test("gives no share where nothing was there to count", () => {
    const score = scoreReading({ statements: [], lookAlikes: [], originOf: () => undefined }, [])

    expect(score.statements.all).toEqual({ hits: 0, n: 0, share: null })
    expect(score.linking).toEqual({
      claims: 0,
      precision: { hits: 0, n: 0, share: null },
      recall: { hits: 0, n: 0, share: null },
      topicsPerDecision: {},
      decisionsPerTopic: {}
    })
  })
})

describe("the readings of several homes pooled", () => {
  test("add up every count, speech act and spread, and give each share its Wilson interval at 95%", () => {
    const one = scoreReading(TRUTH, CLAIMS)
    const other = scoreReading(TRUTH, CLAIMS.slice(0, 2))

    const pooled = pooledScore([one, other])

    expect(pooled.claims).toBe(8)
    expect(pooled.statements.all).toEqual({ hits: 5, n: 8, share: 5 / 8, interval: wilsonInterval(5, 8) })
    expect(pooled.statements.byWording.reference).toEqual({ hits: 0, n: 2, share: 0, interval: wilsonInterval(0, 2) })
    expect(pooled.statements.notInLastVersion).toBe(2)
    expect(pooled.lookAlikes.all).toEqual({
      lines: { hits: 1, n: 6, share: 1 / 6, interval: wilsonInterval(1, 6) },
      speechActs: { states: 1 }
    })
    expect(pooled.linking).toEqual({
      claims: 6,
      precision: { hits: 2, n: 3, share: 2 / 3, interval: wilsonInterval(2, 3) },
      recall: { hits: 2, n: 4, share: 0.5, interval: wilsonInterval(2, 4) },
      topicsPerDecision: { "1": 2, "2": 1 },
      decisionsPerTopic: { "1": 2, "2": 1 }
    })
    expect(pooled.otherClaims).toBe(1)
  })
})
