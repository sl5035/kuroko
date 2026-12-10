import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as protocol from "@kuroko/protocol"
import { ERROR_CODES, MODELS_NOT_LISTED, NO_QUESTION_HEARD, type ErrorCode } from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { failureInWords, unreadOf } from "../src/renderer/lib/unread"
import type { CoreState } from "../src/shared/types"

const READ = { data: { made: "up" }, error: null }
const NOT_READ = { data: null, error: null }
const RUNNING = { state: "ready", reason: "connected" } as const

describe("what went wrong with a call to the core, in words", () => {
  it("says that the core is not running, for a call the core was away for", () => {
    expect(failureInWords({ code: "unavailable" })).toBe("Kuroko's core is not running right now. Try again in a moment.")
  })

  it("says to check what was entered, for a value the protocol does not take", () => {
    expect(failureInWords({ code: "invalid_params" })).toBe("Kuroko can't use that value. Check what you entered, then try again.")
  })

  const others = ERROR_CODES.filter((code) => code !== "unavailable" && code !== "invalid_params")
  it.each(others.map((code): [ErrorCode] => [code]))("names the code of any other failure: %s", (code) => {
    expect(failureInWords({ code })).toBe(`Kuroko couldn't do that (${code}). Try again in a moment.`)
  })

  // The message a developer wrote stays in the shell. What does reach a window besides the code is never shown as it is.
  it("is by the code alone for a key the app has no words for, whatever else the failure carries", () => {
    expect(failureInWords({ code: "internal", messageKey: "errors.madeUp" })).toBe(
      "Kuroko couldn't do that (internal). Try again in a moment."
    )
    // A name every object has is no key either.
    expect(failureInWords({ code: "internal", messageKey: "toString" })).toBe("Kuroko couldn't do that (internal). Try again in a moment.")
  })
})

describe("what the core refused under a message key, in words", () => {
  /**
   * The message keys the protocol exports. It has no list of them: each is a text it exports under a name of its own,
   * and the one such text that is no key is the version of JSON-RPC it speaks.
   */
  const exportedKeys = Object.entries(protocol).flatMap(([name, value]) =>
    typeof value === "string" && name !== "JSON_RPC_VERSION" ? [value] : []
  )

  it("says that nothing was heard to answer, and to type the question, when the core found no question in the meeting", () => {
    expect(failureInWords({ code: "invalid_params", messageKey: NO_QUESTION_HEARD })).toBe(
      "Kuroko heard nothing from the other side in the last two minutes, so there is no question to answer. Type your question instead."
    )
  })

  // A key restricted from listing models may still answer, so the words never call it invalid.
  it("says that the provider would not list its models for the key, which says nothing of whether it answers, when a listing was refused", () => {
    expect(failureInWords({ code: "provider_error", messageKey: MODELS_NOT_LISTED })).toBe(
      "The provider would not list its models for this key. The key may lack that permission, which says nothing of whether it answers. You can still type a model's name."
    )
  })

  it("is found among what the protocol exports: the key of a question that was not heard is one of them", () => {
    expect(exportedKeys).toContain(NO_QUESTION_HEARD)
  })

  // scripts/i18n.mjs lists every text passed to t(), so a text in that list is one a translation can replace.
  it("is said in words the interface keeps for translation, for each of the protocol's keys", () => {
    const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/shared/i18n/locales/en.json")
    const listed = JSON.parse(fs.readFileSync(file, "utf8")) as string[]

    for (const messageKey of exportedKeys) expect(listed).toContain(failureInWords({ code: "internal", messageKey }))
  })

  // A key the protocol gains and the app has no words for is said by its code, which says less: that fails here.
  it.each(exportedKeys)("has words of its own for the protocol's key %s, whatever the code beside it", (messageKey) => {
    const byCode = ERROR_CODES.map((code) => failureInWords({ code }))

    for (const code of ERROR_CODES) expect(byCode).not.toContain(failureInWords({ code, messageKey }))
    expect(new Set(ERROR_CODES.map((code) => failureInWords({ code, messageKey }))).size).toBe(1)
  })
})

describe("what a section says of a call it made", () => {
  it("is nothing once the answer is there and the core runs", () => {
    expect(unreadOf(RUNNING, READ)).toBeNull()
  })

  it("is that it loads, while there is no answer and nothing went wrong", () => {
    expect(unreadOf(RUNNING, NOT_READ)).toEqual({ kind: "loading", words: "Loading…" })
    // The shell has not said yet how the core is doing.
    expect(unreadOf(null, NOT_READ)).toEqual({ kind: "loading", words: "Loading…" })
  })

  it("is what went wrong, by its code, when the core runs and the call failed", () => {
    expect(unreadOf(RUNNING, { data: null, error: { code: "internal" } })).toEqual({
      kind: "failed",
      words: "Kuroko couldn't do that (internal). Try again in a moment."
    })
  })

  it("is what went wrong beside the answer before it, when a later call failed", () => {
    expect(unreadOf(RUNNING, { ...READ, error: { code: "unavailable" } })).toEqual({
      kind: "failed",
      words: "Kuroko's core is not running right now. Try again in a moment."
    })
  })

  it.each<[CoreState, string]>([
    ["starting", "Kuroko's core is starting. What it holds shows here once it runs."],
    ["restarting", "Kuroko's core is not running: Kuroko is starting it again. What it holds shows here once it runs."],
    ["failed", "Kuroko's core is not running, and Kuroko no longer starts it. Quit Kuroko and start it again. Diagnostics says more."],
    ["stopped", "Kuroko's core is not running, and Kuroko no longer starts it. Quit Kuroko and start it again. Diagnostics says more."]
  ])("is that the core is not running while it is %s, whatever the call said", (state, words) => {
    const away = { state, reason: null }

    expect(unreadOf(away, NOT_READ)).toEqual({ kind: "away", words })
    // The shell answers a call made of a core that is away as unavailable, which only says the same again.
    expect(unreadOf(away, { data: null, error: { code: "unavailable" } })).toEqual({ kind: "away", words })
    // What was read before the core went is shown still, under the same words.
    expect(unreadOf(away, READ)).toEqual({ kind: "away", words })
  })
})
