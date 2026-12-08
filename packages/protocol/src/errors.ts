import * as z from "zod"

/** The stable codes of every error a client can see; a code never changes its meaning. */
export const ERROR_CODES = [
  "parse_error",
  "invalid_request",
  "method_not_found",
  "invalid_params",
  "internal",
  "not_configured",
  "not_found",
  "conflict",
  "provider_error",
  "rate_limited",
  "unavailable",
  "version_mismatch",
  "cancelled"
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

/** The JSON-RPC number sent beside each code: the five the specification reserves, and one shared number for the rest. */
export const JSON_RPC_ERROR_NUMBERS: Readonly<Record<ErrorCode, number>> = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  invalid_params: -32602,
  internal: -32603,
  not_configured: -32000,
  not_found: -32000,
  conflict: -32000,
  provider_error: -32000,
  rate_limited: -32000,
  unavailable: -32000,
  version_mismatch: -32000,
  cancelled: -32000
}

/** The error member of an error response. */
export const ERROR_OBJECT_SCHEMA = z.strictObject({
  code: z.int(),
  message: z.string(),
  data: z.strictObject({
    code: z.enum(ERROR_CODES),
    messageKey: z.string().optional(),
    details: z.unknown().optional()
  })
})

export type ErrorObject = z.infer<typeof ERROR_OBJECT_SCHEMA>

/**
 * The message key of an `answer.ask` that is refused because it brought no question and its meeting holds none to take:
 * the other side said nothing in the meeting's last two minutes.
 */
export const NO_QUESTION_HEARD = "answer.noQuestionHeard"

/**
 * The message key of a `models.list` that the provider refused for the key the core holds: the key may lack the permission to
 * list models, which says nothing of whether it can be used for answers.
 */
export const MODELS_NOT_LISTED = "models.notListedForKey"

export interface RpcErrorOptions {
  /** What an interface turns into words for the user. */
  messageKey?: string
  /** Structured facts about the failure; like the message, never user content. */
  details?: unknown
}

/** An error a client can see: a stable code, and a message for a developer that never contains user content. */
export class RpcError extends Error {
  readonly code: ErrorCode
  readonly messageKey: string | undefined
  readonly details: unknown

  constructor(code: ErrorCode, message: string, options: RpcErrorOptions = {}) {
    super(message)
    this.name = "RpcError"
    this.code = code
    this.messageKey = options.messageKey
    this.details = options.details
  }

  /** The error as it travels inside an error response. */
  toObject(): ErrorObject {
    const data: ErrorObject["data"] = { code: this.code }
    if (this.messageKey !== undefined) data.messageKey = this.messageKey
    if (this.details !== undefined) data.details = this.details
    return { code: JSON_RPC_ERROR_NUMBERS[this.code], message: this.message, data }
  }

  /** Rebuilds the error an error response carried; the stable code decides, not the JSON-RPC number. */
  static fromObject(object: ErrorObject): RpcError {
    return new RpcError(object.data.code, object.message, { messageKey: object.data.messageKey, details: object.data.details })
  }
}

/** Says where a value broke its schema and how, from schema paths and issue kinds only, so nothing received is repeated. */
export function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.code}`).join("; ")
}
