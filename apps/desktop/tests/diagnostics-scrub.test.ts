import { describe, expect, it } from "vitest"
import { endpointHosts, exportedCoreLine, exportedShellLine, scrub, type Identity } from "../src/main/diagnostics/scrub"

/** A user, a Mac, a microphone chosen by its id and an address set in place of a provider's, made up. */
const IDENTITY: Identity = {
  home: "/Users/canary-user",
  user: "canary-user",
  host: "canary-host.local",
  microphoneId: "abc123def",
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

/** A line of the shell's log as its logger writes one: time, level padded to five characters, scope in brackets, then the rest. */
function shellLine(scope: string, rest: string, level = "INFO "): string {
  return `${AT} ${level} [${scope}] ${rest}`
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

  // Taken after the shorter, the longer host would keep every letter around the shorter's.
  it("takes the longer of two hosts whole, when its letters hold the shorter", () => {
    expect(scrub("old-proxy.example and proxy.example", { ...IDENTITY, endpoints: ["proxy.example", "old-proxy.example"] })).toBe(
      "<endpoint> and <endpoint>"
    )
  })

  it("is nothing for an address set in a provider's stead while the core has not said which", () => {
    expect(scrub("proxy.example", { ...IDENTITY, endpoints: null })).toBe("proxy.example")
  })

  // A name the system gave as nothing would be found between every two letters.
  it("is nothing for a name that is empty", () => {
    expect(scrub("a line of made-up words", { home: "", user: "", host: "", microphoneId: "", endpoints: [""] })).toBe(
      "a line of made-up words"
    )
  })

  // A settings line the shell wrote before it named the microphone as chosen or not holds the id.
  it("is <microphone> for the id of the microphone chosen, wherever it stands", () => {
    expect(scrub('changed {"source":"both","device":"abc123def","stealth":true}', IDENTITY)).toBe(
      'changed {"source":"both","device":"<microphone>","stealth":true}'
    )
    expect(scrub("xabc123defx", IDENTITY)).toBe("x<microphone>x")
  })

  it("is nothing for a microphone while the default one is used", () => {
    expect(scrub("abc123def", { ...IDENTITY, microphoneId: null })).toBe("abc123def")
  })

  // Taken after the host, the id would keep every letter around the host's.
  it("takes the microphone's id whole, before the host of an address that its letters hold", () => {
    expect(scrub("device cafe0123cafe4567", { ...IDENTITY, microphoneId: "cafe0123cafe4567", endpoints: ["cafe"] })).toBe(
      "device <microphone>"
    )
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

describe("a line of the shell's log as an export holds it", () => {
  it("is a line of one of the shell's own scopes with its time, level and scope, and the rest scrubbed", () => {
    const line = shellLine("app", `start-up failed Error: EACCES /Users/canary-user/x on canary-host.local, token ghp_${TAIL}`, "ERROR")

    expect(exportedShellLine(line, IDENTITY)).toBe(shellLine("app", "start-up failed Error: EACCES ~/x on <mac>, token ghp_Fixt…", "ERROR"))
  })

  // Any other scope keeps only its time, level and scope until it joins the list: these are every one the shell's code logs under.
  it.each([
    "answers",
    "app",
    "bridge",
    "capture",
    "core",
    "diagnostics",
    "doctor",
    "meeting",
    "permissions",
    "settings",
    "sources",
    "vault"
  ])("keeps the rest of a line of %s, a scope the shell's own code logs under", (scope) => {
    expect(exportedShellLine(shellLine(scope, 'said {"count":2}', "WARN "), IDENTITY)).toBe(shellLine(scope, 'said {"count":2}', "WARN "))
  })

  it("keeps a rest of 500 characters whole, and cuts one of 501 to its first 500 with a mark", () => {
    expect(exportedShellLine(shellLine("app", "a".repeat(500)), IDENTITY)).toBe(shellLine("app", "a".repeat(500)))
    expect(exportedShellLine(shellLine("app", "a".repeat(501)), IDENTITY)).toBe(shellLine("app", `${"a".repeat(500)}…[cut]`))
  })

  // Cut first, a token could be left too short for its shape to be known, and keep more of itself than its stub does.
  it("scrubs the rest before it cuts it", () => {
    const rest = `${"a".repeat(481)} ghp_${TAIL}`

    expect(exportedShellLine(shellLine("app", rest), IDENTITY)).toBe(shellLine("app", `${"a".repeat(481)} ghp_Fixt…`))
  })

  // Until the shell said only whether a microphone was chosen, each change of settings named the one chosen then by its id.
  it.each([
    ["a microphone chosen before the one chosen now", "f00dfeedcafe1234", IDENTITY],
    ["a microphone chosen before the default one now", "f00dfeedcafe1234", { ...IDENTITY, microphoneId: null }],
    ["a microphone whose id holds a quote", 'f00d"feed', IDENTITY]
  ])("is <microphone> for the id of %s", (_what, device, identity) => {
    const line = shellLine("settings", `changed ${JSON.stringify({ source: "both", device, stealth: true })}`)

    expect(exportedShellLine(line, identity)).toBe(
      shellLine("settings", 'changed {"source":"both","device":"<microphone>","stealth":true}')
    )
  })

  it("keeps the default microphone as the shell named it", () => {
    const line = shellLine("settings", 'changed {"source":"both","device":"default","stealth":true}')

    expect(exportedShellLine(line, { ...IDENTITY, microphoneId: null })).toBe(line)
  })

  // A window's text and the console's are written as they came, and may quote anything a meeting or a source said.
  it.each(["renderer:chat", "ui:settings", "console:main", "zebra"])("keeps only the length of the rest of a line of %s", (scope) => {
    expect(exportedShellLine(shellLine(scope, "said made-up quokka-words", "ERROR"), IDENTITY)).toBe(
      shellLine(scope, "[25 characters left out]", "ERROR")
    )
  })

  it.each([
    ["a line of the core's log", coreLine()],
    ["a line of plain text", "not a line of the shell's"],
    ["an empty line", ""],
    ["a line whose level the shell's logger never writes", `${AT} FATAL [app] starting`],
    ["a line whose level is not padded to five characters", `${AT} INFO [app] starting`],
    ["a line whose time is no time the logger writes", "quokka-word INFO  [app] starting"],
    ["a line with an empty scope", `${AT} INFO  [] starting`],
    ["a line whose scope runs past 100 characters", `${AT} INFO  [${"a".repeat(101)}] starting`],
    ["a line cut short in its scope", `${AT} INFO  [app`],
    ["a line written before the logger escaped a carriage return", `${AT} INFO  [app] made up\rquokka-word`]
  ])("is none for %s", (_what, line) => {
    expect(exportedShellLine(line, IDENTITY)).toBeNull()
  })
})
