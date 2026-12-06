import { KurokoError } from "../platform/errors"

export const CONNECTOR_ERROR_CODES = [
  "auth_failed",
  "forbidden",
  "rate_limited",
  "unavailable",
  "cursor_expired",
  "schema_drift",
  "stream_gone"
] as const

export type ConnectorErrorCode = (typeof CONNECTOR_ERROR_CODES)[number]

/** What a connector throws when its source cannot be read. Its message is Kuroko's own words: nothing a source said is in it. */
export abstract class ConnectorError extends KurokoError {
  abstract readonly code: ConnectorErrorCode
}

export class AuthFailedError extends ConnectorError {
  readonly code = "auth_failed"

  constructor() {
    super("the source refused the credential")
  }
}

export class ForbiddenError extends ConnectorError {
  readonly code = "forbidden"

  constructor() {
    super("the credential may not read what was asked for")
  }
}

export class RateLimitedError extends ConnectorError {
  readonly code = "rate_limited"

  constructor(
    /** When the source may be asked again, in epoch milliseconds; null when it named no time. */
    readonly retryAt: number | null,
    /** Which of the source's budgets ran out, as its rate profile names it; null when the reply did not say. */
    readonly resource: string | null = null
  ) {
    super("the source limits how often it is asked")
  }
}

export class UnavailableError extends ConnectorError {
  readonly code = "unavailable"

  constructor() {
    super("the source did not answer")
  }
}

export class CursorExpiredError extends ConnectorError {
  readonly code = "cursor_expired"

  constructor() {
    super("the source no longer takes the stream's cursor")
  }
}

export class SchemaDriftError extends ConnectorError {
  readonly code = "schema_drift"

  /** `path` says where the reply did not fit, in the schema's own keys and positions: never a value. */
  constructor(readonly path: string) {
    super(`a reply did not fit its schema at ${path}`)
  }
}

export class StreamGoneError extends ConnectorError {
  readonly code = "stream_gone"

  constructor() {
    super("the stream is no longer there to read")
  }
}

/** What the `secret` a connector is handed rejects with while the core holds no secret for the slot. It is no failure of the source. */
export class SecretNotHeldError extends KurokoError {
  readonly code = "secret_not_held"

  constructor(readonly slot: string) {
    super(`no secret is held for the slot ${slot}`)
  }
}
