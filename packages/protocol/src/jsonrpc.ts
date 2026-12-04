import * as z from "zod"
import { describeIssues, ERROR_OBJECT_SCHEMA, RpcError } from "./errors"

export const JSON_RPC_VERSION = "2.0"

const VERSION_SCHEMA = z.literal(JSON_RPC_VERSION)

export const JSON_RPC_ID_SCHEMA = z.union([z.int(), z.string()])

export type JsonRpcId = z.infer<typeof JSON_RPC_ID_SCHEMA>

/** A call that expects a response; `params` is checked afterwards, against the schema of the method it names. */
export const JSON_RPC_REQUEST_SCHEMA = z.strictObject({
  jsonrpc: VERSION_SCHEMA,
  id: JSON_RPC_ID_SCHEMA,
  method: z.string(),
  params: z.unknown().optional()
})

/** A message that expects no response; events travel as these. */
export const JSON_RPC_NOTIFICATION_SCHEMA = z.strictObject({
  jsonrpc: VERSION_SCHEMA,
  method: z.string(),
  params: z.unknown().optional()
})

export const JSON_RPC_SUCCESS_RESPONSE_SCHEMA = z.strictObject({
  jsonrpc: VERSION_SCHEMA,
  id: JSON_RPC_ID_SCHEMA,
  result: z.unknown()
})

/** The id is null when the message that failed could not be read well enough to find its id. */
export const JSON_RPC_ERROR_RESPONSE_SCHEMA = z.strictObject({
  jsonrpc: VERSION_SCHEMA,
  id: JSON_RPC_ID_SCHEMA.nullable(),
  error: ERROR_OBJECT_SCHEMA
})

export type JsonRpcRequest = z.infer<typeof JSON_RPC_REQUEST_SCHEMA>
export type JsonRpcNotification = z.infer<typeof JSON_RPC_NOTIFICATION_SCHEMA>
export type JsonRpcSuccessResponse = z.infer<typeof JSON_RPC_SUCCESS_RESPONSE_SCHEMA>
export type JsonRpcErrorResponse = z.infer<typeof JSON_RPC_ERROR_RESPONSE_SCHEMA>
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcSuccessResponse | JsonRpcErrorResponse

// Picks the envelope a value claims to be from the members it has, so a failure can name what is wrong with it.
function envelopeSchemaFor(value: unknown) {
  if (typeof value !== "object" || value === null) return undefined
  if ("method" in value) return "id" in value ? JSON_RPC_REQUEST_SCHEMA : JSON_RPC_NOTIFICATION_SCHEMA
  if ("error" in value) return JSON_RPC_ERROR_RESPONSE_SCHEMA
  if ("result" in value) return JSON_RPC_SUCCESS_RESPONSE_SCHEMA
  return undefined
}

/** Reads one text frame as an envelope, or throws RpcError: `parse_error` if it is not JSON, else `invalid_request`. */
export function parseMessage(text: string): JsonRpcMessage {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    // The SyntaxError quotes the text it failed on, so it is dropped and only the length is reported.
    throw new RpcError("parse_error", `text of ${text.length} characters is not valid JSON`)
  }
  const schema = envelopeSchemaFor(value)
  if (schema === undefined) {
    throw new RpcError("invalid_request", 'message is not an object with a "method", "result" or "error" member')
  }
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new RpcError("invalid_request", `message is not a valid JSON-RPC 2.0 envelope: ${describeIssues(parsed.error)}`)
  }
  return parsed.data
}

export function buildRequest(id: JsonRpcId, method: string, params: unknown): JsonRpcRequest {
  return { jsonrpc: JSON_RPC_VERSION, id, method, params }
}

export function buildNotification(method: string, params: unknown): JsonRpcNotification {
  return { jsonrpc: JSON_RPC_VERSION, method, params }
}

export function buildSuccessResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, result }
}

/** Pass a null id only when the failing message's own id could not be read. */
export function buildErrorResponse(id: JsonRpcId | null, error: RpcError): JsonRpcErrorResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, error: error.toObject() }
}
