import { METHODS } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { accountsWithoutCredential, orphanedSecrets, secretsOf, type ListedAccount } from "../src/main/sources/reconcile"

const ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ0"
const OTHER_ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ1"
const GONE_ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ2"
/** The accounts the shell is connecting while it connects none. */
const NONE: ReadonlySet<string> = new Set()

/**
 * An account as the core lists one it runs that was never set up and holds no secret, unless the test says otherwise.
 * It has to be one the protocol takes.
 */
function listed(accountId: string, more: Partial<ListedAccount> = {}): ListedAccount {
  const account = {
    accountId,
    source: "fixture",
    label: "Made-up account",
    status: "connected",
    managed: true,
    configured: false,
    containers: [],
    since: null,
    identity: null,
    checking: false,
    check: null,
    secrets: [{ slot: "token", held: false }],
    candidate: null,
    streams: [],
    reading: null,
    preparing: null,
    code: [],
    events: 0,
    chunks: 0,
    failures: 0,
    ...more
  }
  return METHODS["sources.list"].result.parse({ accounts: [account] }).accounts[0]
}

describe("the secrets the vault holds for one account", () => {
  it("names the secrets of one account and of no other, and no entry this build cannot read", () => {
    const held = [
      "openai.apiKey",
      `source.${ACCOUNT}.token`,
      `source.${OTHER_ACCOUNT}.token`,
      `source.${ACCOUNT}.newSlot`,
      "other.apiKey",
      `source.${ACCOUNT}.token.more`
    ]

    expect(secretsOf(ACCOUNT, held)).toEqual([`source.${ACCOUNT}.token`])
    expect(secretsOf(OTHER_ACCOUNT, held)).toEqual([`source.${OTHER_ACCOUNT}.token`])
    expect(secretsOf(GONE_ACCOUNT, held)).toEqual([])
    expect(secretsOf(ACCOUNT, [])).toEqual([])
  })

  // The dot after the id ends it: what is asked for by the start of an account's id is not that account's.
  it("names none of an account whose id only begins with the one that is asked for", () => {
    expect(secretsOf(ACCOUNT.slice(0, 25), [`source.${ACCOUNT}.token`])).toEqual([])
    expect(secretsOf("", [`source.${ACCOUNT}.token`])).toEqual([])
  })
})

describe("the vault's entries to drop", () => {
  it("names each secret of an account the core lists no more", () => {
    const held = [`source.${GONE_ACCOUNT}.token`, "openai.apiKey", `source.${ACCOUNT}.token`, `source.${OTHER_ACCOUNT}.token`]

    expect(orphanedSecrets([listed(ACCOUNT)], held)).toEqual([`source.${GONE_ACCOUNT}.token`, `source.${OTHER_ACCOUNT}.token`])
    expect(orphanedSecrets([], held)).toEqual([`source.${GONE_ACCOUNT}.token`, `source.${ACCOUNT}.token`, `source.${OTHER_ACCOUNT}.token`])
  })

  it("names none of an account that is listed, whoever runs it", () => {
    const accounts = [listed(ACCOUNT), listed(OTHER_ACCOUNT, { managed: false, secrets: [] })]

    expect(orphanedSecrets(accounts, [`source.${ACCOUNT}.token`, `source.${OTHER_ACCOUNT}.token`])).toEqual([])
  })

  it("never names a key, nor an entry whose slot or form this build cannot read", () => {
    const held = ["openai.apiKey", "other.apiKey", `source.${GONE_ACCOUNT}.newSlot`, "source.short.token"]

    expect(orphanedSecrets([], held)).toEqual([])
  })

  // An id is held against a name as a whole: a listed account whose id another's begins with is not that other.
  it("names the secret of an account that is gone when the id of a listed one is the start of its own", () => {
    expect(orphanedSecrets([listed(ACCOUNT.slice(0, 20))], [`source.${ACCOUNT}.token`])).toEqual([`source.${ACCOUNT}.token`])
  })
})

describe("the accounts to remove for want of a credential", () => {
  it("names an account the core runs that was never set up, whose source needs a secret, with none held and no entry", () => {
    expect(accountsWithoutCredential([listed(ACCOUNT)], [], NONE)).toEqual([ACCOUNT])
  })

  it("names each such account in the listing's order, whatever the file holds for others", () => {
    const accounts = [listed(OTHER_ACCOUNT), listed(GONE_ACCOUNT, { configured: true }), listed(ACCOUNT)]

    expect(accountsWithoutCredential(accounts, ["openai.apiKey", `source.${GONE_ACCOUNT}.token`], NONE)).toEqual([OTHER_ACCOUNT, ACCOUNT])
  })

  it.each<[string, Partial<ListedAccount>, string[]]>([
    ["that is configured", { configured: true }, []],
    ["the core does not run", { managed: false }, []],
    ["whose source keeps no secret", { secrets: [] }, []],
    ["of which the core holds a secret", { secrets: [{ slot: "token", held: true }] }, []],
    [
      "of which the core holds one secret of two",
      {
        secrets: [
          { slot: "token", held: false },
          { slot: "newSlot", held: true }
        ]
      },
      []
    ],
    ["the file holds an entry for under its slot", {}, [`source.${ACCOUNT}.token`]],
    ["the file holds an entry for under a slot this build cannot read", {}, [`source.${ACCOUNT}.newSlot`]]
  ])("names none for one %s", (_which, more, held) => {
    expect(accountsWithoutCredential([listed(ACCOUNT, more)], held, NONE)).toEqual([])
  })

  // A folder is added with no credential at all: its source keeps no secret, so the account never wants one.
  it("never removes a folder's account for want of a credential", () => {
    const folder = listed(ACCOUNT, { source: "localfs", label: "Made-up folder", secrets: [] })

    expect(accountsWithoutCredential([folder], [], NONE)).toEqual([])
  })

  // The dot after the id ends it: an entry of an account whose id only begins with this one's is not this one's.
  it("counts no entry of an account whose id only begins with its own", () => {
    expect(accountsWithoutCredential([listed(ACCOUNT)], [`source.${ACCOUNT}X.token`], NONE)).toEqual([ACCOUNT])
  })

  // Its credential is on its way to the vault: between the account's making and the seal it has one nowhere.
  it("leaves alone an account the shell is connecting", () => {
    const accounts = [listed(ACCOUNT), listed(OTHER_ACCOUNT)]

    expect(accountsWithoutCredential(accounts, [], new Set([ACCOUNT]))).toEqual([OTHER_ACCOUNT])
    expect(accountsWithoutCredential(accounts, [], new Set([OTHER_ACCOUNT, ACCOUNT]))).toEqual([])
    // An id is held against the set as a whole, and an account that is connected and not listed changes nothing.
    expect(accountsWithoutCredential(accounts, [], new Set([ACCOUNT.slice(0, 20), GONE_ACCOUNT]))).toEqual([ACCOUNT, OTHER_ACCOUNT])
  })
})
