import { describe, expect, test } from "vitest"
import {
  claimIdOf,
  decisionSentenceKeyOf,
  entityIdOf,
  episodeIdOf,
  extractedClaimIdOf,
  extractionDerivationIdOf,
  identityIdOf,
  principalIdOf,
  recordDerivationIdOf,
  topicIdOf,
  type ClaimName,
  type ExtractedClaimName,
  type StatementPlace
} from "../../src/ledger/ids"
import type { NewClaim } from "../../src/store/claims"
import { said } from "./support"

const OBJECT = { accountId: "acct-work", source: "linear", objectId: "issue:ENG-101" }
const KEY = { subjectId: "entity-eng-101", predicate: "owner" }
const AT = "2026-10-10T10:05:00.000Z"
const NAME: ClaimName = { ...OBJECT, ...KEY, op: "set", valueKey: "theo", effectiveFrom: AT, ordinal: 0 }
// A message of a thread that says who owns the issue, in the words from its 8th character to its 37th.
const MESSAGE = { accountId: "acct-chat", source: "slack", objectId: "message:m2" }
const EXTRACTED: ExtractedClaimName = {
  ...MESSAGE,
  ...KEY,
  unitKey: "thread:m1",
  valueKey: "theo",
  effectiveFrom: AT,
  quoteStart: 8,
  quoteEnd: 37
}
// Where that message states a decision: its 12th version, from the 8th character of its text to the 42nd.
const PLACE: StatementPlace = { ...MESSAGE, eventSeq: 12, quoteStart: 8, quoteEnd: 42 }
const HEX_DIGEST = /^[0-9a-f]{64}$/

describe("a derived id", () => {
  test("is the SHA-256, in 64 hex characters, of what names the thing", () => {
    expect(entityIdOf(OBJECT)).toBe("42aadd3975d442dd6c827a00e2232a56043e51b31ad5e5cc3e5afe162860b273")
    expect(identityIdOf("acct-work", "linear", "linear:user:u-theo")).toBe(
      "79ebb126665f9e685bb79d25c2ab01d4325ee8190702cd10c747728678204c98"
    )
    expect(claimIdOf(NAME)).toBe("81976d27112c59bcecaa3862d49fc43fcbe0cd8609397fd96cb7d6693b3b3ea9")
    expect(episodeIdOf(KEY, "theo", AT)).toBe("2fc96255d7db20ee7e999a978364107dbd975a6655b22f78cfddeefb4a671751")
    expect(recordDerivationIdOf("rules-1", ["event-b", "event-a"])).toBe("cdc08511b8373368c5cb49afb914ede95bfce60581dff1488d1220951711d0c3")
    expect(extractedClaimIdOf(EXTRACTED)).toBe("dbe00857dd72c1b09bc569f857567f8588bf27e496555b6610994fc10337f5f8")
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1", ["event-b", "event-a"])).toBe(
      "f159674c771861b08408c67dc4fc7dcf05e3460ce4ffd7f5879e0cb54076715d"
    )
  })

  test("of the person made for an identity is the hash of that identity's id, and another than the identity's own", () => {
    const identity = identityIdOf("acct-work", "linear", "linear:user:u-theo")

    expect(principalIdOf(identity)).toBe("b28fa4c47c6b1c0ee40d709675eb4f43abcb02644ce9fd88a42303cd44fe66c2")
    expect(principalIdOf(identity)).not.toBe(identity)
    expect(principalIdOf(identityIdOf("acct-work", "linear", "linear:user:u-maya"))).not.toBe(principalIdOf(identity))
  })

  test("is another for an entity and for an identity that three equal strings name", () => {
    expect(entityIdOf({ accountId: "a", source: "b", objectId: "c" })).not.toBe(identityIdOf("a", "b", "c"))
  })

  test("does not let one part run into the next", () => {
    const key = { subjectId: "s", predicate: "owner" }

    expect(identityIdOf("a", "b", "cd")).not.toBe(identityIdOf("a", "bc", "d"))
    expect(episodeIdOf(key, "", "x")).not.toBe(episodeIdOf(key, "x", ""))
  })

  test.each(["accountId", "source", "objectId"] as const)("of an entity changes with its %s", (part) => {
    expect(entityIdOf({ ...OBJECT, [part]: "another" })).not.toBe(entityIdOf(OBJECT))
  })

  test("of a stretch changes with its subject, its predicate, its value and its start, each by itself", () => {
    const id = episodeIdOf(KEY, "theo", AT)

    expect(episodeIdOf({ ...KEY, subjectId: "entity-eng-102" }, "theo", AT)).not.toBe(id)
    expect(episodeIdOf({ ...KEY, predicate: "status" }, "theo", AT)).not.toBe(id)
    expect(episodeIdOf(KEY, "maya", AT)).not.toBe(id)
    expect(episodeIdOf(KEY, "theo", "2026-10-10T10:05:00.001Z")).not.toBe(id)
  })

  test.each([
    ["accountId", "acct-home"],
    ["source", "github"],
    ["objectId", "issue:ENG-102"],
    ["subjectId", "entity-eng-102"],
    ["predicate", "status"],
    ["op", "add"],
    ["valueKey", "maya"],
    ["effectiveFrom", "2026-10-10T10:05:00.001Z"],
    ["ordinal", 1]
  ] as const)("of a claim changes with its %s", (part, other) => {
    expect(claimIdOf({ ...NAME, [part]: other })).not.toBe(claimIdOf(NAME))
  })

  test("of a claim is the same whatever else the claim holds", () => {
    const whole = said({ value: "theo", at: AT })
    const other: NewClaim = { ...whole, valueText: "Theo Brandt", tier: 2, eventSeq: 99, effectiveBasis: "created" }

    expect(whole).toMatchObject(NAME)
    expect(claimIdOf(other)).toBe(claimIdOf(NAME))
    expect(whole.id).toBe(claimIdOf(NAME))
  })

  test("of a reading by code is the same for the same rules and versions in any order, and another for other rules or another version", () => {
    const id = recordDerivationIdOf("rules-1", ["event-a", "event-b"])

    expect(recordDerivationIdOf("rules-1", ["event-b", "event-a"])).toBe(id)
    expect(recordDerivationIdOf("rules-2", ["event-a", "event-b"])).not.toBe(id)
    // A version more, as when the item changed, and a version fewer, as when a deletion took the content of an older one.
    expect(recordDerivationIdOf("rules-1", ["event-a", "event-b", "event-c"])).not.toBe(id)
    expect(recordDerivationIdOf("rules-1", ["event-a"])).not.toBe(id)
    expect(recordDerivationIdOf("rules-1", [])).toMatch(/^[0-9a-f]{64}$/)
  })

  test.each([
    ["accountId", "acct-home"],
    ["source", "notion"],
    ["unitKey", "window:C1:2026-10-10T10:00:00.000Z"],
    ["objectId", "message:m3"],
    ["subjectId", "entity-eng-102"],
    ["predicate", "status"],
    ["valueKey", "maya"],
    ["effectiveFrom", "2026-10-10T10:05:00.001Z"],
    ["quoteStart", 9],
    ["quoteEnd", 38]
  ] as const)("of a claim a model read changes with its %s", (part, other) => {
    expect(extractedClaimIdOf({ ...EXTRACTED, [part]: other })).not.toBe(extractedClaimIdOf(EXTRACTED))
  })

  test("of a claim a model read is another than that of a claim code read of the same object, key, value and time", () => {
    const name: ClaimName = { ...MESSAGE, ...KEY, op: "set", valueKey: "theo", effectiveFrom: AT, ordinal: 8 }

    expect(extractedClaimIdOf(EXTRACTED)).not.toBe(claimIdOf(name))
  })

  test("of a reading by a model is the same for the same versions in any order, and another for other rules, instructions, model or versions", () => {
    const id = extractionDerivationIdOf("rules-1", "prompt-1", "model-1", ["event-a", "event-b"])

    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1", ["event-b", "event-a"])).toBe(id)
    expect(extractionDerivationIdOf("rules-2", "prompt-1", "model-1", ["event-a", "event-b"])).not.toBe(id)
    expect(extractionDerivationIdOf("rules-1", "prompt-2", "model-1", ["event-a", "event-b"])).not.toBe(id)
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-2", ["event-a", "event-b"])).not.toBe(id)
    // A version more, as when a reply joined the thread, a version fewer, and another version of a member.
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1", ["event-a", "event-b", "event-c"])).not.toBe(id)
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1", ["event-a"])).not.toBe(id)
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1", ["event-a", "event-b2"])).not.toBe(id)
    // The rules do not run into the instructions, nor the model into the first version.
    expect(extractionDerivationIdOf("rules-1prompt-1", "", "model-1", ["event-a", "event-b"])).not.toBe(id)
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1event-a", ["event-b"])).not.toBe(id)
    expect(id).not.toBe(recordDerivationIdOf("rules-1", ["event-a", "event-b"]))
  })

  test("of a claim a model read and of the reading are digests of names, which hold no word of what was read", () => {
    expect(extractedClaimIdOf(EXTRACTED)).toMatch(HEX_DIGEST)
    expect(extractionDerivationIdOf("rules-1", "prompt-1", "model-1", [])).toMatch(HEX_DIGEST)
  })

  test("of a topic is the digest, in 64 hex characters, of where the statement that founded it stands", () => {
    expect(topicIdOf(PLACE)).toBe("47d379909cfcc71aeb21c0ec2bf2023717dd8fef013bcc8be388ad04819c8466")
    expect(topicIdOf(PLACE)).toMatch(HEX_DIGEST)
  })

  test("of a topic is the same for two statements at one place, whatever words stand there", () => {
    const capAtThree = { ...PLACE, quote: "cap webhook retries at 3" }
    const capAtFive = { ...PLACE, quote: "cap webhook retries at 5" }

    expect(topicIdOf(capAtThree)).toBe(topicIdOf(capAtFive))
    expect(topicIdOf(capAtThree)).toBe(topicIdOf(PLACE))
  })

  test.each([
    ["accountId", "acct-home"],
    ["source", "notion"],
    ["objectId", "message:m3"],
    ["eventSeq", 13],
    ["quoteStart", 9],
    ["quoteEnd", 43]
  ] as const)("of a topic changes with its statement's %s", (part, other) => {
    expect(topicIdOf({ ...PLACE, [part]: other })).not.toBe(topicIdOf(PLACE))
  })

  test("of a topic is never the id of the entity its statement's object is", () => {
    expect(topicIdOf(PLACE)).not.toBe(entityIdOf(MESSAGE))
  })
})

describe("decisionSentenceKeyOf", () => {
  const SENTENCE = "We keep the old billing path readable until the cutover"

  test("is a sentence's key: the word, a colon and the digest, in 64 hex characters, of the text folded as names are", () => {
    expect(decisionSentenceKeyOf(SENTENCE)).toBe("sentence:130a323bf7b6820457fedd7cdfb0deb74b20ccd806800c891c20d2bc21138173")
    expect(decisionSentenceKeyOf(SENTENCE)).toMatch(/^sentence:[0-9a-f]{64}$/)
  })

  test("is the same for one text in other capitals and spacing, and another for other words", () => {
    const key = decisionSentenceKeyOf(SENTENCE)

    expect(decisionSentenceKeyOf("we keep THE old billing path   readable until the cutover.")).toBe(key)
    expect(decisionSentenceKeyOf(" We keep the old\tbilling path readable\nuntil the cutover ")).toBe(key)
    expect(decisionSentenceKeyOf("We keep the new billing path readable until the cutover")).not.toBe(key)
  })

  test("holds no word of the text it is made of", () => {
    const key = decisionSentenceKeyOf(SENTENCE)

    for (const word of SENTENCE.toLowerCase().split(" ")) expect(key, word).not.toContain(word)
  })
})
