import { describe, expect, it } from "vitest"
import { endpointHosts, exportedCoreLine, scrub, type Identity } from "../src/main/diagnostics/scrub"

/** A user, a Mac and an address set in place of a provider's, made up. */
const IDENTITY: Identity = {
  home: "/Users/canary-user",
  user: "canary-user",
  host: "canary-host.local",
  endpoints: ["proxy.example"]
}
// Key-shaped values are assembled here, so that no file in the repository holds anything a secret scanner would flag.
const TAIL = "Fixture0".repeat(5)
/** When a made-up line of the core's log was written. */
const AT = "2026-12-08T14:03:22.123Z"

/** A line of the core's log as its logger writes one: time, level, scope and event, then the record's own members. */
function coreLine(members: Record<string, unknown> = {}, scope = "http", event = "request"): string {
  return JSON.stringify({ t: AT, level: "info", scope, event, ...members })
}

describe("what an export writes in place of what names this Mac, its user and the addresses set in providers' stead", () => {
  it("is ~ for the home folder, wherever it stands", () => {
    expect(scrub("/Users/canary-user/Library", IDENTITY)).toBe("~/Library")
    expect(scrub("file=/Users/canary-user/Library/Kuroko/db/kuroko.db", IDENTITY)).toBe("file=~/Library/Kuroko/db/kuroko.db")
  })

  it("is <user> for the user's name standing as a word of its own, and nothing in a longer word that holds it", () => {
    expect(scrub("canary-user", IDENTITY)).toBe("<user>")
    expect(scrub("signed in as canary-user.", IDENTITY)).toBe("signed in as <user>.")
    expect(scrub("canary-users", IDENTITY)).toBe("canary-users")
  })

  it("is <mac> for this Mac's name and for its part before the first dot", () => {
    expect(scrub("canary-host.local", IDENTITY)).toBe("<mac>")
    expect(scrub("canary-host", IDENTITY)).toBe("<mac>")
    expect(scrub("canary-hosts", IDENTITY)).toBe("canary-hosts")
  })

  // A path on this Mac's disk names the same folder in any case, and a name for a host is the same in any case.
  it("is the same for each of them written in another case", () => {
    expect(scrub("/USERS/Canary-User/Library", IDENTITY)).toBe("~/Library")
    expect(scrub("Canary-User on CANARY-HOST", IDENTITY)).toBe("<user> on <mac>")
  })

  it("takes a sign in a name for itself, never for a pattern", () => {
    const dotted: Identity = { ...IDENTITY, home: "/Users/canary.user", user: "canary.user" }

    expect(scrub("/Users/canary.user/Library and /Users/canaryXuser/Library", dotted)).toBe("~/Library and /Users/canaryXuser/Library")
    expect(scrub("canary.user and canaryXuser", dotted)).toBe("<user> and canaryXuser")
  })

  it("is <endpoint> for the host of an address set in a provider's stead, in any case and wherever it stands", () => {
    expect(scrub("PROXY.Example:8443/v1", IDENTITY)).toBe("<endpoint>:8443/v1")
    expect(scrub("request to https://proxy.example/v1/chat refused", IDENTITY)).toBe("request to https://<endpoint>/v1/chat refused")
  })

  it("is nothing for an address set in a provider's stead while the core has not said which", () => {
    expect(scrub("proxy.example", { ...IDENTITY, endpoints: null })).toBe("proxy.example")
  })

  // A name the system gave as nothing would be found between every two letters.
  it("is nothing for a name that is empty", () => {
    expect(scrub("a line of made-up words", { home: "", user: "", host: "", endpoints: [""] })).toBe("a line of made-up words")
  })

  it("cuts keys and tokens to the stub the core's log keeps of them", () => {
    expect(scrub(`key sk-${TAIL}`, IDENTITY)).toBe("key sk-Fixture0…")
    expect(scrub(`token ghp_${TAIL}`, IDENTITY)).toBe("token ghp_Fixt…")
    expect(scrub(`key lin_api_${TAIL}`, IDENTITY)).toBe("key lin_api_Fixt…")
  })
})

describe("the hosts of the addresses set in providers' stead", () => {
  it("are the hostname of each address set for a model provider or a speech-to-text provider, lowercased", () => {
    const hosts = endpointHosts({
      "models.endpoints": { openai: "https://Proxy.Example:8443/v1", anthropic: "http://localhost:8080" },
      "stt.endpoints": { deepgram: "wss://SPEECH.example:8443/stream" }
    })

    expect(hosts).toEqual(["proxy.example", "localhost", "speech.example"])
  })

  it("are none when no address is set", () => {
    expect(endpointHosts({ "models.endpoints": {}, "stt.endpoints": {} })).toEqual([])
  })
})

describe("a line of the core's log as an export holds it", () => {
  it("is the record rebuilt: its time, level, scope and event, and each number, boolean and null as it was", () => {
    const line = coreLine({ host: "api.openai.com", method: "POST", status: 200, durationMs: 412.5, ownAddress: false, code: null })

    expect(exportedCoreLine(line, IDENTITY)).toBe(line)
  })

  it("keeps a string of 200 characters whole, and cuts one of 201 to its first 200 with a mark", () => {
    expect(exportedCoreLine(coreLine({ message: "a".repeat(200) }), IDENTITY)).toBe(coreLine({ message: "a".repeat(200) }))
    expect(exportedCoreLine(coreLine({ message: "a".repeat(201) }), IDENTITY)).toBe(coreLine({ message: `${"a".repeat(200)}…[cut]` }))
  })

  // Cut first, a token could be left too short for its shape to be known, and keep more of itself than its stub does.
  it("scrubs a string before it cuts it", () => {
    const message = `${"a".repeat(181)} ghp_${TAIL}`

    expect(exportedCoreLine(coreLine({ message }), IDENTITY)).toBe(coreLine({ message: `${"a".repeat(181)} ghp_Fixt…` }))
  })

  it("has every string scrubbed", () => {
    const line = coreLine(
      {
        provider: "openai",
        hosts: "PROXY.example api.openai.com",
        file: "/Users/canary-user/Library/kuroko.db",
        message: `key sk-${TAIL}`
      },
      "models",
      "provider_built"
    )

    expect(exportedCoreLine(line, IDENTITY)).toBe(
      coreLine(
        { provider: "openai", hosts: "<endpoint> api.openai.com", file: "~/Library/kuroko.db", message: "key sk-Fixture0…" },
        "models",
        "provider_built"
      )
    )
  })

  it("leaves out a member whose value is an object or a list, and one whose name is no plain identifier", () => {
    const line = coreLine({
      status: 503,
      details: { said: "made-up words" },
      hosts: ["proxy.example"],
      "said it": "made-up words",
      "1st": 1
    })

    expect(exportedCoreLine(line, IDENTITY)).toBe(coreLine({ status: 503 }))
  })

  it.each([
    ["a line cut short", '{"t":'],
    ["a line of plain text", `${AT} INFO  [app] starting`],
    ["an empty line", ""],
    ["a list", JSON.stringify([AT, "info", "http", "request"])],
    ["a record with a level the core's log never writes", JSON.stringify({ t: AT, level: "fatal", scope: "http", event: "request" })],
    ["a record with no event", JSON.stringify({ t: AT, level: "info", scope: "http" })],
    ["a record whose time is a number", JSON.stringify({ t: 1_765_202_602_123, level: "info", scope: "http", event: "request" })]
  ])("is none for %s", (_what, line) => {
    expect(exportedCoreLine(line, IDENTITY)).toBeNull()
  })

  // Where the core's log names a host: while the core has not said which hosts were set in providers' stead, none may stay.
  it("keeps only the length of host, hosts and message when the endpoints are not known, and every other member as it is", () => {
    const line = coreLine({ host: "proxy.example:8443", hosts: "proxy.example", message: "request to proxy.example refused", status: 403 })

    expect(exportedCoreLine(line, { ...IDENTITY, endpoints: null })).toBe(
      coreLine({
        host: "[18 characters left out]",
        hosts: "[13 characters left out]",
        message: "[32 characters left out]",
        status: 403
      })
    )
  })
})
