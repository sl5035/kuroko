import { describe, expect, test } from "vitest"
import * as errors from "../../src/connectors/errors"
import {
  AuthFailedError,
  CONNECTOR_ERROR_CODES,
  ConnectorError,
  CursorExpiredError,
  ForbiddenError,
  RateLimitedError,
  SchemaDriftError,
  SecretNotHeldError,
  StreamGoneError,
  UnavailableError
} from "../../src/connectors/errors"
import { failureCode } from "../../src/ingest/encoding"
import { KurokoError } from "../../src/platform/errors"
import { errorFields } from "../../src/platform/logger"

/** One error of each class a connector throws, with the name, the code and the sentence it is held to. */
const FAILURES: [name: string, code: string, message: string, err: ConnectorError][] = [
  ["AuthFailedError", "auth_failed", "the source refused the credential", new AuthFailedError()],
  ["ForbiddenError", "forbidden", "the credential may not read what was asked for", new ForbiddenError()],
  ["RateLimitedError", "rate_limited", "the source limits how often it is asked", new RateLimitedError(null)],
  ["UnavailableError", "unavailable", "the source did not answer", new UnavailableError()],
  ["CursorExpiredError", "cursor_expired", "the source no longer takes the stream's cursor", new CursorExpiredError()],
  ["SchemaDriftError", "schema_drift", "a reply did not fit its schema at data.nodes.0.id", new SchemaDriftError("data.nodes.0.id")],
  ["StreamGoneError", "stream_gone", "the stream is no longer there to read", new StreamGoneError()]
]

describe("the errors a connector throws", () => {
  test("name seven ways a read can fail", () => {
    expect(CONNECTOR_ERROR_CODES).toEqual([
      "auth_failed",
      "forbidden",
      "rate_limited",
      "unavailable",
      "cursor_expired",
      "schema_drift",
      "stream_gone"
    ])
  })

  test("have a class for each of the seven, and no other", () => {
    const classes = Object.values(errors).flatMap((exported) =>
      typeof exported === "function" && exported.prototype instanceof ConnectorError ? [exported.name] : []
    )

    expect(FAILURES.map(([, code]) => code)).toEqual(CONNECTOR_ERROR_CODES)
    expect(classes.sort()).toEqual(FAILURES.map(([name]) => name).sort())
  })

  // A stream's last error is stored as failureCode gives it, and a log is given the message: neither holds a word of the source's.
  test.each(FAILURES)("%s has the code %s, and says what failed in a sentence of Kuroko's own", (name, code, message, err) => {
    expect(err).toBeInstanceOf(ConnectorError)
    expect(err).toBeInstanceOf(KurokoError)
    expect(err.code).toBe(code)
    expect(err.name).toBe(name)
    expect(err.name).toMatch(/Error$/)
    expect(err.message).toBe(message)
    expect(failureCode(err)).toBe(code)
  })

  test("a rate limit carries when to ask again and which budget ran out", () => {
    expect(new RateLimitedError(1_765_000_000_000)).toMatchObject({ retryAt: 1_765_000_000_000, resource: null })
    expect(new RateLimitedError(null, "core")).toMatchObject({ retryAt: null, resource: "core" })
  })

  test("a drift carries where the reply did not fit", () => {
    const drift = new SchemaDriftError("data.issues.nodes.3.assignee.id")

    expect(drift.path).toBe("data.issues.nodes.3.assignee.id")
    expect(drift.message).toBe("a reply did not fit its schema at data.issues.nodes.3.assignee.id")
  })

  test("a log gets the error's own words", () => {
    expect(errorFields(new AuthFailedError())).toEqual({ error: "AuthFailedError", message: "the source refused the credential" })
  })
})

describe("SecretNotHeldError", () => {
  test("is no failure of the source: it is none of the seven, and its code is none of theirs", () => {
    const notHeld = new SecretNotHeldError("token")

    expect(notHeld).not.toBeInstanceOf(ConnectorError)
    expect(notHeld).toBeInstanceOf(KurokoError)
    expect(notHeld.code).toBe("secret_not_held")
    expect(CONNECTOR_ERROR_CODES).not.toContain(notHeld.code)
    expect(failureCode(notHeld)).toBe("secret_not_held")
  })

  test("names the slot no secret is held for", () => {
    const notHeld = new SecretNotHeldError("token")

    expect(notHeld.slot).toBe("token")
    expect(notHeld.name).toBe("SecretNotHeldError")
    expect(notHeld.message).toBe("no secret is held for the slot token")
  })
})
