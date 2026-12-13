import { describe, expect, test } from "vitest"
import { claimIdOf, entityIdOf, episodeIdOf, identityIdOf, principalIdOf, recordDerivationIdOf, type ClaimName } from "../../src/ledger/ids"
import type { NewClaim } from "../../src/store/claims"
import { said } from "./support"

const OBJECT = { accountId: "acct-work", source: "linear", objectId: "issue:ENG-101" }
const KEY = { subjectId: "entity-eng-101", predicate: "owner" }
const AT = "2026-10-10T10:05:00.000Z"
const NAME: ClaimName = { ...OBJECT, ...KEY, op: "set", valueKey: "theo", effectiveFrom: AT, ordinal: 0 }

describe("a derived id", () => {
  test("is the SHA-256, in 64 hex characters, of what names the thing", () => {
    expect(entityIdOf(OBJECT)).toBe("42aadd3975d442dd6c827a00e2232a56043e51b31ad5e5cc3e5afe162860b273")
    expect(identityIdOf("acct-work", "linear", "linear:user:u-theo")).toBe(
      "79ebb126665f9e685bb79d25c2ab01d4325ee8190702cd10c747728678204c98"
    )
    expect(claimIdOf(NAME)).toBe("81976d27112c59bcecaa3862d49fc43fcbe0cd8609397fd96cb7d6693b3b3ea9")
    expect(episodeIdOf(KEY, "theo", AT)).toBe("2fc96255d7db20ee7e999a978364107dbd975a6655b22f78cfddeefb4a671751")
    expect(recordDerivationIdOf("rules-1", ["event-b", "event-a"])).toBe("cdc08511b8373368c5cb49afb914ede95bfce60581dff1488d1220951711d0c3")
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
})
